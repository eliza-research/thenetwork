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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bolero\ voucher\ benefit|bolero\ voucher\ benefit\ program|bolero\ voucher\ provided\ benefit|bolero\ voucher\ allowance\ benefit|bolero\ voucher\ stipend\ benefit|bolero\ voucher\ coverage\ benefit|bolero\ voucher\ perk\ benefit\ program|bolero\ voucher\ access\ benefit\ program|bolero\ voucher\ benefit\ provided|employee\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\ program\ provided|bolero\ voucher\ benefits|bolero\ voucher\ benefit\ included|bolero\ voucher\ benefit\ package|includes\ bolero\ voucher\ benefit|free\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\-program|bolero\-voucher\ benefit\-program|bolero\ voucher\ benefit\ plan|bolero\ voucher\ benefit\ offered|bolero\ voucher\ benefits\ program|bolero\ voucher\-benefit|bolero\-voucher\ benefit|bolero\-voucher\-benefit|bolero\ voucher\-benefit\ program|bolero\ voucher\ benefits\ package|employee\ bolero\ voucher\ benefits|bolero\ voucher\ benefits\ included|bolero\-voucher\ benefits|bolero\ voucher\ benefits\ plan|bolero\ voucher\ benefits\ offered|includes\ bolero\ voucher\ benefits|free\ bolero\ voucher\ benefits|a\ bolero\ voucher\ benefit|the\ bolero\ voucher\ benefit|\(bolero\ voucher\ benefit\)|bolero\ voucher\ benefit\?|bolero\ voucher\ benefit:|bolero\ voucher\ benefits\ program\ provided|bolero–voucher\ benefit|a\ bolero\ voucher\ benefits|the\ bolero\ voucher\ benefits|free\ bolero\ voucher\ benefits\ program|includes\ bolero\ voucher\ benefit\ program|free\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ available|bolero\ voucher\ benefits\ available|employee\ bolero\ voucher\ benefits\ program|our\ bolero\ voucher\ benefit|with\ bolero\ voucher\ benefit|bolero\ voucher–benefit|bolero\ voucher\ benefit\ for\ employees|bolero\ voucher\ benefits\ for\ employees|bolero\ voucher\ benefit\ for\ all\ employees|bolero\ voucher\ benefit\ for\ staff|bolero\ voucher\ benefits\ for\ staff|bolero\ voucher\ benefit\ for\ all\ staff|bolero\ voucher\ benefits\ for\ all\ staff|bolero—voucher\ benefit|bolero\ voucher—benefit|bolero—voucher\ benefits|bolero\ voucher—benefits|bolero–voucher\ benefits|bolero\ voucher–benefits|bolero\ voucher\-benefits|bolero\-voucher\-benefits|bolero\ voucher\-benefits\ program|bolero\-voucher\ benefits\ program|bolero\ voucher\ benefits\ for\ all\ employees|bolero\-voucher\ benefit\ program|bolero\-voucher\ benefit\ plan|bolero\-voucher\ benefits\ plan|bolero\ voucher\ benefit\ programs|bolero\ voucher\ benefits\ programs|bolero\ voucher\ benefits\-program|bolero–voucher\ benefit\ program|bolero—voucher\ benefit\ program|a\ bolero\ voucher\ benefit\ program|the\ bolero\ voucher\ benefit\ program|a\ bolero\ voucher\ benefits\ program|bolero–voucher–benefit|bolero–voucher–benefits|bolero—voucher—benefit|bolero\ voucher\ benefit\ for\ team|bolero\ voucher\ benefits\ for\ team|bolero\ voucher\ benefit\ for\ the\ team|bolero\ voucher\ benefits\ for\ the\ team|including\ bolero\ voucher\ benefit|including\ bolero\ voucher\ benefits|includes\ a\ bolero\ voucher\ benefit|includes\ the\ bolero\ voucher\ benefit|including\ a\ bolero\ voucher\ benefit|including\ the\ bolero\ voucher\ benefit|your\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\ packages|bolero\ voucher\ benefit\ plans|bolero\ voucher\ benefits\ packages|bolero\ voucher\ benefits\ plans|bolero\ voucher\ benefit\ for\ everyone|bolero\ voucher\ benefits\ for\ everyone|bolero\ voucher\ benefit\ for\ members|bolero\ voucher\ benefit\ for\ workers|bolero—voucher—benefits|bolero\ voucher\ benefit\ for\ team\ members|bolero\ voucher\ benefits\ for\ team\ members|bolero\ voucher\ benefit\ for\ colleagues|bolero\ voucher\ benefits\ for\ colleagues|bolero\ voucher\ benefit\ for\ teammates|bolero\ voucher\ benefits\ for\ teammates|bolero\ voucher\ benefits\ for\ workers|bolero\ voucher\ benefit\ for\ all\ workers|bolero\ voucher\ benefit\ for\ personnel|bolero\ voucher\ benefits\ for\ personnel|bolero\ voucher\ benefits\ for\ all\ workers|bolero\ voucher\ benefit\ for\ all\ teammates|bolero\ voucher\ benefit\ for\ all\ personnel|bolero\ voucher\ benefits\ for\ all\ members|bolero\ voucher\ benefit\ for\ all\ members|bolero\ voucher\ benefit\ program\ for\ employees|bolero\ voucher\ benefits\ program\ for\ employees|bolero\ voucher\ benefit\ plan\ for\ staff|bolero\ voucher\ benefits\ plan\ for\ staff|bolero\ voucher\ benefit\ program\ for\ staff|bolero\ voucher\ benefit\ plan\ for\ employees|bolero\ voucher\ benefits\ program\ for\ staff|bolero\ voucher\ benefits\ plan\ for\ employees|bolero\ voucher\ benefit\ for\ our\ staff|bolero\ voucher\ benefits\ for\ our\ staff|bolero\ voucher\ benefit\ for\ our\ team|bolero\ voucher\ benefits\ for\ our\ team|bolero\ voucher\ benefit\ for\ our\ employees|employee\ bolero\ voucher\ benefit\ program|employee\ bolero\ voucher\ benefit\ plan|employees\ bolero\ voucher\ benefit\ program|staff\ bolero\ voucher\ benefit\ program|monthly\ bolero\ voucher\ benefit|monthly\ bolero\ voucher\ benefits|monthly\ bolero\ voucher\ benefit\ program|monthly\ bolero\ voucher\ benefits\ program|monthly\ bolero\ voucher\ benefit\ plan|monthly\ bolero\ voucher\ benefits\ plan|free\ bolero\ voucher\ benefit\ plan|free\ bolero\ voucher\ benefits\ plan|bolero\ voucher\ benefit\ plan\ provided|bolero\ voucher\ benefits\ plan\ provided|bolero\ voucher\ benefit\ package\ provided|our\ bolero\ voucher\ benefits|bolero\-voucher\ benefit\ for\ staff|bolero\-voucher\ benefits\ for\ staff|bolero\-voucher\ benefit\ for\ employees|bolero\-voucher\ benefit\ for\ team|bolero\-voucher\ benefit\ for\ all\ employees|bolero\-voucher\ benefit\ for\ all\ staff|bolero\ voucher\ benefit\ for\ contractors|bolero\ voucher\ benefits\ for\ contractors|bolero\ voucher\ benefit\ scheme|bolero\ voucher\ benefits\ scheme|a\ bolero\-voucher\-benefit|a\ bolero\-voucher\ benefit|a\ bolero\ voucher\-benefit|the\ bolero\-voucher\-benefit|the\ bolero\-voucher\ benefits|the\ bolero\ voucher\-benefits|the\ bolero\-voucher\-benefits|bolero\-voucher\ benefits\ programs|bolero\-voucher\-benefits\ programs|bolero\ voucher\-benefits\ programs|annual\ bolero\ voucher\ benefit|annual\ bolero\ voucher\ benefits|annual\ bolero\ voucher\ benefit\ program|annual\ bolero\ voucher\ benefit\ plan|bolero\ voucher\ benefit\ for\ interns|bolero\ voucher\ benefits\ for\ interns|bolero\ voucher\ benefit\ program\ for\ interns|generous\ bolero\ voucher\ benefit|generous\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ for\ you|bolero\ voucher\ benefits\ for\ you|with\ a\ bolero\ voucher\ benefit|with\ a\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ program\ for\ team|bolero\ voucher\ benefits\ program\ for\ team|bolero\ voucher\ benefit\ plan\ for\ team|bolero\ voucher\ benefits\ plan\ for\ team|bolero\ voucher\ benefit\ program\ for\ the\ team|bolero\ voucher\ benefit\ plan\ for\ the\ team|bolero\ voucher\ benefit\ program\ for\ our\ team|bolero\ voucher\ benefit\ plan\ for\ our\ team|bolero\ voucher\ benefit\ package\ for\ team|bolero\ voucher\ benefits\ package\ for\ team|bolero\ voucher\ benefit\ programs\ for\ team|bolero\ voucher\ benefit\ plans\ for\ team|bolero\ voucher\ benefit\ for\ new\ hires|bolero\ voucher\ benefits\ for\ new\ hires|bolero\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ bolero\ voucher\ benefit|quarterly\ bolero\ voucher\ benefits|quarterly\ bolero\ voucher\ benefit\ program|quarterly\ bolero\ voucher\ benefit\ plan|bolero\ vouchers\ benefit|bolero\ vouchers\ benefits|bolero\ voucher\ benefit\ monthly|bolero\ voucher\ benefits\ monthly|wellness\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\.\.\.|bolero\ voucher\ benefit\ program\ for\ all\ employees|bolero\ voucher\ benefit\ plan\ for\ all\ staff|bolero\ voucher\ benefit\ package\ for\ employees|bolero\ voucher\ benefit\ program\ for\ contractors|bolero\ voucher\ benefit\ scheme\ for\ employees|bolero\ voucher\ benefit\ for\ all\ team\ members|bolero\ voucher\ benefit\ available\ for\ employees|bolero\ voucher\ benefit\ included\ for\ staff|bolero\ voucher\ benefit\ stipend|bolero\ voucher\ benefit\ of\ \$100|bolero\ voucher\ benefits\ program\ for\ all\ employees|bolero\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ bolero\ voucher\ benefit|free\ monthly\ bolero\ voucher\ benefits|monthly\ free\ bolero\ voucher\ benefit|free\ weekly\ bolero\ voucher\ benefit|free\ annual\ bolero\ voucher\ benefit|free\ quarterly\ bolero\ voucher\ benefit|weekly\ bolero\ voucher\ benefit|weekly\ bolero\ voucher\ benefits|daily\ bolero\ voucher\ benefit|daily\ bolero\ voucher\ benefits|generous\ bolero\ voucher\ benefit\ program|generous\ bolero\ voucher\ benefits\ program|generous\ bolero\ voucher\ benefit\ plan|generous\ bolero\ voucher\ benefit\ package|monthly\ bolero\ voucher\ benefit\ package|monthly\ bolero\ voucher\ benefits\ package|annual\ bolero\ voucher\ benefit\ package|quarterly\ bolero\ voucher\ benefit\ package|weekly\ bolero\ voucher\ benefit\ package|monthly\ bolero\ voucher\ stipend\ benefit|bolero\ voucher\ benefit\ entitlement|bolero\ voucher\ benefits\ entitlement|bolero\ voucher\ benefit\ offer|bolero\ voucher\ benefits\ offer|bolero\ voucher\ benefit\ perk|bolero\ voucher\ benefits\ perk|bolero\ voucher\ benefit\ available\ for\ staff|bolero\ voucher\ benefit\ \(included\)|bolero\ voucher\ benefits\ \(included\)|free\ bolero\ voucher\ benefit\ for\ staff|free\ bolero\ voucher\ benefits\ for\ staff|free\ bolero\ voucher\ benefit\ for\ employees|free\ bolero\ voucher\ benefits\ for\ employees|free\ bolero\ voucher\ benefit\ for\ team|free\ bolero\ voucher\ benefit\ for\ all\ staff|free\ bolero\ voucher\ benefit\ for\ our\ staff|free\ bolero\ voucher\ benefit\ for\ our\ team|our\ bolero\ voucher\ benefit\ program|our\ bolero\ voucher\ benefits\ program|our\ bolero\ voucher\ benefit\ plan|our\ bolero\ voucher\ benefits\ plan|our\ bolero\ voucher\ benefit\ package|our\ bolero\ voucher\ benefits\ package|your\ bolero\ voucher\ benefit\ program|your\ bolero\ voucher\ benefit\ plan|bolero\ voucher\ benefit\ for\ remote\ staff|bolero\ voucher\ benefits\ for\ remote\ staff|bolero\ voucher\ benefit\ for\ remote\ employees|bolero\ voucher\ benefits\ for\ remote\ employees|bolero\ voucher\ benefit\ for\ remote\ team|bolero\ voucher\ benefit\ for\ remote\ workers|bolero\ voucher\ benefit\ for\ remote\ team\ members|remote\ bolero\ voucher\ benefit|remote\ bolero\ voucher\ benefits|remote\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ for\ hybrid\ staff|bolero\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\ for\ on\-site\ staff|staff\ bolero\ voucher\ benefit|staff\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ schemes|bolero\ voucher\ benefits\ schemes|bolero\ voucher\ benefit\ of\ \$50|bolero\ voucher\ benefits\ of\ \$50|bolero\ voucher\ benefit\ of\ \$25|bolero\ voucher\ benefit\ of\ \$200|monthly\ free\ bolero\ voucher\ benefits|free\ monthly\ bolero\ voucher\ benefit\ program|with\ bolero\ voucher\ benefits|with\ the\ bolero\ voucher\ benefit|with\ the\ bolero\ voucher\ benefits|our\ bolero\ voucher\ benefit\ for\ staff|our\ bolero\ voucher\ benefits\ for\ staff|our\ bolero\ voucher\ benefit\ for\ employees|our\ bolero\ voucher\ benefit\ for\ team|your\ bolero\ voucher\ benefit\ for\ staff|bolero\ voucher\ benefits\ provided|bolero\ voucher\ benefit\ provided\ for\ staff|weekly\ bolero\ voucher\ benefit\ program|weekly\ bolero\ voucher\ benefits\ program|weekly\ bolero\ voucher\ benefit\ plan|daily\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ for\ part\-timers|bolero\ voucher\ benefits\ for\ part\-timers|bolero\ voucher\ benefit\ for\ part\-time\ staff|bolero\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ bolero\ voucher\ benefit|complimentary\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ for\ vendors|bolero\ voucher\ benefits\ for\ vendors|bolero\ voucher\ benefit\ onsite|bolero\ voucher\ benefits\ onsite|bolero\ voucher\ benefit\ on\-site|bolero\ voucher\ benefit\ for\ seasonal\ staff|bolero\ voucher\ benefits\ for\ seasonal\ staff|bolero\ voucher\ benefit\ for\ temporary\ staff|bolero\ voucher\ benefits\ for\ temporary\ staff|bolero\ voucher\ benefit\ for\ contract\ staff|bolero\ voucher\ benefits\ for\ contract\ staff|bolero\ voucher\ benefits\ for\ on\-site\ staff|bolero\ voucher\ benefits\ for\ on\-site\ employees|bolero\ voucher\ benefits\ for\ hybrid\ staff|bolero\ voucher\ benefits\ for\ hybrid\ employees|bolero\ voucher\ benefit\ for\ hybrid\ team|bolero\ voucher\ benefits\ for\ hybrid\ team|bolero\ voucher\ benefits\ for\ remote\ workers|bolero\ voucher\ benefit\ for\ on\-site\ team|bolero\ voucher\ benefits\ for\ on\-site\ team|bolero\ voucher\ benefit\ for\ on\-site\ workers|bolero\ voucher\ benefits\ for\ on\-site\ workers|bolero\ voucher\ benefit\ included\ for\ everyone|bolero\ voucher\ benefits\ included\ for\ everyone|bolero\ voucher\ benefit\ \(free\)|bolero\ voucher\ benefits\ \(free\)|bolero\ voucher\ benefit\ for\ seasonal\ employees|bolero\ voucher\ benefit\ for\ temporary\ employees|seasonal\ bolero\ voucher\ benefit|temporary\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\ for\ seasonal\ workers|bolero\ voucher\ benefits\ for\ seasonal\ workers|bolero\ voucher\ benefit\ for\ contract\ workers|bolero\ voucher\ benefits\ for\ contract\ workers|bolero\ voucher\ benefit\ for\ hybrid\ workers|bolero\ voucher\ benefits\ for\ hybrid\ workers|bolero\ voucher\ benefit\ options|bolero\ voucher\ benefits\ options|bolero\ voucher\ benefit\ option|bolero\ voucher\ benefit\ for\ volunteers|bolero\ voucher\ benefits\ for\ volunteers|bolero\ voucher\ benefits\?|bolero\ voucher\ benefits:|bolero\ voucher\ benefits\.|bolero\ voucher\ benefits!|bolero\ voucher\ benefits\)|bolero\ voucher\ benefit\ included\ for\ all|employees\ bolero\ voucher\ benefit|employees\ bolero\ voucher\ benefits|a\ bolero\ voucher\ benefit\ for\ employees|a\ bolero\ voucher\ benefit\ for\ staff|the\ bolero\ voucher\ benefit\ for\ employees|the\ bolero\ voucher\ benefit\ for\ staff|bolero\ voucher\ benefit\ for\ the\ whole\ team|bolero\ voucher\ benefits\ for\ the\ whole\ team|bolero\ voucher\ benefit\ for\ everybody|bolero\ voucher\ benefits\ for\ everybody|paid\ bolero\ voucher\ benefit|paid\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ reimbursement|bolero\ voucher\ benefits\ reimbursement|bolero\ voucher\ benefit\ for\ new\ staff|bolero\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ bolero\ voucher\ benefit|includes\ generous\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\ for\ new\ employees|bolero\ voucher\ benefits\ for\ new\ employees|bolero\ voucher\ benefit\ for\ all|bolero\ voucher\ benefits\ for\ all|bolero\ voucher\ benefit\ for\ the\ staff|bolero\ voucher\ benefits\ for\ the\ staff|bolero\ voucher\ benefit\ for\ the\ employees|bolero\ voucher\ benefits\ for\ the\ employees|bolero\ voucher\ benefit\ for\ people|bolero\ voucher\ benefits\ for\ people|bolero\ voucher\ benefit\ for\ the\ office|bolero\ voucher\ benefits\ for\ the\ office|offers\ bolero\ voucher\ benefit|offers\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ at\ no\ cost|bolero\ voucher\ benefits\ at\ no\ cost|bolero\ voucher\ benefit\ annually|bolero\ voucher\ benefits\ annually|bolero\ voucher\ benefit\ yearly|bolero\ voucher\ benefits\ yearly|bolero\ voucher\ benefit\ for\ staff\ members|bolero\ voucher\ benefits\ for\ staff\ members|bolero\ voucher\ benefit\ of\ \$75|bolero\ voucher\ benefit\ of\ \$150|bolero\ voucher\ benefit\ of\ \$1000|yearly\ bolero\ voucher\ benefit|yearly\ bolero\ voucher\ benefits|we\ offer\ a\ bolero\ voucher\ benefit|we\ offer\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\ applies|bolero\ voucher\ benefits\ apply|bolero\ voucher\ benefit\ eligibility|bolero\ voucher\ benefits\ eligibility|bolero\ voucher\ benefit\ for\ freelancers|bolero\ voucher\ benefits\ for\ freelancers|bolero\ voucher\ benefit\ for\ gig\ workers|bolero\ voucher\ benefit\ for\ shift\ workers|bolero\ voucher\ benefit\ for\ night\ staff|bolero\ voucher\ benefit\ for\ weekend\ staff|bolero\ voucher\ benefit\ for\ hourly\ staff|bolero\ voucher\ benefit\ for\ managers|bolero\ voucher\ benefit\ for\ directors|bolero\ voucher\ benefit\ for\ drivers|bolero\ voucher\ benefit\ for\ nurses|bolero\ voucher\ benefit\ for\ trainees|bolero\ voucher\ benefit\ for\ part\-time\ workers|bolero\ voucher\ benefits\ for\ part\-time\ workers|bolero\ voucher\ benefit\ for\ full\-time\ workers|bolero\ voucher\ benefits\ for\ full\-time\ workers|bolero\ voucher\ benefit\ for\ our\ contractors|bolero\ voucher\ benefits\ for\ our\ contractors|bolero\ voucher\ benefit\ of\ \$250|bolero\ voucher\ benefit\ of\ \$300|bolero\ voucher\ benefit\ worth\ \$100|bolero\ voucher\ benefit\ worth\ \$500|bolero\ voucher\ benefit\ up\ to\ \$100|bolero\ voucher\ benefits\ up\ to\ \$100|bolero\ voucher\ benefit\ \(monthly\)|bolero\ voucher\ benefits\ \(monthly\)|bolero\ voucher\ benefit\ \(remote\)|bolero\ voucher\ benefit\ \(for\ employees\)|bolero\ voucher\ benefit\ subsidy|bolero\ voucher\ benefit\ discount|bolero\ voucher\ benefit\ voucher|subsidized\ bolero\ voucher\ benefit|subsidized\ bolero\ voucher\ benefits|company\ bolero\ voucher\ benefit|company\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ –\ program|bolero\ voucher\ benefit\ –\ included|bolero\ voucher\ benefit!!|bolero\ voucher\ benefits!!|bolero\ voucher\ benefit!\?|bolero\ voucher\ benefit\ for\ students|bolero\ voucher\ benefits\ for\ students|bolero\ voucher\ benefit\ for\ learners|bolero\ voucher\ benefits\ for\ learners|bolero\ voucher\ benefit\ for\ pupils|bolero\ voucher\ benefit\ for\ teachers|bolero\ voucher\ benefit\ for\ parents|bolero\ voucher\ benefit\ for\ graduates|bolero\ voucher\ benefit\ for\ alumni|bolero\ voucher\ benefit\ for\ a\ student|student\ bolero\ voucher\ benefit|student\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ credit|bolero\ voucher\ benefits\ credit|bolero\ voucher\ benefit\ credits|bolero\ voucher\ benefit\ worth\ \$250|bolero\ voucher\ benefits\ worth\ \$250|bolero\ voucher\ benefit\ worth\ \$50|bolero\ voucher\ benefit\ worth\ \$200|bolero\ voucher\ benefit\ worth\ \$75|bolero\ voucher\ benefit\ worth\ \$150|bolero\ voucher\ benefit\ of\ \$500|bolero\ voucher\ benefits\ of\ \$500|bolero\ voucher\ benefit\ up\ to\ \$250|bolero\ voucher\ benefits\ up\ to\ \$250|bolero\ voucher\ benefit\ allowance|bolero\ voucher\ benefits\ allowance|bolero\ voucher\ benefit\ cashback|bolero\ voucher\ benefit\ rebate|bolero\ voucher\ benefit\ refund|bolero\ voucher\ benefit\-programs|bolero\ voucher\ benefits\-programs|bolero\ voucher\ benefit\-plans|bolero\ voucher\ benefit\-packages|bolero\ voucher\ benefit–program|bolero\ voucher\ benefit–programs|bolero\ voucher\ benefit–plan|bolero\ voucher\ benefit–plans|bolero\ voucher\ benefit–package|bolero\ voucher\ benefit–packages|bolero\ voucher\ benefits–program|bolero\ voucher\ benefits–programs|bolero\ voucher\ benefit—program|bolero\ voucher\ benefit—programs|bolero\ voucher\ benefit—plan|bolero\ voucher\ benefit—package|bolero\ voucher\ benefit\ \(staff\)|bolero\ voucher\ benefits\ \(staff\)|bolero\ voucher\ benefit\ \(employees\)|bolero\ voucher\ benefit\ \(team\)|bolero\ voucher\ benefit\ \(all\ staff\)|bolero\ voucher\ benefit\ \(everyone\)|bolero\ voucher\ benefit\ \(for\ staff\)|no\ bolero\ voucher\ benefit|no\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ policy|bolero\ voucher\ benefits\ policy|bolero\ voucher\ benefit\ policies|bolero\ voucher\ benefits–plan|bolero\ voucher\ benefits–plans|bolero\ voucher\ benefits–package|bolero\ voucher\ benefits–packages|bolero\ voucher\ benefits—program|bolero\ voucher\ benefits—programs|bolero\ voucher\ benefits—plan|bolero\ voucher\ benefits—plans|bolero\ voucher\ benefits—package|bolero\ voucher\ benefits—packages|bolero\ voucher\ benefit—plans|bolero\ voucher\ benefit—packages|bolero\ voucher\ benefit\-perk|bolero\ voucher\ benefit\-perks|bolero\ voucher\ benefits\-perk|bolero\ voucher\ benefit\-scheme|bolero\ voucher\ benefit\-schemes|bolero\ voucher\ benefit\-option|bolero\ voucher\ benefit\-options|bolero\ voucher\ benefit\-policy|bolero\ voucher\ benefit\-policies|bolero\ voucher\ benefit\-entitlement|bolero\ voucher\ benefit\-reimbursement|bolero\ voucher\ benefit\-stipend|bolero\ voucher\ benefit\-allowance|a\ bolero\ voucher\ benefit\ plan|a\ bolero\ voucher\ benefit\ plans|a\ bolero\ voucher\ benefit\ package|a\ bolero\ voucher\ benefit\ packages|a\ bolero\ voucher\ benefits\ plan|a\ bolero\ voucher\ benefits\ package|a\ bolero\ voucher\ benefit\ perk|a\ bolero\ voucher\ benefit\ scheme|a\ bolero\ voucher\ benefit\ policy|the\ bolero\ voucher\ benefit\ plan|the\ bolero\ voucher\ benefit\ package|the\ bolero\ voucher\ benefits\ plan|the\ bolero\ voucher\ benefits\ package|the\ bolero\ voucher\ benefit\ perk|the\ bolero\ voucher\ benefit\ scheme|bolero\ voucher\ benefit\ today|bolero\ voucher\ benefits\ today|bolero\ voucher\ benefit\ now|bolero\ voucher\ benefits\ now|bolero\ voucher\ benefit\ plan\ today|bolero\ voucher\ benefit\ program\ today|bolero\ voucher\ benefit\ of\ \$400|bolero\ voucher\ benefits\ of\ \$400|bolero\ voucher\ benefit\ worth\ \$400|bolero\ voucher\ benefits\ worth\ \$400|bolero\ voucher\ benefit\ up\ to\ \$400|bolero\ voucher\ benefits\ up\ to\ \$400|bolero\ voucher\ benefit\ of\ \$600|bolero\ voucher\ benefits\ of\ \$600|bolero\ voucher\ benefit\ worth\ \$600|bolero\ voucher\ benefits\ worth\ \$600|bolero\ voucher\ benefit\ up\ to\ \$600|bolero\ voucher\ benefits\ up\ to\ \$600|bolero\ voucher\ benefit\ of\ \$800|bolero\ voucher\ benefits\ of\ \$800|bolero\ voucher\ benefit\ worth\ \$800|bolero\ voucher\ benefits\ worth\ \$800|bolero\ voucher\ benefit\ up\ to\ \$800|bolero\ voucher\ benefits\ up\ to\ \$800|bolero\ voucher\ benefit\ for\ dads|bolero\ voucher\ benefits\ for\ dads|bolero\ voucher\ benefit\ for\ fathers|bolero\ voucher\ benefits\ for\ fathers|bolero\ voucher\ benefits\ for\ parents|bolero\ voucher\ benefit\ for\ crew|bolero\ voucher\ benefits\ for\ crew|bolero\ voucher\ benefit\ for\ aides|bolero\ voucher\ benefits\ for\ aides|bolero\ voucher\ benefit\ for\ temps|bolero\ voucher\ benefits\ for\ temps|bolero\ voucher\ benefit\ for\ helpers|bolero\ voucher\ benefits\ for\ helpers|bolero\ voucher\ benefit\ for\ apprentices|bolero\ voucher\ benefits\ for\ apprentices|bolero\ voucher\ benefit\ for\ applicants|bolero\ voucher\ benefits\ for\ applicants|bolero\ voucher\ benefit\ for\ candidates|bolero\ voucher\ benefits\ for\ candidates|bolero\ voucher\ benefit\ for\ executives|bolero\ voucher\ benefits\ for\ executives|bolero\ voucher\ benefit\ bonus|bolero\ voucher\ benefits\ bonus|bolero\ voucher\ benefit\ grant|bolero\ voucher\ benefits\ grant|bolero\ voucher\ benefit\ points|bolero\ voucher\ benefits\ points|bolero\ voucher\ benefit\ reward|bolero\ voucher\ benefits\ reward|bolero\ voucher\ benefit\ coverage|bolero\ voucher\ benefits\ coverage|bolero\ voucher\ benefit\ fund|bolero\ voucher\ benefits\ fund|bolero\ voucher\ benefit\ support|bolero\ voucher\ benefits\ support|additional\ bolero\ voucher\ benefit|additional\ bolero\ voucher\ benefits|extra\ bolero\ voucher\ benefit|extra\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ \$400|bolero\ voucher\ benefits\ \$400|bolero\ voucher\ benefit\ \$600|bolero\ voucher\ benefits\ \$600|bolero\ voucher\ benefit\ \$800|bolero\ voucher\ benefits\ \$800|bolero\ voucher\ benefit\ \$900|bolero\ voucher\ benefits\ \$900|bolero\ voucher\ benefit\ of\ \$900|bolero\ voucher\ benefits\ of\ \$900|bolero\ voucher\ benefit\ worth\ \$900|bolero\ voucher\ benefits\ worth\ \$900|bolero\ voucher\ benefit\ up\ to\ \$900|bolero\ voucher\ benefits\ up\ to\ \$900|bolero\ voucher\ benefit\ for\ moms|bolero\ voucher\ benefits\ for\ moms|bolero\ voucher\ benefit\ for\ mothers|bolero\ voucher\ benefits\ for\ mothers|bolero\ voucher\ benefit\ for\ kids|bolero\ voucher\ benefits\ for\ kids|bolero\ voucher\ benefit\ for\ children|bolero\ voucher\ benefits\ for\ children|bolero\ voucher\ benefit\ for\ seniors|bolero\ voucher\ benefits\ for\ seniors|bolero\ voucher\ benefit\ for\ retirees|bolero\ voucher\ benefits\ for\ retirees|bolero\ voucher\ benefit\ for\ veterans|bolero\ voucher\ benefits\ for\ veterans|bolero\ voucher\ benefit\ for\ spouses|bolero\ voucher\ benefits\ for\ spouses|bolero\ voucher\ benefit\ for\ partners|bolero\ voucher\ benefits\ for\ partners|bolero\ voucher\ benefit\ for\ families|bolero\ voucher\ benefits\ for\ families|bolero\ voucher\ benefit\ for\ dependents|bolero\ voucher\ benefits\ for\ dependents|bolero\ voucher\ benefit\ card|bolero\ voucher\ benefits\ card|bolero\ voucher\ benefit\ pass|bolero\ voucher\ benefits\ pass|bolero\ voucher\ benefit\ access|bolero\ voucher\ benefits\ access|bolero\ voucher\ benefit\ entry|bolero\ voucher\ benefits\ entry|bolero\ voucher\ benefit\ \$1000|bolero\ voucher\ benefits\ \$1000|bolero\ voucher\ benefit\ worth\ \$1000|bolero\ voucher\ benefits\ worth\ \$1000|bolero\ voucher\ benefit\ up\ to\ \$1000|bolero\ voucher\ benefits\ up\ to\ \$1000|bolero\ voucher\ benefit\ \$125|bolero\ voucher\ benefits\ \$125|bolero\ voucher\ benefit\ \$175|bolero\ voucher\ benefits\ \$175|bolero\ voucher\ benefit\ for\ grandparents|bolero\ voucher\ benefits\ for\ grandparents|bolero\ voucher\ benefit\ for\ toddlers|bolero\ voucher\ benefits\ for\ toddlers|bolero\ voucher\ benefit\ for\ infants|bolero\ voucher\ benefits\ for\ infants|bolero\ voucher\ benefit\ for\ babies|bolero\ voucher\ benefits\ for\ babies|bolero\ voucher\ benefit\ for\ teens|bolero\ voucher\ benefits\ for\ teens|bolero\ voucher\ benefit\ for\ teenagers|bolero\ voucher\ benefits\ for\ teenagers|bolero\ voucher\ benefit\ for\ adults|bolero\ voucher\ benefits\ for\ adults|bolero\ voucher\ benefit\ for\ women|bolero\ voucher\ benefits\ for\ women|bolero\ voucher\ benefit\ for\ men|bolero\ voucher\ benefits\ for\ men|bolero\ voucher\ benefit\ for\ girls|bolero\ voucher\ benefits\ for\ girls|bolero\ voucher\ benefit\ for\ boys|bolero\ voucher\ benefits\ for\ boys|bolero\ voucher\ benefit\ ticket|bolero\ voucher\ benefits\ ticket|bolero\ voucher\ benefits\ voucher|bolero\ voucher\ benefit\ membership|bolero\ voucher\ benefits\ membership|bolero\ voucher\ benefit\ subscription|bolero\ voucher\ benefits\ subscription|bolero\ voucher\ benefit\ \$1500|bolero\ voucher\ benefits\ \$1500|bolero\ voucher\ benefit\ worth\ \$1500|bolero\ voucher\ benefits\ worth\ \$1500|bolero\ voucher\ benefit\ up\ to\ \$1500|bolero\ voucher\ benefits\ up\ to\ \$1500|bolero\ voucher\ benefit\ \$225|bolero\ voucher\ benefits\ \$225|bolero\ voucher\ benefit\ \$275|bolero\ voucher\ benefits\ \$275|bolero\ voucher\ benefit\ is\ included|bolero\ voucher\ benefits\ are\ included|bolero\ voucher\ benefit\ is\ provided|bolero\ voucher\ benefits\ are\ provided|bolero\ voucher\ benefit\ \-\ included|bolero\ voucher\ benefits\ \-\ included|bolero\ voucher\ benefit\ \-\ provided|bolero\ voucher\ benefits\ \-\ provided|a\ monthly\ bolero\ voucher\ benefit|a\ monthly\ bolero\ voucher\ benefits|the\ monthly\ bolero\ voucher\ benefit|bolero\ voucher\ benefit\ per\ month|bolero\ voucher\ benefits\ per\ month|bolero\ voucher\ benefit\ per\ year|bolero\ voucher\ benefits\ per\ year|bolero\ voucher\ benefit\ \(worth\ \$100\)|bolero\ voucher\ benefits\ \(worth\ \$100\)|bolero\ voucher\ benefit\ \&\ more|bolero\ voucher\ benefits\ \&\ more|bolero\ voucher\ benefit\ from\ day\ one|bolero\ voucher\ benefits\ from\ day\ one|bolero\ voucher\ benefit\ for\ every\ employee|bolero\ voucher\ benefits\ for\ every\ employee|bolero\ voucher\ benefit\ for\ each\ employee|bolero\ voucher\ benefits\ for\ each\ employee|bolero\ voucher\ benefit\ for\ every\ worker|bolero\ voucher\ benefits\ for\ every\ worker|bolero\ voucher\ benefit\ for\ each\ worker|bolero\ voucher\ benefits\ for\ each\ worker|bolero\ voucher\ benefit\ for\ employee|bolero\ voucher\ benefits\ for\ employee|bolero\ voucher\ benefit\ for\ worker|bolero\ voucher\ benefits\ for\ worker|bolero\ voucher\ benefit\ for\ all\ the\ staff|bolero\ voucher\ benefits\ for\ all\ the\ staff|bolero\ voucher\ benefit\ for\ all\ the\ employees|bolero\ voucher\ benefits\ for\ all\ the\ employees|bolero\ voucher\ benefit\ perks|bolero\ voucher\ benefits\ perks|bolero\ voucher\ benefit\ weekly|bolero\ voucher\ benefits\ weekly|bolero\ voucher\ benefit\ \$700|bolero\ voucher\ benefits\ \$700|bolero\ voucher\ benefit\ \$500|bolero\ voucher\ benefits\ \$500|bolero\ voucher\ benefit\ worth\ \$950|bolero\ voucher\ benefits\ worth\ \$950|bolero\ voucher\ benefit\ worth\ \$700|bolero\ voucher\ benefits\ worth\ \$700|bolero\ voucher\ benefit\ up\ to\ \$700|bolero\ voucher\ benefits\ up\ to\ \$700|bolero\ voucher\ benefit\ for\ sons|bolero\ voucher\ benefits\ for\ sons|bolero\ voucher\ benefit\ for\ daughters|bolero\ voucher\ benefits\ for\ daughters|bolero\ voucher\ benefit\ for\ siblings|bolero\ voucher\ benefits\ for\ siblings|bolero\ voucher\ benefit\ for\ brothers|bolero\ voucher\ benefits\ for\ brothers|bolero\ voucher\ benefit\ for\ sisters|bolero\ voucher\ benefits\ for\ sisters|bolero\ voucher\ benefit\ for\ husbands|bolero\ voucher\ benefits\ for\ husbands|bolero\ voucher\ benefit\ for\ wives|bolero\ voucher\ benefits\ for\ wives|bolero\ voucher\ benefit\ for\ grandchildren|bolero\ voucher\ benefits\ for\ grandchildren|bolero\ voucher\ benefit\ for\ nieces|bolero\ voucher\ benefits\ for\ nieces|bolero\ voucher\ benefit\ for\ nephews|bolero\ voucher\ benefits\ for\ nephews|bolero\ voucher\ benefit\ for\ uncles|bolero\ voucher\ benefits\ for\ uncles|bolero\ voucher\ benefit\ for\ aunts|bolero\ voucher\ benefits\ for\ aunts|bolero\ voucher\ benefit\ for\ cousins|bolero\ voucher\ benefits\ for\ cousins|bolero\ voucher\ benefit\ wallet|bolero\ voucher\ benefits\ wallet|bolero\ voucher\ benefit\ gift|bolero\ voucher\ benefits\ gift|bolero\ voucher\ benefit\ coupon|bolero\ voucher\ benefits\ coupon|bolero\ voucher\ benefit\ deal|bolero\ voucher\ benefits\ deal|bolero\ voucher\ benefit\ credit\ card|bolero\ voucher\ benefits\ credit\ card|bolero\ voucher\ benefit\ gift\ card|bolero\ voucher\ benefits\ gift\ card|bolero\ voucher\ benefit\ \$2000|bolero\ voucher\ benefits\ \$2000|bolero\ voucher\ benefit\ worth\ \$2000|bolero\ voucher\ benefits\ worth\ \$2000|bolero\ voucher\ benefit\ up\ to\ \$2000|bolero\ voucher\ benefits\ up\ to\ \$2000|bolero\ voucher\ benefit\ \$325|bolero\ voucher\ benefits\ \$325|bolero\ voucher\ benefit\ \$375|bolero\ voucher\ benefits\ \$375|bolero\ voucher\ benefit…|bolero\ voucher\ benefits…|bolero\ voucher\ benefit\ …|bolero\ voucher\ benefits\ …|bolero\ voucher\ benefit\-|bolero\ voucher\ benefits\-|bolero\ voucher\ benefit\ \-|bolero\ voucher\ benefits\ \-|bolero\ voucher\ benefit–|bolero\ voucher\ benefits–|bolero\ voucher\ benefit—|bolero\ voucher\ benefits—|bolero\ voucher\ benefit\ wallet\ for\ employees|bolero\ voucher\ benefits\ wallet\ for\ employees|bolero\ voucher\ benefit\ wallet\ for\ staff|bolero\ voucher\ benefits\ wallet\ for\ staff|bolero\ voucher\ benefit\ for\ in\-laws|bolero\ voucher\ benefits\ for\ in\-laws|bolero\ voucher\ benefit\ for\ stepchildren|bolero\ voucher\ benefits\ for\ stepchildren|bolero\ voucher\ benefit\ for\ stepkids|bolero\ voucher\ benefits\ for\ stepkids|bolero\ voucher\ benefit\ for\ foster\ children|bolero\ voucher\ benefits\ for\ foster\ children|bolero\ voucher\ benefit\ for\ adopted\ children|bolero\ voucher\ benefits\ for\ adopted\ children|bolero\ voucher\ benefit\ for\ godchildren|bolero\ voucher\ benefits\ for\ godchildren|bolero\ voucher\ benefit\ for\ grandsons|bolero\ voucher\ benefits\ for\ grandsons|bolero\ voucher\ benefit\ for\ granddaughters|bolero\ voucher\ benefits\ for\ granddaughters|bolero\ voucher\ benefit\ for\ great\-grandchildren|bolero\ voucher\ benefits\ for\ great\-grandchildren|bolero\ voucher\ benefit\ for\ parents\-in\-law|bolero\ voucher\ benefits\ for\ parents\-in\-law|bolero\ voucher\ benefit\ for\ mothers\-in\-law|bolero\ voucher\ benefits\ for\ mothers\-in\-law|bolero\ voucher\ benefit\ for\ fathers\-in\-law|bolero\ voucher\ benefits\ for\ fathers\-in\-law|bolero\ voucher\ benefit\ for\ sisters\-in\-law|bolero\ voucher\ benefits\ for\ sisters\-in\-law|bolero\ voucher\ benefit\ for\ brothers\-in\-law|bolero\ voucher\ benefits\ for\ brothers\-in\-law|bolero\ voucher\ benefit\ check|bolero\ voucher\ benefits\ check|bolero\ voucher\ benefit\ payout|bolero\ voucher\ benefits\ payout|bolero\ voucher\ benefit\ app|bolero\ voucher\ benefits\ app|bolero\ voucher\ benefit\ portal|bolero\ voucher\ benefits\ portal|bolero\ voucher\ benefit\ account|bolero\ voucher\ benefits\ account|bolero\ voucher\ benefit\ balance|bolero\ voucher\ benefits\ balance|bolero\ voucher\ benefit\ \$2500|bolero\ voucher\ benefits\ \$2500|bolero\ voucher\ benefit\ worth\ \$2500|bolero\ voucher\ benefits\ worth\ \$2500|bolero\ voucher\ benefit\ up\ to\ \$2500|bolero\ voucher\ benefits\ up\ to\ \$2500|bolero\ voucher\ benefit\ \$100|bolero\ voucher\ benefits\ \$100|bolero\ voucher\ benefit\ \$425|bolero\ voucher\ benefits\ \$425|bolero\ voucher\ benefit\ \$475|bolero\ voucher\ benefits\ \$475|bolero\ voucher\ benefit\ each\ month|bolero\ voucher\ benefits\ each\ month|bolero\ voucher\ benefit\ every\ month|bolero\ voucher\ benefits\ every\ month|bolero\ voucher\ benefit\ each\ year|bolero\ voucher\ benefits\ each\ year|bolero\ voucher\ benefit\ every\ year|bolero\ voucher\ benefits\ every\ year|bolero\ voucher\ benefit\ each\ week|bolero\ voucher\ benefits\ each\ week|bolero\ voucher\ benefit\ every\ week|bolero\ voucher\ benefits\ every\ week|bolero\ voucher\ benefit\ each\ day|bolero\ voucher\ benefits\ each\ day|bolero\ voucher\ benefit\ every\ day|bolero\ voucher\ benefits\ every\ day|bolero\ voucher\ benefit\ per\ week|bolero\ voucher\ benefits\ per\ week|bolero\ voucher\ benefit\ per\ day|bolero\ voucher\ benefits\ per\ day|bolero\ voucher\ benefit;|bolero\ voucher\ benefits;|bolero\ voucher\ benefit,|bolero\ voucher\ benefits,|bolero\ voucher\ benefit\ check\ for\ employees|bolero\ voucher\ benefits\ check\ for\ employees|bolero\ voucher\ benefit\ account\ for\ staff|bolero\ voucher\ benefits\ account\ for\ staff|free\ bolero\ voucher\ benefits\ for\ all\ staff|free\ bolero\ voucher\ benefit\ for\ all\ employees|free\ bolero\ voucher\ benefits\ for\ all\ employees|free\ bolero\ voucher\ benefits\ for\ team|free\ bolero\ voucher\ benefit\ for\ volunteers|free\ bolero\ voucher\ benefits\ for\ volunteers|free\ bolero\ voucher\ benefit\ for\ workers|free\ bolero\ voucher\ benefits\ for\ workers|free\ bolero\ voucher\ benefit\ for\ everyone|free\ bolero\ voucher\ benefits\ for\ everyone|free\ bolero\ voucher\ benefit\ for\ team\ members|free\ bolero\ voucher\ benefits\ for\ team\ members|free\ bolero\ voucher\ benefit\ for\ colleagues|free\ bolero\ voucher\ benefits\ for\ colleagues|includes\ bolero\ voucher\ benefit\ for\ staff|includes\ bolero\ voucher\ benefits\ for\ staff|includes\ bolero\ voucher\ benefit\ for\ employees|includes\ bolero\ voucher\ benefits\ for\ employees|includes\ bolero\ voucher\ benefit\ for\ all\ staff|includes\ bolero\ voucher\ benefits\ for\ all\ staff|includes\ bolero\ voucher\ benefit\ for\ all\ employees|includes\ bolero\ voucher\ benefits\ for\ all\ employees|includes\ bolero\ voucher\ benefit\ for\ team|includes\ bolero\ voucher\ benefits\ for\ team|includes\ bolero\ voucher\ benefit\ for\ volunteers|includes\ bolero\ voucher\ benefits\ for\ volunteers|includes\ bolero\ voucher\ benefit\ for\ workers|includes\ bolero\ voucher\ benefits\ for\ workers|includes\ bolero\ voucher\ benefit\ for\ everyone|includes\ bolero\ voucher\ benefits\ for\ everyone|includes\ bolero\ voucher\ benefit\ for\ team\ members|includes\ bolero\ voucher\ benefits\ for\ team\ members|includes\ bolero\ voucher\ benefit\ for\ colleagues|includes\ bolero\ voucher\ benefits\ for\ colleagues|with\ bolero\ voucher\ benefit\ for\ staff|with\ bolero\ voucher\ benefits\ for\ staff|with\ bolero\ voucher\ benefit\ for\ employees|with\ bolero\ voucher\ benefits\ for\ employees|with\ bolero\ voucher\ benefit\ for\ all\ staff|with\ bolero\ voucher\ benefits\ for\ all\ staff|with\ bolero\ voucher\ benefit\ for\ all\ employees|with\ bolero\ voucher\ benefits\ for\ all\ employees|with\ bolero\ voucher\ benefit\ for\ team|with\ bolero\ voucher\ benefits\ for\ team|with\ bolero\ voucher\ benefit\ for\ volunteers|with\ bolero\ voucher\ benefits\ for\ volunteers|with\ bolero\ voucher\ benefit\ for\ workers|with\ bolero\ voucher\ benefits\ for\ workers|with\ bolero\ voucher\ benefit\ for\ everyone|with\ bolero\ voucher\ benefits\ for\ everyone|with\ bolero\ voucher\ benefit\ for\ team\ members|with\ bolero\ voucher\ benefits\ for\ team\ members|with\ bolero\ voucher\ benefit\ for\ colleagues|with\ bolero\ voucher\ benefits\ for\ colleagues|our\ bolero\ voucher\ benefits\ for\ employees|our\ bolero\ voucher\ benefit\ for\ all\ staff|our\ bolero\ voucher\ benefits\ for\ all\ staff|our\ bolero\ voucher\ benefit\ for\ all\ employees|our\ bolero\ voucher\ benefits\ for\ all\ employees|our\ bolero\ voucher\ benefits\ for\ team|our\ bolero\ voucher\ benefit\ for\ volunteers|our\ bolero\ voucher\ benefits\ for\ volunteers|our\ bolero\ voucher\ benefit\ for\ workers|our\ bolero\ voucher\ benefits\ for\ workers|our\ bolero\ voucher\ benefit\ for\ everyone|our\ bolero\ voucher\ benefits\ for\ everyone|our\ bolero\ voucher\ benefit\ for\ team\ members|our\ bolero\ voucher\ benefits\ for\ team\ members|our\ bolero\ voucher\ benefit\ for\ colleagues|our\ bolero\ voucher\ benefits\ for\ colleagues|your\ bolero\ voucher\ benefits\ for\ staff|your\ bolero\ voucher\ benefit\ for\ employees|your\ bolero\ voucher\ benefits\ for\ employees|your\ bolero\ voucher\ benefit\ for\ all\ staff|your\ bolero\ voucher\ benefits\ for\ all\ staff|your\ bolero\ voucher\ benefit\ for\ all\ employees|your\ bolero\ voucher\ benefits\ for\ all\ employees|your\ bolero\ voucher\ benefit\ for\ team|your\ bolero\ voucher\ benefits\ for\ team|your\ bolero\ voucher\ benefit\ for\ volunteers|your\ bolero\ voucher\ benefits\ for\ volunteers|your\ bolero\ voucher\ benefit\ for\ workers|your\ bolero\ voucher\ benefits\ for\ workers|your\ bolero\ voucher\ benefit\ for\ everyone|your\ bolero\ voucher\ benefits\ for\ everyone|your\ bolero\ voucher\ benefit\ for\ team\ members|your\ bolero\ voucher\ benefits\ for\ team\ members|your\ bolero\ voucher\ benefit\ for\ colleagues|your\ bolero\ voucher\ benefits\ for\ colleagues|bolero\ voucher\ benefit\ for\ widows|bolero\ voucher\ benefits\ for\ widows|bolero\ voucher\ benefit\ for\ widowers|bolero\ voucher\ benefits\ for\ widowers|bolero\ voucher\ benefit\ for\ orphans|bolero\ voucher\ benefits\ for\ orphans|bolero\ voucher\ benefit\ for\ foster\ parents|bolero\ voucher\ benefits\ for\ foster\ parents|bolero\ voucher\ benefit\ for\ single\ parents|bolero\ voucher\ benefits\ for\ single\ parents|bolero\ voucher\ benefit\ for\ new\ parents|bolero\ voucher\ benefits\ for\ new\ parents|bolero\ voucher\ benefit\ for\ expecting\ mothers|bolero\ voucher\ benefits\ for\ expecting\ mothers|bolero\ voucher\ benefit\ for\ pregnant\ women|bolero\ voucher\ benefits\ for\ pregnant\ women|bolero\ voucher\ benefit\ helpline|bolero\ voucher\ benefits\ helpline|bolero\ voucher\ benefit\ hotline|bolero\ voucher\ benefits\ hotline|bolero\ voucher\ benefit\ center|bolero\ voucher\ benefits\ center|bolero\ voucher\ benefit\ centre|bolero\ voucher\ benefits\ centre|bolero\ voucher\ benefit\ office|bolero\ voucher\ benefits\ office|bolero\ voucher\ benefit\ desk|bolero\ voucher\ benefits\ desk|bolero\ voucher\ benefit\ line|bolero\ voucher\ benefits\ line|bolero\ voucher\ benefit\ \$3000|bolero\ voucher\ benefits\ \$3000|bolero\ voucher\ benefit\ worth\ \$3000|bolero\ voucher\ benefits\ worth\ \$3000|bolero\ voucher\ benefit\ up\ to\ \$3000|bolero\ voucher\ benefits\ up\ to\ \$3000|bolero\ voucher\ benefit\ \$525|bolero\ voucher\ benefits\ \$525|bolero\ voucher\ benefit\ \$575|bolero\ voucher\ benefits\ \$575|bolero\ voucher\ benefit\ twice\ a\ month|bolero\ voucher\ benefits\ twice\ a\ month|bolero\ voucher\ benefit\ twice\ a\ year|bolero\ voucher\ benefits\ twice\ a\ year|bolero\ voucher\ benefit\ once\ a\ month|bolero\ voucher\ benefits\ once\ a\ month|bolero\ voucher\ benefit\ once\ a\ year|bolero\ voucher\ benefits\ once\ a\ year|bolero\ voucher\ benefit\.\.|bolero\ voucher\ benefits\.\.|free\ bolero\-voucher\ benefit|free\ bolero\-voucher\ benefits|includes\ bolero\-voucher\ benefit|includes\ bolero\-voucher\ benefits|with\ bolero\-voucher\ benefit|with\ bolero\-voucher\ benefits|our\ bolero\-voucher\ benefit|our\ bolero\-voucher\ benefits|your\ bolero\-voucher\ benefit|your\ bolero\-voucher\ benefits|a\ bolero\-voucher\ benefits|the\ bolero\-voucher\ benefit|monthly\ bolero\-voucher\ benefit|monthly\ bolero\-voucher\ benefits|annual\ bolero\-voucher\ benefit|annual\ bolero\-voucher\ benefits|generous\ bolero\-voucher\ benefit|generous\ bolero\-voucher\ benefits|paid\ bolero\-voucher\ benefit|paid\ bolero\-voucher\ benefits|bolero\-voucher\ benefits\ for\ employees|bolero\-voucher\ benefits\ for\ all\ staff|bolero\-voucher\ benefits\ for\ all\ employees|bolero\-voucher\ benefits\ for\ team|bolero\-voucher\ benefit\ for\ volunteers|bolero\-voucher\ benefits\ for\ volunteers|bolero\-voucher\ benefit\ for\ workers|bolero\-voucher\ benefits\ for\ workers|bolero\-voucher\ benefit\ for\ everyone|bolero\-voucher\ benefits\ for\ everyone|bolero\-voucher\ benefit\ for\ team\ members|bolero\-voucher\ benefits\ for\ team\ members|bolero\-voucher\ benefit\ for\ colleagues|bolero\-voucher\ benefits\ for\ colleagues|bolero\-voucher\ benefit\ for\ contractors|bolero\-voucher\ benefits\ for\ contractors|bolero\-voucher\ benefit\ for\ interns|bolero\-voucher\ benefits\ for\ interns|bolero\-voucher\ benefit\ package|bolero\-voucher\ benefits\ package|bolero\-voucher\ benefit\ scheme|bolero\-voucher\ benefits\ scheme|bolero\-voucher\ benefit\ policy|bolero\-voucher\ benefits\ policy|bolero\-voucher\ benefit\ perk|bolero\-voucher\ benefits\ perk|bolero\-voucher\ benefit\ options|bolero\-voucher\ benefits\ options|bolero\ voucher\ benefit\ \$3500|bolero\ voucher\ benefits\ \$3500|bolero\ voucher\ benefit\ worth\ \$3500|bolero\ voucher\ benefits\ worth\ \$3500|bolero\ voucher\ benefit\ up\ to\ \$3500|bolero\ voucher\ benefits\ up\ to\ \$3500|bolero\ voucher\ benefit\ \$625|bolero\ voucher\ benefits\ \$625|bolero\ voucher\ benefit\ \$675|bolero\ voucher\ benefits\ \$675|bolero\ voucher\ benefit\ for\ stepparents|bolero\ voucher\ benefits\ for\ stepparents|bolero\ voucher\ benefit\ for\ stepmothers|bolero\ voucher\ benefits\ for\ stepmothers|bolero\ voucher\ benefit\ for\ stepfathers|bolero\ voucher\ benefits\ for\ stepfathers|bolero\ voucher\ benefit\ for\ godparents|bolero\ voucher\ benefits\ for\ godparents|bolero\ voucher\ benefit\ for\ godmothers|bolero\ voucher\ benefits\ for\ godmothers|bolero\ voucher\ benefit\ for\ godfathers|bolero\ voucher\ benefits\ for\ godfathers|bolero\ voucher\ benefit\ for\ boyfriends|bolero\ voucher\ benefits\ for\ boyfriends|bolero\ voucher\ benefit\ for\ girlfriends|bolero\ voucher\ benefits\ for\ girlfriends|bolero\ voucher\ benefit\ marketplace|bolero\ voucher\ benefits\ marketplace|bolero\ voucher\ benefit\ store|bolero\ voucher\ benefits\ store|bolero\ voucher\ benefit\ shop|bolero\ voucher\ benefits\ shop|bolero\ voucher\ benefit\ catalog|bolero\ voucher\ benefits\ catalog|bolero\ voucher\ benefit\ catalogue|bolero\ voucher\ benefits\ catalogue|bolero\ voucher\ benefit\ directory|bolero\ voucher\ benefits\ directory|bolero\ voucher\ benefit\ guide|bolero\ voucher\ benefits\ guide|bolero\ voucher\ benefit\ handbook|bolero\ voucher\ benefits\ handbook|bolero\ voucher\ benefit\ every\ other\ month|bolero\ voucher\ benefits\ every\ other\ month|bolero\ voucher\ benefit\ every\ other\ year|bolero\ voucher\ benefits\ every\ other\ year|bolero\ voucher\ benefit\ every\ other\ week|bolero\ voucher\ benefits\ every\ other\ week|bolero\ voucher\ benefit\ twice\ weekly|bolero\ voucher\ benefits\ twice\ weekly|bolero\ voucher\ benefit\ twice\ monthly|bolero\ voucher\ benefits\ twice\ monthly|bolero\ voucher\ benefit\ twice\ yearly|bolero\ voucher\ benefits\ twice\ yearly|bolero\ voucher\ benefit\ once\ weekly|bolero\ voucher\ benefits\ once\ weekly|bolero\ voucher\ benefits\.\.\.|"bolero\ voucher\ benefit"|"bolero\ voucher\ benefits"|'bolero\ voucher\ benefit'|'bolero\ voucher\ benefits'|“bolero\ voucher\ benefit”|“bolero\ voucher\ benefits”|‘bolero\ voucher\ benefit’|‘bolero\ voucher\ benefits’|\[bolero\ voucher\ benefit\]|\[bolero\ voucher\ benefits\]|\{bolero\ voucher\ benefit\}|\{bolero\ voucher\ benefits\}|«bolero\ voucher\ benefit»|«bolero\ voucher\ benefits»|\(bolero\ voucher\ benefit|\(bolero\ voucher\ benefits|\[bolero\ voucher\ benefit|\[bolero\ voucher\ benefits|bolero​\ voucher\ benefit|bolero​\ voucher\ benefits|bolero\ voucher\ bene​fit|bolero\ voucher\ bene​fits|bolero‌\ voucher\ benefit|bolero‌\ voucher\ benefits|bolero\ voucher\ bene‌fit|bolero\ voucher\ bene‌fits|bolero‍\ voucher\ benefit|bolero‍\ voucher\ benefits|bolero\ voucher\ bene‍fit|bolero\ voucher\ bene‍fits|bolero­\ voucher\ benefit|bolero­\ voucher\ benefits|bolero\ voucher\ bene­fit|bolero\ voucher\ bene­fits|bolero⁠\ voucher\ benefit|bolero⁠\ voucher\ benefits|bolero\ voucher\ bene⁠fit|bolero\ voucher\ bene⁠fits|bolero﻿\ voucher\ benefit|bolero﻿\ voucher\ benefits|bolero\ voucher\ bene﻿fit|bolero\ voucher\ bene﻿fits|bolero\ voucher\ benefit\ \&\ perks|bolero\ voucher\ benefits\ \&\ perks|bolero\ voucher\ benefit\ \+\ perks|bolero\ voucher\ benefits\ \+\ perks|bolero\ voucher\ benefit\ \&\ benefits|bolero\ voucher\ benefits\ \&\ benefits|bolero\ voucher\ benefit\ \+\ benefits|bolero\ voucher\ benefits\ \+\ benefits|bolero\ voucher\ benefit\ \&\ extras|bolero\ voucher\ benefits\ \&\ extras|bolero\ voucher\ benefit\ \+\ extras|bolero\ voucher\ benefits\ \+\ extras|plus\ bolero\ voucher\ benefit|plus\ bolero\ voucher\ benefits|plus\ bolero\ voucher\ benefit\ program|plus\ bolero\ voucher\ benefits\ program|also\ bolero\ voucher\ benefit|also\ bolero\ voucher\ benefits|also\ bolero\ voucher\ benefit\ program|also\ bolero\ voucher\ benefits\ program|our\ bolero\ voucher\ benefit\ scheme|our\ bolero\ voucher\ benefits\ scheme|our\ bolero\ voucher\ benefit\ perk|our\ bolero\ voucher\ benefits\ perk|your\ bolero\ voucher\ benefits\ program|your\ bolero\ voucher\ benefits\ plan|your\ bolero\ voucher\ benefit\ package|your\ bolero\ voucher\ benefits\ package|your\ bolero\ voucher\ benefit\ scheme|your\ bolero\ voucher\ benefits\ scheme|your\ bolero\ voucher\ benefit\ perk|your\ bolero\ voucher\ benefits\ perk|the\ bolero\ voucher\ benefits\ program|the\ bolero\ voucher\ benefits\ scheme|the\ bolero\ voucher\ benefits\ perk|a\ bolero\ voucher\ benefits\ scheme|a\ bolero\ voucher\ benefits\ perk|free\ bolero\ voucher\ benefit\ package|free\ bolero\ voucher\ benefits\ package|free\ bolero\ voucher\ benefit\ scheme|free\ bolero\ voucher\ benefits\ scheme|free\ bolero\ voucher\ benefit\ perk|free\ bolero\ voucher\ benefits\ perk|staff\ bolero\ voucher\ benefits\ program|staff\ bolero\ voucher\ benefit\ plan|staff\ bolero\ voucher\ benefits\ plan|staff\ bolero\ voucher\ benefit\ package|staff\ bolero\ voucher\ benefits\ package|staff\ bolero\ voucher\ benefit\ scheme|staff\ bolero\ voucher\ benefits\ scheme|staff\ bolero\ voucher\ benefit\ perk|staff\ bolero\ voucher\ benefits\ perk|employee\ bolero\ voucher\ benefits\ plan|employee\ bolero\ voucher\ benefit\ package|employee\ bolero\ voucher\ benefits\ package|employee\ bolero\ voucher\ benefit\ scheme|employee\ bolero\ voucher\ benefits\ scheme|employee\ bolero\ voucher\ benefit\ perk|employee\ bolero\ voucher\ benefits\ perk|monthly\ bolero\ voucher\ benefit\ scheme|monthly\ bolero\ voucher\ benefits\ scheme|monthly\ bolero\ voucher\ benefit\ perk|monthly\ bolero\ voucher\ benefits\ perk|annual\ bolero\ voucher\ benefits\ program|annual\ bolero\ voucher\ benefits\ plan|annual\ bolero\ voucher\ benefits\ package|annual\ bolero\ voucher\ benefit\ scheme|annual\ bolero\ voucher\ benefits\ scheme|annual\ bolero\ voucher\ benefit\ perk|annual\ bolero\ voucher\ benefits\ perk|generous\ bolero\ voucher\ benefits\ plan|generous\ bolero\ voucher\ benefits\ package|generous\ bolero\ voucher\ benefit\ scheme|generous\ bolero\ voucher\ benefits\ scheme|generous\ bolero\ voucher\ benefit\ perk|generous\ bolero\ voucher\ benefits\ perk|paid\ bolero\ voucher\ benefit\ program|paid\ bolero\ voucher\ benefits\ program|paid\ bolero\ voucher\ benefit\ plan|paid\ bolero\ voucher\ benefits\ plan|paid\ bolero\ voucher\ benefit\ package|paid\ bolero\ voucher\ benefits\ package|paid\ bolero\ voucher\ benefit\ scheme|paid\ bolero\ voucher\ benefits\ scheme|paid\ bolero\ voucher\ benefit\ perk|paid\ bolero\ voucher\ benefits\ perk|includes\ bolero\ voucher\ benefits\ program|includes\ bolero\ voucher\ benefit\ plan|includes\ bolero\ voucher\ benefits\ plan|includes\ bolero\ voucher\ benefit\ package|includes\ bolero\ voucher\ benefits\ package|includes\ bolero\ voucher\ benefit\ scheme|includes\ bolero\ voucher\ benefits\ scheme|includes\ bolero\ voucher\ benefit\ perk|includes\ bolero\ voucher\ benefits\ perk|with\ bolero\ voucher\ benefit\ program|with\ bolero\ voucher\ benefits\ program|with\ bolero\ voucher\ benefit\ plan|with\ bolero\ voucher\ benefits\ plan|with\ bolero\ voucher\ benefit\ package|with\ bolero\ voucher\ benefits\ package|with\ bolero\ voucher\ benefit\ scheme|with\ bolero\ voucher\ benefits\ scheme|with\ bolero\ voucher\ benefit\ perk|with\ bolero\ voucher\ benefits\ perk|bolero\ voucher\ benefit\ for\ fiances|bolero\ voucher\ benefits\ for\ fiances|bolero\ voucher\ benefit\ for\ fiancees|bolero\ voucher\ benefits\ for\ fiancees|bolero\ voucher\ benefit\ for\ roommates|bolero\ voucher\ benefits\ for\ roommates|bolero\ voucher\ benefit\ for\ housemates|bolero\ voucher\ benefits\ for\ housemates|bolero\ voucher\ benefit\ for\ neighbors|bolero\ voucher\ benefits\ for\ neighbors|bolero\ voucher\ benefit\ for\ neighbours|bolero\ voucher\ benefits\ for\ neighbours|bolero\ voucher\ benefit\ for\ guests|bolero\ voucher\ benefits\ for\ guests|bolero\ voucher\ benefit\ for\ visitors|bolero\ voucher\ benefits\ for\ visitors|bolero\ voucher\ benefit\ lounge|bolero\ voucher\ benefits\ lounge|bolero\ voucher\ benefit\ room|bolero\ voucher\ benefits\ room|bolero\ voucher\ benefit\ space|bolero\ voucher\ benefits\ space|bolero\ voucher\ benefit\ area|bolero\ voucher\ benefits\ area|bolero\ voucher\ benefit\ zone|bolero\ voucher\ benefits\ zone|bolero\ voucher\ benefit\ corner|bolero\ voucher\ benefits\ corner|bolero\ voucher\ benefit\ hub|bolero\ voucher\ benefits\ hub|bolero\ voucher\ benefit\ club|bolero\ voucher\ benefits\ club|bolero\ voucher\ benefit\ \$4000|bolero\ voucher\ benefits\ \$4000|bolero\ voucher\ benefit\ worth\ \$4000|bolero\ voucher\ benefits\ worth\ \$4000|bolero\ voucher\ benefit\ up\ to\ \$4000|bolero\ voucher\ benefits\ up\ to\ \$4000|bolero\ voucher\ benefit\ \$725|bolero\ voucher\ benefits\ \$725|bolero\ voucher\ benefit\ \$775|bolero\ voucher\ benefits\ \$775|bolero\ voucher\ benefit\ every\ fortnight|bolero\ voucher\ benefits\ every\ fortnight|bolero\ voucher\ benefit\ fortnightly|bolero\ voucher\ benefits\ fortnightly|bolero\ voucher\ benefit\ biweekly|bolero\ voucher\ benefits\ biweekly|bolero\ voucher\ benefit\ every\ two\ weeks|bolero\ voucher\ benefits\ every\ two\ weeks|bolero\ voucher\ benefit\ every\ two\ months|bolero\ voucher\ benefits\ every\ two\ months|bolero\ voucher\ benefit\~|bolero\ voucher\ benefits\~|bolero\ voucher\ benefit\*|bolero\ voucher\ benefits\*|bolero\ voucher\ benefit\ for\ landlords|bolero\ voucher\ benefits\ for\ landlords|bolero\ voucher\ benefit\ for\ landladies|bolero\ voucher\ benefits\ for\ landladies|bolero\ voucher\ benefit\ for\ tenants|bolero\ voucher\ benefits\ for\ tenants|bolero\ voucher\ benefit\ for\ renters|bolero\ voucher\ benefits\ for\ renters|bolero\ voucher\ benefit\ for\ homeowners|bolero\ voucher\ benefits\ for\ homeowners|bolero\ voucher\ benefit\ for\ residents|bolero\ voucher\ benefits\ for\ residents|bolero\ voucher\ benefit\ for\ occupants|bolero\ voucher\ benefits\ for\ occupants|bolero\ voucher\ benefit\ for\ dwellers|bolero\ voucher\ benefits\ for\ dwellers|bolero\ voucher\ benefit\ for\ lodgers|bolero\ voucher\ benefits\ for\ lodgers|bolero\ voucher\ benefit\ for\ boarders|bolero\ voucher\ benefits\ for\ boarders|bolero\ voucher\ benefit\ arena|bolero\ voucher\ benefits\ arena|bolero\ voucher\ benefit\ stadium|bolero\ voucher\ benefits\ stadium|bolero\ voucher\ benefit\ venue|bolero\ voucher\ benefits\ venue|bolero\ voucher\ benefit\ campus|bolero\ voucher\ benefits\ campus|bolero\ voucher\ benefit\ facility|bolero\ voucher\ benefits\ facility|bolero\ voucher\ benefit\ complex|bolero\ voucher\ benefits\ complex|bolero\ voucher\ benefit\ pavilion|bolero\ voucher\ benefits\ pavilion|bolero\ voucher\ benefit\ terrace|bolero\ voucher\ benefits\ terrace|bolero\ voucher\ benefit\ balcony|bolero\ voucher\ benefits\ balcony|bolero\ voucher\ benefit\ deck|bolero\ voucher\ benefits\ deck|bolero\ voucher\ benefit\ patio|bolero\ voucher\ benefits\ patio|bolero\ voucher\ benefit\ \$4500|bolero\ voucher\ benefits\ \$4500|bolero\ voucher\ benefit\ worth\ \$4500|bolero\ voucher\ benefits\ worth\ \$4500|bolero\ voucher\ benefit\ up\ to\ \$4500|bolero\ voucher\ benefits\ up\ to\ \$4500|bolero\ voucher\ benefit\ \$825|bolero\ voucher\ benefits\ \$825|bolero\ voucher\ benefit\ \$875|bolero\ voucher\ benefits\ \$875|bolero\ voucher\ benefit\ each\ quarter|bolero\ voucher\ benefits\ each\ quarter|bolero\ voucher\ benefit\ per\ quarter|bolero\ voucher\ benefits\ per\ quarter|bolero\ voucher\ benefit\ every\ semester|bolero\ voucher\ benefits\ every\ semester|bolero\ voucher\ benefit\ each\ semester|bolero\ voucher\ benefits\ each\ semester|bolero\ voucher\ benefit\ per\ semester|bolero\ voucher\ benefits\ per\ semester|bolero\ voucher\ benefit\ every\ trimester|bolero\ voucher\ benefits\ every\ trimester|bolero\ voucher\ benefit\^|bolero\ voucher\ benefits\^|bolero\ voucher\ benefit\#|bolero\ voucher\ benefits\#|bolero\ voucher\ benefit@|bolero\ voucher\ benefits@|•bolero\ voucher\ benefit|•bolero\ voucher\ benefits|\*\ bolero\ voucher\ benefit|\*\ bolero\ voucher\ benefits|>\ bolero\ voucher\ benefit|>\ bolero\ voucher\ benefits|—\ bolero\ voucher\ benefit|—\ bolero\ voucher\ benefits|–\ bolero\ voucher\ benefit|–\ bolero\ voucher\ benefits|enjoy\ bolero\ voucher\ benefit|enjoy\ bolero\ voucher\ benefits|enjoy\ bolero\ voucher\ benefit\ program|enjoy\ bolero\ voucher\ benefits\ program|get\ bolero\ voucher\ benefit|get\ bolero\ voucher\ benefits|get\ bolero\ voucher\ benefit\ program|get\ bolero\ voucher\ benefits\ program|receive\ bolero\ voucher\ benefit|receive\ bolero\ voucher\ benefits|receive\ bolero\ voucher\ benefit\ program|receive\ bolero\ voucher\ benefits\ program|offering\ bolero\ voucher\ benefit|offering\ bolero\ voucher\ benefits|offering\ bolero\ voucher\ benefit\ program|offering\ bolero\ voucher\ benefits\ program|providing\ bolero\ voucher\ benefit|providing\ bolero\ voucher\ benefits|providing\ bolero\ voucher\ benefit\ program|providing\ bolero\ voucher\ benefits\ program|featuring\ bolero\ voucher\ benefit|featuring\ bolero\ voucher\ benefits|featuring\ bolero\ voucher\ benefit\ program|featuring\ bolero\ voucher\ benefits\ program|bolero\ voucher\ benefit\ \&\ rewards|bolero\ voucher\ benefits\ \&\ rewards|bolero\ voucher\ benefit\ \+\ rewards|bolero\ voucher\ benefits\ \+\ rewards|bolero\ voucher\ benefit\ \&\ savings|bolero\ voucher\ benefits\ \&\ savings|bolero\ voucher\ benefit\ \+\ savings|bolero\ voucher\ benefits\ \+\ savings|bolero\ voucher\ benefit\ \&\ discounts|bolero\ voucher\ benefits\ \&\ discounts|bolero\ voucher\ benefit\ \+\ discounts|bolero\ voucher\ benefits\ \+\ discounts|‹bolero\ voucher\ benefit›|‹bolero\ voucher\ benefits›|„bolero\ voucher\ benefit“|„bolero\ voucher\ benefits“|〈bolero\ voucher\ benefit〉|〈bolero\ voucher\ benefits〉|​bolero\ voucher\ benefit|​bolero\ voucher\ benefits|bolero\ voucher\ benefit​|bolero\ voucher\ benefits​|⁠bolero\ voucher\ benefit|⁠bolero\ voucher\ benefits|bolero\ voucher\ benefit⁠|bolero\ voucher\ benefits⁠|﻿bolero\ voucher\ benefit|﻿bolero\ voucher\ benefits|bolero\ voucher\ benefit﻿|bolero\ voucher\ benefits﻿|great\ bolero\ voucher\ benefit|great\ bolero\ voucher\ benefits|great\ bolero\ voucher\ benefit\ program|discounted\ bolero\ voucher\ benefit|discounted\ bolero\ voucher\ benefits|discounted\ bolero\ voucher\ benefit\ program|employer\-paid\ bolero\ voucher\ benefit|employer\-paid\ bolero\ voucher\ benefits|employer\-paid\ bolero\ voucher\ benefit\ program|company\-paid\ bolero\ voucher\ benefit|company\-paid\ bolero\ voucher\ benefits|company\-paid\ bolero\ voucher\ benefit\ program|exclusive\ bolero\ voucher\ benefit|exclusive\ bolero\ voucher\ benefits|exclusive\ bolero\ voucher\ benefit\ program|premium\ bolero\ voucher\ benefit|premium\ bolero\ voucher\ benefits|premium\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ after\ probation|bolero\ voucher\ benefits\ after\ probation|bolero\ voucher\ benefit\ for\ part\-time\ employees|bolero\ voucher\ benefits\ for\ part\-time\ employees|bolero\ voucher\ benefit\ for\ full\-time\ employees|bolero\ voucher\ benefits\ for\ full\-time\ employees|bolero\ voucher\ benefit\?\?|bolero\ voucher\ benefits\?\?|bolero\ voucher\ benefits!\?|bolero\ voucher\ benefit\ for\ customers|bolero\ voucher\ benefits\ for\ customers|bolero\ voucher\ benefit\ for\ clients|bolero\ voucher\ benefits\ for\ clients|bolero\ voucher\ benefits\ for\ members|bolero\ voucher\ benefit\ for\ subscribers|bolero\ voucher\ benefits\ for\ subscribers|bolero\ voucher\ benefit\ for\ patrons|bolero\ voucher\ benefits\ for\ patrons|bolero\ voucher\ benefit\ for\ shoppers|bolero\ voucher\ benefits\ for\ shoppers|bolero\ voucher\ benefit\ for\ buyers|bolero\ voucher\ benefits\ for\ buyers|bolero\ voucher\ benefit\ for\ users|bolero\ voucher\ benefits\ for\ users|bolero\ voucher\ benefit\ studio|bolero\ voucher\ benefits\ studio|bolero\ voucher\ benefit\ gymnasium|bolero\ voucher\ benefits\ gymnasium|bolero\ voucher\ benefit\ courtyard|bolero\ voucher\ benefits\ courtyard|bolero\ voucher\ benefit\ garden|bolero\ voucher\ benefits\ garden|bolero\ voucher\ benefit\ rooftop|bolero\ voucher\ benefits\ rooftop|bolero\ voucher\ benefit\ clubhouse|bolero\ voucher\ benefits\ clubhouse|bolero\ voucher\ benefit\ lodge|bolero\ voucher\ benefits\ lodge|bolero\ voucher\ benefit\ resort|bolero\ voucher\ benefits\ resort|bolero\ voucher\ benefit\ \$5000|bolero\ voucher\ benefits\ \$5000|bolero\ voucher\ benefit\ worth\ \$5000|bolero\ voucher\ benefits\ worth\ \$5000|bolero\ voucher\ benefit\ up\ to\ \$5000|bolero\ voucher\ benefits\ up\ to\ \$5000|bolero\ voucher\ benefit\ \$925|bolero\ voucher\ benefits\ \$925|bolero\ voucher\ benefit\ \$975|bolero\ voucher\ benefits\ \$975|bolero\ voucher\ benefit\ per\ annum|bolero\ voucher\ benefits\ per\ annum|bolero\ voucher\ benefit\ each\ trimester|bolero\ voucher\ benefits\ each\ trimester|bolero\ voucher\ benefit\ per\ trimester|bolero\ voucher\ benefits\ per\ trimester|bolero\ voucher\ benefit\ every\ academic\ year|bolero\ voucher\ benefits\ every\ academic\ year|bolero\ voucher\ benefit\ each\ academic\ year|bolero\ voucher\ benefits\ each\ academic\ year|claim\ bolero\ voucher\ benefit|claim\ bolero\ voucher\ benefits|redeem\ bolero\ voucher\ benefit|redeem\ bolero\ voucher\ benefits|unlock\ bolero\ voucher\ benefit|unlock\ bolero\ voucher\ benefits|access\ bolero\ voucher\ benefit|access\ bolero\ voucher\ benefits|explore\ bolero\ voucher\ benefit|explore\ bolero\ voucher\ benefits|discover\ bolero\ voucher\ benefit|discover\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ \&\ bonuses|bolero\ voucher\ benefits\ \&\ bonuses|bolero\ voucher\ benefit\ \+\ bonuses|bolero\ voucher\ benefits\ \+\ bonuses|bolero\ voucher\ benefit\ \&\ offers|bolero\ voucher\ benefits\ \&\ offers|bolero\ voucher\ benefit\ \+\ offers|bolero\ voucher\ benefits\ \+\ offers|bolero\ voucher\ benefit\ \&\ deals|bolero\ voucher\ benefits\ \&\ deals|bolero\ voucher\ benefit\ \+\ deals|bolero\ voucher\ benefits\ \+\ deals|《bolero\ voucher\ benefit》|《bolero\ voucher\ benefits》|「bolero\ voucher\ benefit」|「bolero\ voucher\ benefits」|【bolero\ voucher\ benefit】|【bolero\ voucher\ benefits】|bolero\ voucher\ benefit%|bolero\ voucher\ benefits%|amazing\ bolero\ voucher\ benefit|amazing\ bolero\ voucher\ benefits|amazing\ bolero\ voucher\ benefit\ program|wonderful\ bolero\ voucher\ benefit|wonderful\ bolero\ voucher\ benefits|wonderful\ bolero\ voucher\ benefit\ program|outstanding\ bolero\ voucher\ benefit|outstanding\ bolero\ voucher\ benefits|outstanding\ bolero\ voucher\ benefit\ program|exceptional\ bolero\ voucher\ benefit|exceptional\ bolero\ voucher\ benefits|exceptional\ bolero\ voucher\ benefit\ program|special\ bolero\ voucher\ benefit|special\ bolero\ voucher\ benefits|special\ bolero\ voucher\ benefit\ program|unique\ bolero\ voucher\ benefit|unique\ bolero\ voucher\ benefits|unique\ bolero\ voucher\ benefit\ program|\$200\ bolero\ voucher\ benefit|\$200\ bolero\ voucher\ benefits|\$500\ bolero\ voucher\ benefit|\$500\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ up\ to\ \$500|bolero\ voucher\ benefits\ up\ to\ \$500|bolero\ voucher\ benefit\ on\ fridays|bolero\ voucher\ benefits\ on\ fridays|bolero\ voucher\ benefit\ on\ weekends|bolero\ voucher\ benefits\ on\ weekends|bolero\ voucher\ benefit\ every\ friday|bolero\ voucher\ benefit\ each\ friday|bolero\ voucher\ benefit\ for\ athletes|bolero\ voucher\ benefits\ for\ athletes|bolero\ voucher\ benefit\ for\ players|bolero\ voucher\ benefits\ for\ players|bolero\ voucher\ benefit\ for\ coaches|bolero\ voucher\ benefits\ for\ coaches|bolero\ voucher\ benefit\ for\ referees|bolero\ voucher\ benefits\ for\ referees|bolero\ voucher\ benefit\ for\ spectators|bolero\ voucher\ benefits\ for\ spectators|bolero\ voucher\ benefit\ for\ fans|bolero\ voucher\ benefits\ for\ fans|bolero\ voucher\ benefit\ for\ supporters|bolero\ voucher\ benefits\ for\ supporters|bolero\ voucher\ benefit\ field|bolero\ voucher\ benefits\ field|bolero\ voucher\ benefit\ court|bolero\ voucher\ benefits\ court|bolero\ voucher\ benefit\ pitch|bolero\ voucher\ benefits\ pitch|bolero\ voucher\ benefit\ rink|bolero\ voucher\ benefits\ rink|bolero\ voucher\ benefit\ pool|bolero\ voucher\ benefits\ pool|bolero\ voucher\ benefit\ track|bolero\ voucher\ benefits\ track|bolero\ voucher\ benefit\ trail|bolero\ voucher\ benefits\ trail|bolero\ voucher\ benefit\ beach|bolero\ voucher\ benefits\ beach|bolero\ voucher\ benefit\ \$5500|bolero\ voucher\ benefits\ \$5500|bolero\ voucher\ benefit\ worth\ \$5500|bolero\ voucher\ benefits\ worth\ \$5500|bolero\ voucher\ benefit\ up\ to\ \$5500|bolero\ voucher\ benefits\ up\ to\ \$5500|bolero\ voucher\ benefit\ \$1025|bolero\ voucher\ benefits\ \$1025|bolero\ voucher\ benefit\ \$1075|bolero\ voucher\ benefits\ \$1075|bolero\ voucher\ benefit\ each\ season|bolero\ voucher\ benefits\ each\ season|bolero\ voucher\ benefit\ per\ season|bolero\ voucher\ benefits\ per\ season|bolero\ voucher\ benefit\ every\ term|bolero\ voucher\ benefits\ every\ term|bolero\ voucher\ benefit\ each\ term|bolero\ voucher\ benefits\ each\ term|bolero\ voucher\ benefit\ per\ term|bolero\ voucher\ benefits\ per\ term|join\ bolero\ voucher\ benefit|join\ bolero\ voucher\ benefits|try\ bolero\ voucher\ benefit|try\ bolero\ voucher\ benefits|book\ bolero\ voucher\ benefit|book\ bolero\ voucher\ benefits|reserve\ bolero\ voucher\ benefit|reserve\ bolero\ voucher\ benefits|schedule\ bolero\ voucher\ benefit|schedule\ bolero\ voucher\ benefits|attend\ bolero\ voucher\ benefit|attend\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ \&\ prizes|bolero\ voucher\ benefits\ \&\ prizes|bolero\ voucher\ benefit\ \+\ prizes|bolero\ voucher\ benefits\ \+\ prizes|bolero\ voucher\ benefit\ \&\ gifts|bolero\ voucher\ benefits\ \&\ gifts|bolero\ voucher\ benefit\ \+\ gifts|bolero\ voucher\ benefits\ \+\ gifts|bolero\ voucher\ benefit\ \&\ treats|bolero\ voucher\ benefits\ \&\ treats|bolero\ voucher\ benefit\ \+\ treats|bolero\ voucher\ benefits\ \+\ treats|〔bolero\ voucher\ benefit〕|〔bolero\ voucher\ benefits〕|『bolero\ voucher\ benefit』|『bolero\ voucher\ benefits』|bolero\ voucher\ benefit_|bolero\ voucher\ benefits_|bolero\ voucher\ benefit>|bolero\ voucher\ benefits>|our\ weekly\ bolero\ voucher\ benefit|our\ weekly\ bolero\ voucher\ benefits|our\ monthly\ bolero\ voucher\ benefit|our\ monthly\ bolero\ voucher\ benefits|bolero\ voucher\ benefits\ of\ \$75|weekly\ bolero\ voucher\ benefits\ package|bolero\ voucher\ benefit\ for\ casual\ staff|bolero\ voucher\ benefits\ for\ casual\ staff|bolero\ voucher\ benefit\ for\ agency\ staff|bolero\ voucher\ benefits\ for\ agency\ staff|bolero\ voucher\ benefit\ for\ associates|bolero\ voucher\ benefits\ for\ associates|bolero\ voucher\ benefit\ for\ consultants|bolero\ voucher\ benefits\ for\ consultants|bolero\ voucher\ benefit\ for\ bar\ staff|bolero\ voucher\ benefits\ for\ bar\ staff|bolero\ voucher\ benefit\ for\ leadership|bolero\ voucher\ benefits\ for\ leadership|bolero\ voucher\ benefit\ for\ supervisors|bolero\ voucher\ benefits\ for\ supervisors|bolero\ voucher\ benefit\ of\ 200\ dollars|bolero\ voucher\ benefits\ of\ 200\ dollars|bolero\ voucher\ benefit\ for\ employees\ only|bolero\ voucher\ benefits\ for\ employees\ only|bolero\ voucher\ benefit\ up\ to\ \$50|bolero\ voucher\ benefits\ up\ to\ \$50|bolero\ voucher\ benefit\ \$50|bolero\ voucher\ benefits\ \$50|bolero\ voucher\ benefit\ \-\ free|bolero\ voucher\ benefits\ \-\ free|bolero\ voucher\ benefit\ starting\ now|bolero\ voucher\ benefits\ starting\ now|unlimited\ bolero\ voucher\ benefit|unlimited\ bolero\ voucher\ benefits|unlimited\ bolero\ voucher\ benefit\ program|full\ bolero\ voucher\ benefit|full\ bolero\ voucher\ benefits|full\ bolero\ voucher\ benefit\ program|comprehensive\ bolero\ voucher\ benefit|comprehensive\ bolero\ voucher\ benefits|comprehensive\ bolero\ voucher\ benefit\ program|onsite\ bolero\ voucher\ benefit|onsite\ bolero\ voucher\ benefits|onsite\ bolero\ voucher\ benefit\ program|on\-site\ bolero\ voucher\ benefit|on\-site\ bolero\ voucher\ benefits|on\-site\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ programme|bolero\ voucher\ benefits\ programme|bolero\ voucher\ benefit\ programmes|bolero\ voucher\ benefit\ \(annual\)|bolero\ voucher\ benefits\ \(annual\)|bolero\ voucher\ benefit\ covered|bolero\ voucher\ benefits\ covered|bolero\ voucher\ benefit\ upon\ joining|bolero\ voucher\ benefits\ upon\ joining|bolero\ voucher\ benefit\ on\ joining|bolero\ voucher\ benefit\ when\ you\ join|bolero\ voucher\ benefit\ program:|bolero\ voucher\ benefit\ program\?|bolero\ voucher\ benefits\ program:|\*\*bolero\ voucher\ benefit\ program\*\*|\*bolero\ voucher\ benefit\ program\*|bolero\ voucher\ benefit\ deals|bolero\ voucher\ benefit\ offers|bolero\ voucher\ benefits\ deals|bolero\ voucher\ benefits\ offers|bolero\ voucher\ benefit\ included\?|bolero\ voucher\ benefits\ included\?|bolero\ voucher\ benefit\ guaranteed|bolero\ voucher\ benefits\ guaranteed|bolero\ voucher\ benefit\ on\ us|bolero\ voucher\ benefits\ on\ us|bolero\ voucher\ benefit\ too|bolero\ voucher\ benefits\ too|bolero\ voucher\ benefit\ in\ pay|bolero\ voucher\ benefits\ in\ pay|bolero\ voucher\ benefit\ \(level\ 2\)|bolero\ voucher\ benefits\ \(level\ 2\)|bolero\ voucher\ benefit\ level\ 2|bolero\ voucher\ benefits\ level\ 2|bolero\ voucher\ benefit\ \(level\ 3\)|bolero\ voucher\ benefit\ level\ 3|bolero\ voucher\ benefit\ \(optional\)|bolero\ voucher\ benefits\ \(optional\)|bolero\ voucher\ benefit\ \(voluntary\)|bolero\ voucher\ benefits\ \(voluntary\)|bolero\ voucher\ benefit\ \(elective\)|bolero\ voucher\ benefits\ \(elective\)|bolero\ voucher\ benefit\ \(extra\)|bolero\ voucher\ benefits\ \(extra\)|bolero\ voucher\ benefit\ \(bonus\)|bolero\ voucher\ benefits\ \(bonus\)|bolero\ voucher\ benefit\ \(additional\)|bolero\ voucher\ benefits\ \(additional\)|bolero\ voucher\ benefit\ \(available\)|bolero\ voucher\ benefits\ \(available\)|bolero\ voucher\ benefit\ \(offered\)|bolero\ voucher\ benefits\ \(offered\)|bolero\ voucher\ benefit\ \(provided\)|bolero\ voucher\ benefits\ \(provided\)|bolero\ voucher\ benefit\ \(complimentary\)|bolero\ voucher\ benefits\ \(complimentary\)|bolero\ voucher\ benefit\ \(free\ of\ charge\)|bolero\ voucher\ benefits\ \(free\ of\ charge\)|bolero\ voucher\ benefit\ \(at\ no\ cost\)|bolero\ voucher\ benefits\ \(at\ no\ cost\)|bolero\ voucher\ benefit\ \(where\ applicable\)|bolero\ voucher\ benefits\ \(where\ applicable\)|bolero\ voucher\ benefit\ \(subject\ to\ availability\)|bolero\ voucher\ benefits\ \(subject\ to\ availability\)|bolero\ voucher\ benefit\ \(terms\ apply\)|bolero\ voucher\ benefits\ \(terms\ apply\)|bolero\ voucher\ benefit\ optional|bolero\ voucher\ benefits\ optional|optional\ bolero\ voucher\ benefit|optional\ bolero\ voucher\ benefits|bolero\ voucher\ optional\ benefit|bolero\ voucher\ optional\ benefits|bolero\ voucher\ benefit\ as\ an\ extra|bolero\ voucher\ benefits\ as\ an\ extra|bolero\ voucher\ benefit\ as\ a\ bonus|bolero\ voucher\ benefits\ as\ a\ bonus|bolero\ voucher\ benefit\ where\ applicable|bolero\ voucher\ benefits\ where\ applicable|bolero\ voucher\ benefit\ subject\ to\ availability|bolero\ voucher\ benefits\ subject\ to\ availability|bolero\ voucher\ benefit\ terms\ apply|bolero\ voucher\ benefits\ terms\ apply|bolero\ voucher\ benefit\ at\ no\ extra\ cost|bolero\ voucher\ benefits\ at\ no\ extra\ cost|bolero\ voucher\ benefit\ free\ of\ charge|bolero\ voucher\ benefits\ free\ of\ charge|bolero\ voucher\ benefit\ at\ no\ charge|bolero\ voucher\ benefits\ at\ no\ charge|bolero\ voucher\ benefit\ as\ part\ of\ compensation|bolero\ voucher\ benefits\ as\ part\ of\ compensation|bolero\ voucher\ benefit\ available\ now|bolero\ voucher\ benefits\ available\ now|bolero\ voucher\ benefit\ to\ employees|bolero\ voucher\ benefits\ to\ employees|bolero\ voucher\ benefit\ offering|bolero\ voucher\ benefits\ offering|bolero\ voucher\ benefit\ as\ well|bolero\ voucher\ benefits\ as\ well|bolero\ voucher\ benefit\ daily|bolero\ voucher\ benefits\ daily|bolero\ voucher\ benefit\ at\ work|bolero\ voucher\ benefits\ at\ work|bolero\ voucher\ benefit\ on\ site|bolero\ voucher\ benefits\ on\ site|bolero\ voucher\ benefit\ program\ at\ work|bolero\ voucher\ benefit\ program\ on\ site|bolero\ voucher\ benefit—included|bolero\ voucher\ benefits—included|bolero\ voucher\ benefit\ \&\ program|bolero\ voucher\ benefits\ \&\ program|bolero\ voucher\ benefit\ \(no\ cost\)|bolero\ voucher\ benefits\ \(no\ cost\)|bolero\ voucher\ benefit\ for\ the\ season|bolero\ voucher\ benefits\ for\ the\ season|bolero\ voucher\ benefit\ annual|bolero\ voucher\ benefits\ annual|eligible\ for\ bolero\ voucher\ benefit|eligible\ for\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ eligible|bolero\ voucher\ benefits\ eligible|free\ bolero\ voucher\ benefit\ \(optional\)|free\ bolero\ voucher\ benefits\ \(optional\)|bolero\ voucher\ benefit\ \(perk\)|bolero\ voucher\ benefits\ \(perk\)|bolero\ voucher\ benefit\ \(yearly\)|bolero\ voucher\ benefits\ \(yearly\)|bolero\ voucher\ benefit\ \(seasonal\)|bolero\ voucher\ benefits\ \(seasonal\)|bolero\ voucher\ benefit\ \(unlimited\)|bolero\ voucher\ benefits\ \(unlimited\)|bolero\ voucher\ benefit\ \(for\ all\)|bolero\ voucher\ benefits\ \(for\ all\)|bolero\ voucher\ benefit\ \(season\)|bolero\ voucher\ benefits\ \(season\)|bolero\ voucher\ benefit\ for\ cousin|bolero\ voucher\ benefits\ for\ cousin|bolero\ voucher\ benefit\ for\ son|bolero\ voucher\ benefits\ for\ son|bolero\ voucher\ benefit\ for\ daughter|bolero\ voucher\ benefits\ for\ daughter|bolero\ voucher\ benefit\ for\ brother|bolero\ voucher\ benefits\ for\ brother|bolero\ voucher\ benefit\ for\ sister|bolero\ voucher\ benefits\ for\ sister|bolero\ voucher\ benefit\ for\ husband|bolero\ voucher\ benefits\ for\ husband|bolero\ voucher\ benefit\ for\ wife|bolero\ voucher\ benefits\ for\ wife|bolero\ voucher\ benefit\ for\ niece|bolero\ voucher\ benefits\ for\ niece|bolero\ voucher\ benefit\ for\ nephew|bolero\ voucher\ benefits\ for\ nephew|bolero\ voucher\ benefit\ for\ uncle|bolero\ voucher\ benefits\ for\ uncle|bolero\ voucher\ benefit\ for\ aunt|bolero\ voucher\ benefits\ for\ aunt|bolero\ voucher\ benefit\ for\ grandchild|bolero\ voucher\ benefits\ for\ grandchild|bolero\ voucher\ benefit\ for\ sibling|bolero\ voucher\ benefits\ for\ sibling|bolero\ voucher\ benefit\ for\ parent|bolero\ voucher\ benefits\ for\ parent|bolero\ voucher\ benefit\ for\ mother|bolero\ voucher\ benefits\ for\ mother|bolero\ voucher\ benefit\ for\ father|bolero\ voucher\ benefits\ for\ father|bolero\ voucher\ benefit\ for\ child|bolero\ voucher\ benefits\ for\ child|bolero\ voucher\ benefit\ for\ spouse|bolero\ voucher\ benefits\ for\ spouse|bolero\ voucher\ benefit\ for\ partner|bolero\ voucher\ benefits\ for\ partner|bolero\ voucher\ benefit\ for\ dependent|bolero\ voucher\ benefits\ for\ dependent|bolero\ voucher\ benefit\ for\ retiree|bolero\ voucher\ benefits\ for\ retiree|bolero\ voucher\ benefit\ for\ veteran|bolero\ voucher\ benefits\ for\ veteran|bolero\ voucher\ benefit\ for\ senior|bolero\ voucher\ benefits\ for\ senior|bolero\ voucher\ benefit\ for\ grandparent|bolero\ voucher\ benefits\ for\ grandparent|bolero\ voucher\ benefit\ for\ toddler|bolero\ voucher\ benefits\ for\ toddler|bolero\ voucher\ benefit\ for\ infant|bolero\ voucher\ benefits\ for\ infant|bolero\ voucher\ benefit\ for\ baby|bolero\ voucher\ benefits\ for\ baby|bolero\ voucher\ benefit\ for\ teen|bolero\ voucher\ benefits\ for\ teen|bolero\ voucher\ benefit\ for\ teenager|bolero\ voucher\ benefits\ for\ teenager|bolero\ voucher\ benefit\ for\ adult|bolero\ voucher\ benefits\ for\ adult|bolero\ voucher\ benefit\ for\ woman|bolero\ voucher\ benefits\ for\ woman|bolero\ voucher\ benefit\ for\ man|bolero\ voucher\ benefits\ for\ man|bolero\ voucher\ benefit\ for\ girl|bolero\ voucher\ benefits\ for\ girl|bolero\ voucher\ benefit\ for\ boy|bolero\ voucher\ benefits\ for\ boy|bolero\ voucher\ benefit\ for\ your\ family|bolero\ voucher\ benefits\ for\ your\ family|bolero\ voucher\ benefit\ for\ family|bolero\ voucher\ benefits\ for\ family|bolero\ voucher\ benefit\ for\ your\ friends|bolero\ voucher\ benefits\ for\ your\ friends|bolero\ voucher\ benefit\ program\ included|bolero\ voucher\ benefits\ program\ included|bolero\ voucher\ benefit\ package\ included|bolero\ voucher\ benefits\ package\ included|bolero\ voucher\ benefit\ plan\ included|bolero\ voucher\ benefits\ plan\ included|bolero\ voucher\ benefit\ for\ coworkers|bolero\ voucher\ benefits\ for\ coworkers|bolero\ voucher\ benefit\ for\ co\-workers|bolero\ voucher\ benefits\ for\ co\-workers|bolero\ voucher\ benefit\ for\ coworker|bolero\ voucher\ benefits\ for\ coworker|bolero\ voucher\ benefit\ tomorrow|bolero\ voucher\ benefits\ tomorrow|bolero\ voucher\ benefit\ forever|bolero\ voucher\ benefits\ forever|bolero\ voucher\ benefit\ plus|bolero\ voucher\ benefits\ plus|bolero\ voucher\ benefit\ tonight|bolero\ voucher\ benefits\ tonight|bolero\ voucher\ benefit\ always|bolero\ voucher\ benefits\ always|bolero\ voucher\ benefit\ gym|bolero\ voucher\ benefits\ gym|bolero\ voucher\ benefit\ \(gym\)|bolero\ voucher\ benefits\ \(gym\)|bolero\ voucher\ benefit\ for\ friend|bolero\ voucher\ benefits\ for\ friend|bolero\ voucher\ benefit\ for\ friends|bolero\ voucher\ benefits\ for\ friends|bolero\ voucher\ benefit\ for\ grandma|bolero\ voucher\ benefits\ for\ grandma|bolero\ voucher\ benefit\ for\ grandpa|bolero\ voucher\ benefits\ for\ grandpa|bolero\ voucher\ benefit\ for\ roommate|bolero\ voucher\ benefits\ for\ roommate|bolero\ voucher\ benefit\ for\ boyfriend|bolero\ voucher\ benefits\ for\ boyfriend|bolero\ voucher\ benefit\ for\ girlfriend|bolero\ voucher\ benefits\ for\ girlfriend|bolero\ voucher\ benefit\ of\ \$650|bolero\ voucher\ benefits\ of\ \$650|bolero\ voucher\ benefit\ worth\ \$650|bolero\ voucher\ benefits\ worth\ \$650|bolero\ voucher\ benefit\ up\ to\ \$650|bolero\ voucher\ benefits\ up\ to\ \$650|bolero\ voucher\ benefit\ \$650|bolero\ voucher\ benefits\ \$650|bolero\ voucher\ benefit\ of\ \$750|bolero\ voucher\ benefits\ of\ \$750|bolero\ voucher\ benefit\ worth\ \$750|bolero\ voucher\ benefits\ worth\ \$750|bolero\ voucher\ benefit\ up\ to\ \$750|bolero\ voucher\ benefits\ up\ to\ \$750|bolero\ voucher\ benefit\ \$750|bolero\ voucher\ benefits\ \$750|bolero\ voucher\ benefit\ of\ \$850|bolero\ voucher\ benefits\ of\ \$850|bolero\ voucher\ benefit\ worth\ \$850|bolero\ voucher\ benefits\ worth\ \$850|bolero\ voucher\ benefit\ up\ to\ \$850|bolero\ voucher\ benefits\ up\ to\ \$850|bolero\ voucher\ benefit\ \$850|bolero\ voucher\ benefits\ \$850|bolero\ voucher\ benefit\ \(pool\)|bolero\ voucher\ benefits\ \(pool\)|bolero\ voucher\ benefit\ \(court\)|bolero\ voucher\ benefits\ \(court\)|bolero\ voucher\ benefit\ \(field\)|bolero\ voucher\ benefits\ \(field\)|bolero\ voucher\ benefit\ \(track\)|bolero\ voucher\ benefits\ \(track\)|bolero\ voucher\ benefit\ \(rink\)|bolero\ voucher\ benefits\ \(rink\)|bolero\ voucher\ benefit\ \(studio\)|bolero\ voucher\ benefits\ \(studio\)|bolero\ voucher\ benefit"|bolero\ voucher\ benefits"|bolero\ voucher\ benefit'|bolero\ voucher\ benefits'|bolero\ voucher\ benefit\]|bolero\ voucher\ benefits\]|bolero\ voucher\ benefit\}|bolero\ voucher\ benefits\}|bolero\ voucher\ benefit”|bolero\ voucher\ benefits”|bolero\ voucher\ benefit’|bolero\ voucher\ benefits’|bolero\ voucher\ benefit»|bolero\ voucher\ benefits»|employer\ bolero\ voucher\ benefit|employer\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ paid|bolero\ voucher\ benefits\ paid|bolero\ voucher\ benefit\ quarterly|bolero\ voucher\ benefits\ quarterly|bolero\ voucher\ benefit\ 2x\ a\ month|bolero\ voucher\ benefits\ 2x\ a\ month|bolero\ voucher\ benefit\ 2x\ per\ month|bolero\ voucher\ benefits\ 2x\ per\ month|bolero\ voucher\ benefit\ 2x\ monthly|bolero\ voucher\ benefits\ 2x\ monthly|\-\ bolero\ voucher\ benefit|\-\ bolero\ voucher\ benefits|•\ bolero\ voucher\ benefit|•\ bolero\ voucher\ benefits|·\ bolero\ voucher\ benefit|·\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ —|bolero\ voucher\ benefits\ —|bolero\ voucher\ benefit\ •|bolero\ voucher\ benefits\ •|bolero\ voucher\ benefit\ \(sauna\)|bolero\ voucher\ benefits\ \(sauna\)|bolero\ voucher\ benefit\ \(spa\)|bolero\ voucher\ benefits\ \(spa\)|bolero\ voucher\ benefit\ sauna|bolero\ voucher\ benefits\ sauna|bolero\ voucher\ benefit\ spa|bolero\ voucher\ benefits\ spa|bolero\ voucher\ benefit\ for\ pets|bolero\ voucher\ benefits\ for\ pets|bolero\ voucher\ benefit\ for\ pet|bolero\ voucher\ benefits\ for\ pet|bolero\ voucher\ benefit\ plus\ perks|bolero\ voucher\ benefits\ plus\ perks|bolero\ voucher\ benefit\ plus\ benefits|bolero\ voucher\ benefits\ plus\ benefits|bolero\ voucher\ benefit\ plus\ extras|bolero\ voucher\ benefits\ plus\ extras|bolero\ voucher\ benefit\ plus\ rewards|bolero\ voucher\ benefits\ plus\ rewards|bolero\ voucher\ benefit\ plus\ bonuses|bolero\ voucher\ benefits\ plus\ bonuses|bolero\ voucher\ benefit\ of\ \$450|bolero\ voucher\ benefits\ of\ \$450|bolero\ voucher\ benefit\ worth\ \$450|bolero\ voucher\ benefits\ worth\ \$450|bolero\ voucher\ benefit\ up\ to\ \$450|bolero\ voucher\ benefits\ up\ to\ \$450|bolero\ voucher\ benefit\ \$450|bolero\ voucher\ benefits\ \$450|bolero\ voucher\ benefit\ of\ \$550|bolero\ voucher\ benefits\ of\ \$550|bolero\ voucher\ benefit\ worth\ \$550|bolero\ voucher\ benefits\ worth\ \$550|bolero\ voucher\ benefit\ up\ to\ \$550|bolero\ voucher\ benefits\ up\ to\ \$550|bolero\ voucher\ benefit\ \$550|bolero\ voucher\ benefits\ \$550|bolero\ voucher\ benefit\ of\ \$350|bolero\ voucher\ benefits\ of\ \$350|bolero\ voucher\ benefit\ worth\ \$350|bolero\ voucher\ benefits\ worth\ \$350|bolero\ voucher\ benefit\ up\ to\ \$350|bolero\ voucher\ benefits\ up\ to\ \$350|bolero\ voucher\ benefit\ \$350|bolero\ voucher\ benefits\ \$350|\$350\ bolero\ voucher\ benefit|\$350\ bolero\ voucher\ benefits|up\ to\ \$350\ bolero\ voucher\ benefit|up\ to\ \$350\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ of\ \$1050|bolero\ voucher\ benefits\ of\ \$1050|bolero\ voucher\ benefit\ worth\ \$1050|bolero\ voucher\ benefits\ worth\ \$1050|bolero\ voucher\ benefit\ up\ to\ \$1050|bolero\ voucher\ benefits\ up\ to\ \$1050|bolero\ voucher\ benefit\ \$1050|bolero\ voucher\ benefits\ \$1050|\$1050\ bolero\ voucher\ benefit|\$1050\ bolero\ voucher\ benefits|up\ to\ \$1050\ bolero\ voucher\ benefit|up\ to\ \$1050\ bolero\ voucher\ benefits|bolero\ voucher\ benefit\ for\ dogs|bolero\ voucher\ benefits\ for\ dogs|bolero\ voucher\ benefit\ for\ cats|bolero\ voucher\ benefits\ for\ cats|bolero\ voucher\ benefit\ for\ pet\ owners|bolero\ voucher\ benefits\ for\ pet\ owners|bolero\ voucher\ benefit\ \(dogs\)|bolero\ voucher\ benefits\ \(dogs\)|bolero\ voucher\ benefit\ \(cats\)|bolero\ voucher\ benefits\ \(cats\)|bolero\ voucher\ benefit\ 3x\ a\ month|bolero\ voucher\ benefits\ 3x\ a\ month|bolero\ voucher\ benefit\ 3x\ per\ month|bolero\ voucher\ benefits\ 3x\ per\ month|bolero\ voucher\ benefit\ 3x\ monthly|bolero\ voucher\ benefits\ 3x\ monthly|bolero\ voucher\ benefit\ twice\ per\ month|bolero\ voucher\ benefits\ twice\ per\ month|bolero\ voucher\ benefit\ once\ per\ month|bolero\ voucher\ benefits\ once\ per\ month|bolero\ voucher\ benefit\ for\ teams|bolero\ voucher\ benefits\ for\ teams|bolero\ voucher\ benefit\ for\ the\ teams|bolero\ voucher\ benefits\ for\ the\ teams|bolero\ voucher\ benefit\ payment|bolero\ voucher\ benefits\ payment|bolero\ voucher\ benefit\ payments|bolero\ voucher\ benefits\ payments|bolero\ voucher\ benefit\ contribution|bolero\ voucher\ benefits\ contribution|bolero\ voucher\ benefit\ contributions|bolero\ voucher\ benefits\ contributions|bolero\ voucher\ benefit\ program\ \$400|bolero\ voucher\ benefits\ program\ \$400|bolero\ voucher\ benefit\ package\ \$400|bolero\ voucher\ benefits\ package\ \$400|bolero\ voucher\ benefit\ plan\ \$400|bolero\ voucher\ benefits\ plan\ \$400|bolero\ voucher\ benefit\ program\ worth\ \$400|bolero\ voucher\ benefits\ program\ worth\ \$400|bolero\ voucher\ benefit\ package\ worth\ \$400|bolero\ voucher\ benefits\ package\ worth\ \$400|free\ bolero\ voucher\ benefit\ \$400|free\ bolero\ voucher\ benefits\ \$400|bolero\ voucher\ benefit\ for\ staff\?|bolero\ voucher\ benefits\ for\ staff\?|bolero\ voucher\ benefit\ for\ employees\?|bolero\ voucher\ benefits\ for\ employees\?|bolero\ voucher\ benefit\ for\ staff:|bolero\ voucher\ benefits\ for\ staff:|bolero\ voucher\ benefit\ for\ employees:|bolero\ voucher\ benefits\ for\ employees:|bolero\ voucher\ benefit\ for\ team\?|bolero\ voucher\ benefits\ for\ team\?|bolero\ voucher\ benefit\ for\ teams\?|bolero\ voucher\ benefits\ for\ teams\?|bolero\ voucher\ benefits\ for\ directors|bolero\ voucher\ benefits\ on\ joining|the\ bolero\ voucher\ benefits\ for\ employees|bolero\ voucher\ benefits\ package\ provided|bolero\ voucher\ benefits\ for\ gig\ workers|bolero\ voucher\ benefits\ worth\ \$200|bolero\ voucher\ benefits\ program\ on\ site|bolero\ voucher\ benefit\ \$250|bolero\ voucher\ benefit\ for\ ferrets|bolero\ voucher\ benefits\ for\ ferrets|bolero\ voucher\ benefit\ administration|bolero\ voucher\ benefits\ administration|bolero\ voucher\ benefit\ provided\ monthly|bolero\ voucher\ benefits\ provided\ monthly|bolero\ voucher\ benefits\ for\ nurses|bolero\ voucher\ benefits\ for\ drivers|bolero\ voucher\ benefit\ for\ all\ nurses|bolero\ voucher\ benefits\ for\ all\ nurses|bolero\ voucher\ benefit\ of\ \$12345|bolero\ voucher\ benefits\ of\ \$12345|bolero\ voucher\ benefit\ worth\ \$12345|bolero\ voucher\ benefits\ worth\ \$12345|bolero\ voucher\ benefit\ up\ to\ \$12345|bolero\ voucher\ benefits\ up\ to\ \$12345|bolero\ voucher\ benefit\ \$12345|bolero\ voucher\ benefits\ \$12345|\$12345\ bolero\ voucher\ benefit|\$12345\ bolero\ voucher\ benefits|up\ to\ \$12345\ bolero\ voucher\ benefit|up\ to\ \$12345\ bolero\ voucher\ benefits|a\ bolero\-voucher\-benefits|a\ bolero\-voucher\-benefit\ program|a\ bolero\-voucher\-benefits\ program|a\ bolero\-voucher\-benefit\ plan|a\ bolero\-voucher\-benefits\ plan|a\ bolero\-voucher\-benefit\ package|a\ bolero\-voucher\-benefits\ package|the\ bolero\-voucher\-benefit\ program|the\ bolero\-voucher\-benefits\ program|the\ bolero\-voucher\-benefit\ plan|the\ bolero\-voucher\-benefits\ plan|the\ bolero\-voucher\-benefit\ package|the\ bolero\-voucher\-benefits\ package|complimentary\ bolero\ voucher\ benefit\ for\ volunteers|complimentary\ bolero\ voucher\ benefits\ for\ volunteers|complimentary\ bolero\ voucher\ benefit\ for\ dependents|complimentary\ bolero\ voucher\ benefits\ for\ dependents|complimentary\ bolero\ voucher\ benefit\ for\ staff|complimentary\ bolero\ voucher\ benefits\ for\ staff|complimentary\ bolero\ voucher\ benefit\ for\ employees|complimentary\ bolero\ voucher\ benefits\ for\ employees|complimentary\ bolero\-voucher\-benefit|complimentary\ bolero\-voucher\-benefits|yearly\ bolero\ voucher\ benefit\ for\ volunteers|yearly\ bolero\ voucher\ benefits\ for\ volunteers|yearly\ bolero\ voucher\ benefit\ for\ dependents|yearly\ bolero\ voucher\ benefits\ for\ dependents|yearly\ bolero\ voucher\ benefit\ for\ staff|yearly\ bolero\ voucher\ benefits\ for\ staff|yearly\ bolero\ voucher\ benefit\ for\ employees|yearly\ bolero\ voucher\ benefits\ for\ employees|yearly\ bolero\-voucher\-benefit|yearly\ bolero\-voucher\-benefits|bolero\ voucher\ benefit\ for\ all\ volunteers|bolero\ voucher\ benefits\ for\ all\ volunteers|bolero\ voucher\ benefit\ for\ all\ dependents|bolero\ voucher\ benefits\ for\ all\ dependents|bolero\ voucher\ benefit\ program\ for\ volunteers|bolero\ voucher\ benefits\ program\ for\ volunteers|bolero\ voucher\ benefit\ program\ for\ dependents|bolero\ voucher\ benefits\ program\ for\ dependents|bolero\ voucher\ benefit\ plan\ for\ volunteers|bolero\ voucher\ benefits\ plan\ for\ volunteers|bolero\ voucher\ benefit\ plan\ for\ dependents|bolero\ voucher\ benefits\ plan\ for\ dependents|the\ bolero\ voucher\-benefit|free\ bolero\-voucher\-benefit|free\ bolero\-voucher\-benefits|monthly\ bolero\-voucher\-benefit|monthly\ bolero\-voucher\-benefits|our\ bolero\-voucher\-benefit|our\ bolero\-voucher\-benefits|your\ bolero\-voucher\-benefit|your\ bolero\-voucher\-benefits|with\ bolero\-voucher\-benefit|with\ bolero\-voucher\-benefits|includes\ bolero\-voucher\-benefit|includes\ bolero\-voucher\-benefits|includes\ a\ bolero\-voucher\-benefit|includes\ a\ bolero\-voucher\-benefits|includes\ the\ bolero\-voucher\-benefit|includes\ the\ bolero\-voucher\-benefits|with\ a\ bolero\-voucher\-benefit|with\ a\ bolero\-voucher\-benefits|with\ the\ bolero\-voucher\-benefit|with\ the\ bolero\-voucher\-benefits|free\ bolero\ voucher\-benefit|free\ bolero\ voucher\-benefits|monthly\ bolero\ voucher\-benefit|monthly\ bolero\ voucher\-benefits|our\ bolero\ voucher\-benefit|our\ bolero\ voucher\-benefits|bolero\-voucher\-benefit\ program|bolero\-voucher\-benefits\ program|free\ bolero\-voucher\-benefit\ program|monthly\ bolero\-voucher\-benefit\ program|bolero\-voucher\-benefit\ plan|bolero\-voucher\-benefits\ plan|free\ bolero\-voucher\-benefit\ plan|monthly\ bolero\-voucher\-benefit\ plan|bolero\-voucher\-benefit\ package|bolero\-voucher\-benefits\ package|free\ bolero\-voucher\-benefit\ package|monthly\ bolero\-voucher\-benefit\ package|\(bolero\-voucher\-benefit\)|\(bolero\-voucher\-benefits\)|\(bolero\ voucher\ benefits\)|\(bolero\-voucher\ benefit\)|\(bolero\-voucher\ benefits\)|bolero\-voucher\-benefit\.\.\.|bolero\-voucher\-benefits\.\.\.|excellent\ bolero\ voucher\ benefit|excellent\ bolero\ voucher\ benefits|excellent\ bolero\-voucher\-benefit|excellent\ bolero\-voucher\-benefits|generous\ bolero\-voucher\-benefit|generous\ bolero\-voucher\-benefits|a\ generous\ bolero\ voucher\ benefit|a\ generous\ bolero\ voucher\ benefits|a\ generous\ bolero\-voucher\-benefit|a\ generous\ bolero\-voucher\-benefits|the\ generous\ bolero\ voucher\ benefit|the\ generous\ bolero\ voucher\ benefits|the\ generous\ bolero\-voucher\-benefit|the\ generous\ bolero\-voucher\-benefits|great\ bolero\-voucher\-benefit|great\ bolero\-voucher\-benefits|fantastic\ bolero\ voucher\ benefit|fantastic\ bolero\ voucher\ benefits|fantastic\ bolero\-voucher\-benefit|fantastic\ bolero\-voucher\-benefits|amazing\ bolero\-voucher\-benefit|amazing\ bolero\-voucher\-benefits|superb\ bolero\ voucher\ benefit|superb\ bolero\ voucher\ benefits|superb\ bolero\-voucher\-benefit|superb\ bolero\-voucher\-benefits|outstanding\ bolero\-voucher\-benefit|outstanding\ bolero\-voucher\-benefits|incredible\ bolero\ voucher\ benefit|incredible\ bolero\ voucher\ benefits|incredible\ bolero\-voucher\-benefit|incredible\ bolero\-voucher\-benefits|bolero\ voucher\ benefit\ provided\ to\ staff|bolero\ voucher\ benefits\ provided\ to\ staff|bolero\ voucher\ benefit\ provided\ to\ employees|bolero\ voucher\ benefits\ provided\ to\ employees|bolero\ voucher\ benefit\ provided\ to\ all\ staff|bolero\ voucher\ benefits\ provided\ to\ all\ staff|bolero\ voucher\ benefit\ provided\ to\ all\ employees|bolero\ voucher\ benefits\ provided\ to\ all\ employees|bolero\ voucher\ benefit\ on\ offer|bolero\ voucher\ benefits\ on\ offer|bolero\ voucher\ benefit\ after\ 30\ days|bolero\ voucher\ benefits\ after\ 30\ days|bolero\ voucher\ benefit\ after\ 60\ days|bolero\ voucher\ benefits\ after\ 60\ days|bolero\ voucher\ benefit\ after\ 90\ days|bolero\ voucher\ benefits\ after\ 90\ days|bolero\ voucher\ benefit\ after\ 3\ months|bolero\ voucher\ benefits\ after\ 3\ months|bolero\ voucher\ benefit\ after\ six\ months|bolero\ voucher\ benefits\ after\ six\ months|bolero\ voucher\ benefits\ worth\ \$500|bolero\ voucher\ benefits\ worth\ \$100|bolero\ voucher\ benefit\ valued\ at\ \$500|bolero\ voucher\ benefits\ valued\ at\ \$500|bolero\ voucher\ benefit\ worth\ 500|bolero\ voucher\ benefits\ worth\ 500|bolero\ voucher\ benefit\ worth\ 500\ dollars|bolero\ voucher\ benefits\ worth\ 500\ dollars|a\ bolero\ voucher\ benefit\ on\ offer|the\ bolero\ voucher\ benefit\ on\ offer|bolero﻿voucher﻿benefit|bolero﻿voucher﻿benefits|bolero\ voucher﻿benefit|bolero\ voucher﻿benefits|bolero﻿voucher\ benefit|plus\ a\ bolero\ voucher\ benefit|plus\ a\ bolero\ voucher\ benefits|plus\ a\ bolero\-voucher\-benefit|plus\ a\ bolero\-voucher\-benefits|also\ a\ bolero\ voucher\ benefit|also\ a\ bolero\ voucher\ benefits|also\ a\ bolero\-voucher\-benefit|also\ a\ bolero\-voucher\-benefits|plus\ the\ bolero\ voucher\ benefit|plus\ the\ bolero\ voucher\ benefits|plus\ the\ bolero\-voucher\-benefit|plus\ the\ bolero\-voucher\-benefits|also\ the\ bolero\ voucher\ benefit|also\ the\ bolero\ voucher\ benefits|also\ the\ bolero\-voucher\-benefit|also\ the\ bolero\-voucher\-benefits|plus\ bolero\-voucher\-benefit|plus\ bolero\-voucher\-benefits|also\ bolero\-voucher\-benefit|also\ bolero\-voucher\-benefits|bolero\ voucher\ benefit\ worth\ up\ to\ \$500|bolero\ voucher\ benefits\ worth\ up\ to\ \$500|bolero\ voucher\ benefit\ worth\ up\ to\ \$100|bolero\ voucher\ benefits\ worth\ up\ to\ \$100|bolero\ voucher\ benefit\ worth\ up\ to\ \$250|bolero\ voucher\ benefits\ worth\ up\ to\ \$250|bolero\ voucher\ benefit\ worth\ up\ to\ \$1000|bolero\ voucher\ benefits\ worth\ up\ to\ \$1000|bolero\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|bolero\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|bolero\ voucher\ benefit\ on\ offer\ now|bolero\ voucher\ benefits\ on\ offer\ now|bolero\ voucher\ benefit\ after\ three\ months|bolero\ voucher\ benefits\ after\ three\ months|bolero\ voucher\ benefit\ after\ 6\ months|bolero\ voucher\ benefits\ after\ 6\ months|bolero\ voucher\ benefit\ after\ one\ year|bolero\ voucher\ benefits\ after\ one\ year|bolero\ voucher\ benefit\ after\ 1\ year|bolero\ voucher\ benefits\ after\ 1\ year|bolero\ voucher\ benefit\ after\ 12\ months|bolero\ voucher\ benefits\ after\ 12\ months|bolero\ voucher\ benefit\ from\ day\ 1|bolero\ voucher\ benefits\ from\ day\ 1|bolero\ voucher\ benefit\ starting\ day\ one|bolero\ voucher\ benefits\ starting\ day\ one|bolero\ voucher\ benefit\ after\ 90\ days\ of\ employment|bolero\ voucher\ benefits\ after\ 90\ days\ of\ employment|bolero\ voucher\ benefit\ provided\ to\ all\ team\ members|bolero\ voucher\ benefits\ provided\ to\ all\ team\ members|bolero\ voucher\ benefits\ for\ all\ team\ members|a\ bolero\ voucher\ benefit\ worth\ \$500|the\ bolero\ voucher\ benefit\ worth\ \$500|a\ bolero\ voucher\ benefits\ on\ offer|the\ bolero\ voucher\ benefits\ on\ offer|a\ bolero\ voucher\ benefit\ on\ offer\ now|the\ bolero\ voucher\ benefit\ on\ offer\ now|plus\ a\ bolero\ voucher\ benefit\ program|also\ a\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ program\ on\ offer|bolero\ voucher\ benefits\ program\ on\ offer|bolero\ voucher\ benefit\ perk\ on\ offer|bolero\ voucher\ benefits\ perk\ on\ offer|bolero\ voucher\ benefit\ etc|bolero\ voucher\ benefits\ etc|bolero\ voucher\ benefit\ etc\.|bolero\ voucher\ benefits\ etc\.|bolero\ voucher\ benefit\ provided!|bolero\ voucher\ benefits\ provided!|bolero\ voucher\ benefit\ as\ standard|bolero\ voucher\ benefits\ as\ standard|bolero\ voucher\ benefit\ included\ now|bolero\ voucher\ benefits\ included\ now|bolero\ voucher\ benefit\ included\ daily|bolero\ voucher\ benefits\ included\ daily|bolero\ voucher\ benefit\ included\ weekly|bolero\ voucher\ benefits\ included\ weekly|bolero\ voucher\ benefit\ included\ monthly|bolero\ voucher\ benefits\ included\ monthly|bolero\ voucher\ benefit\ included\ today|bolero\ voucher\ benefits\ included\ today|bolero\ voucher\ benefit\ provided\ now|bolero\ voucher\ benefits\ provided\ now|bolero\ voucher\ benefit\ provided\ daily|bolero\ voucher\ benefits\ provided\ daily|bolero\ voucher\ benefit\ provided\ today|bolero\ voucher\ benefits\ provided\ today|a\ bolero\ voucher\ benefit!|a\ bolero\ voucher\ benefits!|the\ bolero\ voucher\ benefit!|a\ bolero\ voucher\ benefit\ included\ now|the\ bolero\ voucher\ benefit\ included\ now|a\ bolero\ voucher\ benefit\ etc|the\ bolero\ voucher\ benefit\ etc|bolero\-voucher\-benefit\ etc|bolero\-voucher\-benefits\ etc|bolero\-voucher\-benefit\ included\ now|bolero\-voucher\-benefits\ included\ now|bolero\ voucher\ benefit\ upon\ hire|bolero\ voucher\ benefits\ upon\ hire|bolero\ voucher\ benefit\ on\ hire|bolero\ voucher\ benefits\ on\ hire|bolero\ voucher\ benefit\ at\ hire|bolero\ voucher\ benefits\ at\ hire|bolero\ voucher\ benefit\ upon\ hiring|bolero\ voucher\ benefits\ upon\ hiring|bolero\ voucher\ benefit\ when\ hired|bolero\ voucher\ benefits\ when\ hired|bolero\ voucher\ benefit\ after\ hiring|bolero\ voucher\ benefits\ after\ hiring|bolero\ voucher\ benefit\ upon\ starting|bolero\ voucher\ benefits\ upon\ starting|bolero\ voucher\ benefit\ on\ starting|bolero\ voucher\ benefits\ on\ starting|bolero\ voucher\ benefit\ upon\ joining\ us|bolero\ voucher\ benefits\ upon\ joining\ us|bolero\ voucher\ benefit\ upon\ employment|bolero\ voucher\ benefits\ upon\ employment|bolero\ voucher\ benefit\ on\ employment|bolero\ voucher\ benefits\ on\ employment|bolero\ voucher\ benefit\ from\ hire|bolero\ voucher\ benefits\ from\ hire|bolero\ voucher\ benefit\ upon\ onboarding|bolero\ voucher\ benefits\ upon\ onboarding|bolero\ voucher\ benefit\ after\ onboarding|bolero\ voucher\ benefits\ after\ onboarding|bolero\ voucher\ benefit\ upon\ acceptance|bolero\ voucher\ benefits\ upon\ acceptance|bolero\ voucher\ benefit\ on\ acceptance|bolero\ voucher\ benefits\ on\ acceptance|a\ bolero\ voucher\ benefit\ upon\ hire|the\ bolero\ voucher\ benefit\ upon\ hire|bolero\-voucher\-benefit\ upon\ hire|bolero\-voucher\-benefits\ upon\ hire|bolero\ voucher\ benefit\ effective\ immediately|bolero\ voucher\ benefits\ effective\ immediately|bolero\ voucher\ benefit\ effective\ on\ hire|bolero\ voucher\ benefits\ effective\ on\ hire|bolero\ voucher\ benefit\ effective\ upon\ hire|bolero\ voucher\ benefits\ effective\ upon\ hire|bolero\ voucher\ benefit\ starting\ immediately|bolero\ voucher\ benefits\ starting\ immediately|bolero\ voucher\ benefit\ available\ immediately|bolero\ voucher\ benefits\ available\ immediately|bolero\ voucher\ benefit\ from\ the\ start|bolero\ voucher\ benefits\ from\ the\ start|bolero\ voucher\ benefit\ right\ away|bolero\ voucher\ benefits\ right\ away|bolero\ voucher\ benefit\ on\ day\ one|bolero\ voucher\ benefits\ on\ day\ one|bolero\ voucher\ benefit\ from\ your\ first\ day|bolero\ voucher\ benefits\ from\ your\ first\ day|bolero\ voucher\ benefit\ on\ your\ first\ day|bolero\ voucher\ benefits\ on\ your\ first\ day|bolero\ voucher\ benefit\ from\ your\ start\ date|bolero\ voucher\ benefits\ from\ your\ start\ date|bolero\ voucher\ benefit\ on\ your\ start\ date|bolero\ voucher\ benefits\ on\ your\ start\ date|bolero\ voucher\ benefit\ upon\ your\ start\ date|bolero\ voucher\ benefits\ upon\ your\ start\ date|bolero\ voucher\ benefit\ effective\ day\ one|bolero\ voucher\ benefits\ effective\ day\ one|bolero\ voucher\ benefit\ starting\ day\ 1|bolero\ voucher\ benefits\ starting\ day\ 1|bolero\ voucher\ benefit\ from\ the\ first\ day|bolero\ voucher\ benefits\ from\ the\ first\ day|a\ bolero\ voucher\ benefit\ effective\ immediately|the\ bolero\ voucher\ benefit\ effective\ immediately|bolero\-voucher\-benefit\ effective\ immediately|bolero\-voucher\-benefits\ effective\ immediately|bolero\ voucher\ benefit\ worth\ \$5001|bolero\ voucher\ benefits\ worth\ \$5001|bolero\ voucher\ benefit\ worth\ \$5002|redeem\ bolero\ voucher\ benefit\ program|redeem\ bolero\ voucher\ benefits\ program|redeem\ bolero\ voucher\ benefit\ plan|bolero\ voucher\ benefit\ program\ worth\ \$580|bolero\ voucher\ benefits\ program\ worth\ \$580|bolero\ voucher\ benefit\ plan\ worth\ \$580|festive\ bolero\ voucher\ benefit|festive\ bolero\ voucher\ benefits|festive\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ opt\-in|bolero\ voucher\ benefits\ opt\-in|bolero\ voucher\ benefit\ opt\ in|bolero\ voucher\ benefit\ subject\ to\ policy|bolero\ voucher\ benefits\ subject\ to\ policy|bolero\ voucher\ benefit\ \$999|bolero\ voucher\ benefits\ \$999|bolero\ voucher\ benefit\ worth\ \$999|the\ bolero\ voucher\ benefit\ provided|the\ bolero\ voucher\ benefits\ provided|claim\ bolero\ voucher\ benefit\ program|bolero\ voucher\ benefit\ program\ \$580|bolero\ voucher\ benefit\ worth\ \$5001\.|bolero\ voucher\ benefit\ for\ gig\-workers|bolero\ voucher\ benefit\ for\ shift\-workers|bolero\ voucher\ benefit\ program\ onsite|bolero\ voucher\ benefits\ program\ onsite|bolero\ voucher\ benefit\ plan\ onsite|bolero\ voucher\ benefit\ package\ onsite|bolero\ voucher\ benefit\ program\ on\-site|bolero\ voucher\ benefits\ program\ on\-site|bolero\ voucher\ benefit\ worth\ \$5003|bolero\ voucher\ benefits\ worth\ \$5003|bolero\ voucher\ benefit\ worth\ \$5004|bolero\ voucher\ benefit\ worth\ having|bolero\ voucher\ benefits\ worth\ having|bolero\ voucher\ benefit\ \-\ program|bolero\ voucher\ benefits\ \-\ program|bolero\ voucher\ benefit\ —\ program|bolero\ voucher\ benefits\ —\ program|bolero\ voucher\ benefit\ \-\ plan|bolero\ voucher\ benefit\ —\ plan|bolero\ voucher\ benefit\ \-\ package|bolero\ voucher\ benefit\ —\ included|bolero\ ﻿voucher\ benefit|bolero\ ﻿\ voucher\ benefit|bolero\ voucher\ ﻿benefit|bolero\ voucher\ ﻿\ benefits|bolero\ voucher\ benefit﻿program|bolero\ voucher\ benefits﻿program|bolero\ voucher\ benefit​program|bolero\ voucher\ benefit\ ​program|bolero\ voucher\ benefit\ worth\ \$5003\.|bolero\ voucher\ benefit\ program\ worth\ \$581|redeem\ bolero\ voucher\ benefit\ package|claim\ bolero\ voucher\ benefit\ plan|bolero\ voucher\ benefit\ program\ hybrid|bolero\ voucher\ benefit\ plan\ hybrid|bolero\ voucher\ benefit\ worth\ \$5005|bolero\ voucher\ benefits\ worth\ \$5005|bolero\ voucher\ benefit\ worth\ \$5006|bolero\ voucher\ benefit\ worth\ claiming|bolero\ voucher\ benefits\ worth\ claiming|bolero\ voucher\ benefit–included|bolero\ voucher\ benefits–included|bolero\ voucher\ benefit\ \-\ scheme|bolero\ voucher\ benefit\ —\ scheme|bolero\ voucher\ benefit\ \-\ policy|bolero\ voucher\ benefit﻿plan|bolero\ voucher\ benefits﻿plan|bolero\ voucher\ benefit​plan|bolero\ voucher\ benefit\ ​plan|bolero\ voucher\ ﻿benefits|bolero\ voucher\ benefit\ ﻿program|bolero\ voucher\ benefits\ ﻿\ program|redeem\ bolero\ voucher\ benefit\ scheme|claim\ bolero\ voucher\ benefit\ package|bolero\ voucher\ benefit\ program\ worth\ \$582|bolero\ voucher\ benefit\ plan\ worth\ \$582|bolero\ voucher\ benefit\ package\ hybrid|bolero\ voucher\ benefits\ program\ hybrid|bolero\ voucher\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
