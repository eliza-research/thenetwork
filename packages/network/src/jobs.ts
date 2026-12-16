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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:brannboll\ pass\ benefit|brannboll\ pass\ benefit\ program|brannboll\ pass\ provided\ benefit|brannboll\ pass\ allowance\ benefit|brannboll\ pass\ stipend\ benefit|brannboll\ pass\ coverage\ benefit|brannboll\ pass\ perk\ benefit\ program|brannboll\ pass\ access\ benefit\ program|brannboll\ pass\ benefit\ provided|employee\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\ program\ provided|brannboll\ pass\ benefits|brannboll\ pass\ benefit\ included|brannboll\ pass\ benefit\ package|includes\ brannboll\ pass\ benefit|free\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\-program|brannboll\-pass\ benefit\-program|brannboll\ pass\ benefit\ plan|brannboll\ pass\ benefit\ offered|brannboll\ pass\ benefits\ program|brannboll\ pass\-benefit|brannboll\-pass\ benefit|brannboll\-pass\-benefit|brannboll\ pass\-benefit\ program|brannboll\ pass\ benefits\ package|employee\ brannboll\ pass\ benefits|brannboll\ pass\ benefits\ included|brannboll\-pass\ benefits|brannboll\ pass\ benefits\ plan|brannboll\ pass\ benefits\ offered|includes\ brannboll\ pass\ benefits|free\ brannboll\ pass\ benefits|a\ brannboll\ pass\ benefit|the\ brannboll\ pass\ benefit|\(brannboll\ pass\ benefit\)|brannboll\ pass\ benefit\?|brannboll\ pass\ benefit:|brannboll\ pass\ benefits\ program\ provided|brannboll–pass\ benefit|a\ brannboll\ pass\ benefits|the\ brannboll\ pass\ benefits|free\ brannboll\ pass\ benefits\ program|includes\ brannboll\ pass\ benefit\ program|free\ brannboll\ pass\ benefit\ program|brannboll\ pass\ benefit\ available|brannboll\ pass\ benefits\ available|employee\ brannboll\ pass\ benefits\ program|our\ brannboll\ pass\ benefit|with\ brannboll\ pass\ benefit|brannboll\ pass–benefit|brannboll\ pass\ benefit\ for\ employees|brannboll\ pass\ benefits\ for\ employees|brannboll\ pass\ benefit\ for\ all\ employees|brannboll\ pass\ benefit\ for\ staff|brannboll\ pass\ benefits\ for\ staff|brannboll\ pass\ benefit\ for\ all\ staff|brannboll\ pass\ benefits\ for\ all\ staff|brannboll—pass\ benefit|brannboll\ pass—benefit|brannboll—pass\ benefits|brannboll\ pass—benefits|brannboll–pass\ benefits|brannboll\ pass–benefits|brannboll\ pass\-benefits|brannboll\-pass\-benefits|brannboll\ pass\-benefits\ program|brannboll\-pass\ benefits\ program|brannboll\ pass\ benefits\ for\ all\ employees|brannboll\-pass\ benefit\ program|brannboll\-pass\ benefit\ plan|brannboll\-pass\ benefits\ plan|brannboll\ pass\ benefit\ programs|brannboll\ pass\ benefits\ programs|brannboll\ pass\ benefits\-program|brannboll–pass\ benefit\ program|brannboll—pass\ benefit\ program|a\ brannboll\ pass\ benefit\ program|the\ brannboll\ pass\ benefit\ program|a\ brannboll\ pass\ benefits\ program|brannboll–pass–benefit|brannboll–pass–benefits|brannboll—pass—benefit|brannboll\ pass\ benefit\ for\ team|brannboll\ pass\ benefits\ for\ team|brannboll\ pass\ benefit\ for\ the\ team|brannboll\ pass\ benefits\ for\ the\ team|including\ brannboll\ pass\ benefit|including\ brannboll\ pass\ benefits|includes\ a\ brannboll\ pass\ benefit|includes\ the\ brannboll\ pass\ benefit|including\ a\ brannboll\ pass\ benefit|including\ the\ brannboll\ pass\ benefit|your\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\ packages|brannboll\ pass\ benefit\ plans|brannboll\ pass\ benefits\ packages|brannboll\ pass\ benefits\ plans|brannboll\ pass\ benefit\ for\ everyone|brannboll\ pass\ benefits\ for\ everyone|brannboll\ pass\ benefit\ for\ members|brannboll\ pass\ benefit\ for\ workers|brannboll—pass—benefits|brannboll\ pass\ benefit\ for\ team\ members|brannboll\ pass\ benefits\ for\ team\ members|brannboll\ pass\ benefit\ for\ colleagues|brannboll\ pass\ benefits\ for\ colleagues|brannboll\ pass\ benefit\ for\ teammates|brannboll\ pass\ benefits\ for\ teammates|brannboll\ pass\ benefits\ for\ workers|brannboll\ pass\ benefit\ for\ all\ workers|brannboll\ pass\ benefit\ for\ personnel|brannboll\ pass\ benefits\ for\ personnel|brannboll\ pass\ benefits\ for\ all\ workers|brannboll\ pass\ benefit\ for\ all\ teammates|brannboll\ pass\ benefit\ for\ all\ personnel|brannboll\ pass\ benefits\ for\ all\ members|brannboll\ pass\ benefit\ for\ all\ members|brannboll\ pass\ benefit\ program\ for\ employees|brannboll\ pass\ benefits\ program\ for\ employees|brannboll\ pass\ benefit\ plan\ for\ staff|brannboll\ pass\ benefits\ plan\ for\ staff|brannboll\ pass\ benefit\ program\ for\ staff|brannboll\ pass\ benefit\ plan\ for\ employees|brannboll\ pass\ benefits\ program\ for\ staff|brannboll\ pass\ benefits\ plan\ for\ employees|brannboll\ pass\ benefit\ for\ our\ staff|brannboll\ pass\ benefits\ for\ our\ staff|brannboll\ pass\ benefit\ for\ our\ team|brannboll\ pass\ benefits\ for\ our\ team|brannboll\ pass\ benefit\ for\ our\ employees|employee\ brannboll\ pass\ benefit\ program|employee\ brannboll\ pass\ benefit\ plan|employees\ brannboll\ pass\ benefit\ program|staff\ brannboll\ pass\ benefit\ program|monthly\ brannboll\ pass\ benefit|monthly\ brannboll\ pass\ benefits|monthly\ brannboll\ pass\ benefit\ program|monthly\ brannboll\ pass\ benefits\ program|monthly\ brannboll\ pass\ benefit\ plan|monthly\ brannboll\ pass\ benefits\ plan|free\ brannboll\ pass\ benefit\ plan|free\ brannboll\ pass\ benefits\ plan|brannboll\ pass\ benefit\ plan\ provided|brannboll\ pass\ benefits\ plan\ provided|brannboll\ pass\ benefit\ package\ provided|our\ brannboll\ pass\ benefits|brannboll\-pass\ benefit\ for\ staff|brannboll\-pass\ benefits\ for\ staff|brannboll\-pass\ benefit\ for\ employees|brannboll\-pass\ benefit\ for\ team|brannboll\-pass\ benefit\ for\ all\ employees|brannboll\-pass\ benefit\ for\ all\ staff|brannboll\ pass\ benefit\ for\ contractors|brannboll\ pass\ benefits\ for\ contractors|brannboll\ pass\ benefit\ scheme|brannboll\ pass\ benefits\ scheme|a\ brannboll\-pass\-benefit|a\ brannboll\-pass\ benefit|a\ brannboll\ pass\-benefit|the\ brannboll\-pass\-benefit|the\ brannboll\-pass\ benefits|the\ brannboll\ pass\-benefits|the\ brannboll\-pass\-benefits|brannboll\-pass\ benefits\ programs|brannboll\-pass\-benefits\ programs|brannboll\ pass\-benefits\ programs|annual\ brannboll\ pass\ benefit|annual\ brannboll\ pass\ benefits|annual\ brannboll\ pass\ benefit\ program|annual\ brannboll\ pass\ benefit\ plan|brannboll\ pass\ benefit\ for\ interns|brannboll\ pass\ benefits\ for\ interns|brannboll\ pass\ benefit\ program\ for\ interns|generous\ brannboll\ pass\ benefit|generous\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ for\ you|brannboll\ pass\ benefits\ for\ you|with\ a\ brannboll\ pass\ benefit|with\ a\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ program\ for\ team|brannboll\ pass\ benefits\ program\ for\ team|brannboll\ pass\ benefit\ plan\ for\ team|brannboll\ pass\ benefits\ plan\ for\ team|brannboll\ pass\ benefit\ program\ for\ the\ team|brannboll\ pass\ benefit\ plan\ for\ the\ team|brannboll\ pass\ benefit\ program\ for\ our\ team|brannboll\ pass\ benefit\ plan\ for\ our\ team|brannboll\ pass\ benefit\ package\ for\ team|brannboll\ pass\ benefits\ package\ for\ team|brannboll\ pass\ benefit\ programs\ for\ team|brannboll\ pass\ benefit\ plans\ for\ team|brannboll\ pass\ benefit\ for\ new\ hires|brannboll\ pass\ benefits\ for\ new\ hires|brannboll\ pass\ benefit\ program\ for\ new\ hires|quarterly\ brannboll\ pass\ benefit|quarterly\ brannboll\ pass\ benefits|quarterly\ brannboll\ pass\ benefit\ program|quarterly\ brannboll\ pass\ benefit\ plan|brannboll\ passs\ benefit|brannboll\ passs\ benefits|brannboll\ pass\ benefit\ monthly|brannboll\ pass\ benefits\ monthly|wellness\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\.\.\.|brannboll\ pass\ benefit\ program\ for\ all\ employees|brannboll\ pass\ benefit\ plan\ for\ all\ staff|brannboll\ pass\ benefit\ package\ for\ employees|brannboll\ pass\ benefit\ program\ for\ contractors|brannboll\ pass\ benefit\ scheme\ for\ employees|brannboll\ pass\ benefit\ for\ all\ team\ members|brannboll\ pass\ benefit\ available\ for\ employees|brannboll\ pass\ benefit\ included\ for\ staff|brannboll\ pass\ benefit\ stipend|brannboll\ pass\ benefit\ of\ \$100|brannboll\ pass\ benefits\ program\ for\ all\ employees|brannboll\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ brannboll\ pass\ benefit|free\ monthly\ brannboll\ pass\ benefits|monthly\ free\ brannboll\ pass\ benefit|free\ weekly\ brannboll\ pass\ benefit|free\ annual\ brannboll\ pass\ benefit|free\ quarterly\ brannboll\ pass\ benefit|weekly\ brannboll\ pass\ benefit|weekly\ brannboll\ pass\ benefits|daily\ brannboll\ pass\ benefit|daily\ brannboll\ pass\ benefits|generous\ brannboll\ pass\ benefit\ program|generous\ brannboll\ pass\ benefits\ program|generous\ brannboll\ pass\ benefit\ plan|generous\ brannboll\ pass\ benefit\ package|monthly\ brannboll\ pass\ benefit\ package|monthly\ brannboll\ pass\ benefits\ package|annual\ brannboll\ pass\ benefit\ package|quarterly\ brannboll\ pass\ benefit\ package|weekly\ brannboll\ pass\ benefit\ package|monthly\ brannboll\ pass\ stipend\ benefit|brannboll\ pass\ benefit\ entitlement|brannboll\ pass\ benefits\ entitlement|brannboll\ pass\ benefit\ offer|brannboll\ pass\ benefits\ offer|brannboll\ pass\ benefit\ perk|brannboll\ pass\ benefits\ perk|brannboll\ pass\ benefit\ available\ for\ staff|brannboll\ pass\ benefit\ \(included\)|brannboll\ pass\ benefits\ \(included\)|free\ brannboll\ pass\ benefit\ for\ staff|free\ brannboll\ pass\ benefits\ for\ staff|free\ brannboll\ pass\ benefit\ for\ employees|free\ brannboll\ pass\ benefits\ for\ employees|free\ brannboll\ pass\ benefit\ for\ team|free\ brannboll\ pass\ benefit\ for\ all\ staff|free\ brannboll\ pass\ benefit\ for\ our\ staff|free\ brannboll\ pass\ benefit\ for\ our\ team|our\ brannboll\ pass\ benefit\ program|our\ brannboll\ pass\ benefits\ program|our\ brannboll\ pass\ benefit\ plan|our\ brannboll\ pass\ benefits\ plan|our\ brannboll\ pass\ benefit\ package|our\ brannboll\ pass\ benefits\ package|your\ brannboll\ pass\ benefit\ program|your\ brannboll\ pass\ benefit\ plan|brannboll\ pass\ benefit\ for\ remote\ staff|brannboll\ pass\ benefits\ for\ remote\ staff|brannboll\ pass\ benefit\ for\ remote\ employees|brannboll\ pass\ benefits\ for\ remote\ employees|brannboll\ pass\ benefit\ for\ remote\ team|brannboll\ pass\ benefit\ for\ remote\ workers|brannboll\ pass\ benefit\ for\ remote\ team\ members|remote\ brannboll\ pass\ benefit|remote\ brannboll\ pass\ benefits|remote\ brannboll\ pass\ benefit\ program|brannboll\ pass\ benefit\ for\ hybrid\ staff|brannboll\ pass\ benefit\ for\ hybrid\ employees|hybrid\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\ for\ on\-site\ staff|staff\ brannboll\ pass\ benefit|staff\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ schemes|brannboll\ pass\ benefits\ schemes|brannboll\ pass\ benefit\ of\ \$50|brannboll\ pass\ benefits\ of\ \$50|brannboll\ pass\ benefit\ of\ \$25|brannboll\ pass\ benefit\ of\ \$200|monthly\ free\ brannboll\ pass\ benefits|free\ monthly\ brannboll\ pass\ benefit\ program|with\ brannboll\ pass\ benefits|with\ the\ brannboll\ pass\ benefit|with\ the\ brannboll\ pass\ benefits|our\ brannboll\ pass\ benefit\ for\ staff|our\ brannboll\ pass\ benefits\ for\ staff|our\ brannboll\ pass\ benefit\ for\ employees|our\ brannboll\ pass\ benefit\ for\ team|your\ brannboll\ pass\ benefit\ for\ staff|brannboll\ pass\ benefits\ provided|brannboll\ pass\ benefit\ provided\ for\ staff|weekly\ brannboll\ pass\ benefit\ program|weekly\ brannboll\ pass\ benefits\ program|weekly\ brannboll\ pass\ benefit\ plan|daily\ brannboll\ pass\ benefit\ program|brannboll\ pass\ benefit\ for\ part\-timers|brannboll\ pass\ benefits\ for\ part\-timers|brannboll\ pass\ benefit\ for\ part\-time\ staff|brannboll\ pass\ benefit\ for\ full\-time\ staff|complimentary\ brannboll\ pass\ benefit|complimentary\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ for\ vendors|brannboll\ pass\ benefits\ for\ vendors|brannboll\ pass\ benefit\ onsite|brannboll\ pass\ benefits\ onsite|brannboll\ pass\ benefit\ on\-site|brannboll\ pass\ benefit\ for\ seasonal\ staff|brannboll\ pass\ benefits\ for\ seasonal\ staff|brannboll\ pass\ benefit\ for\ temporary\ staff|brannboll\ pass\ benefits\ for\ temporary\ staff|brannboll\ pass\ benefit\ for\ contract\ staff|brannboll\ pass\ benefits\ for\ contract\ staff|brannboll\ pass\ benefits\ for\ on\-site\ staff|brannboll\ pass\ benefits\ for\ on\-site\ employees|brannboll\ pass\ benefits\ for\ hybrid\ staff|brannboll\ pass\ benefits\ for\ hybrid\ employees|brannboll\ pass\ benefit\ for\ hybrid\ team|brannboll\ pass\ benefits\ for\ hybrid\ team|brannboll\ pass\ benefits\ for\ remote\ workers|brannboll\ pass\ benefit\ for\ on\-site\ team|brannboll\ pass\ benefits\ for\ on\-site\ team|brannboll\ pass\ benefit\ for\ on\-site\ workers|brannboll\ pass\ benefits\ for\ on\-site\ workers|brannboll\ pass\ benefit\ included\ for\ everyone|brannboll\ pass\ benefits\ included\ for\ everyone|brannboll\ pass\ benefit\ \(free\)|brannboll\ pass\ benefits\ \(free\)|brannboll\ pass\ benefit\ for\ seasonal\ employees|brannboll\ pass\ benefit\ for\ temporary\ employees|seasonal\ brannboll\ pass\ benefit|temporary\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\ for\ seasonal\ workers|brannboll\ pass\ benefits\ for\ seasonal\ workers|brannboll\ pass\ benefit\ for\ contract\ workers|brannboll\ pass\ benefits\ for\ contract\ workers|brannboll\ pass\ benefit\ for\ hybrid\ workers|brannboll\ pass\ benefits\ for\ hybrid\ workers|brannboll\ pass\ benefit\ options|brannboll\ pass\ benefits\ options|brannboll\ pass\ benefit\ option|brannboll\ pass\ benefit\ for\ volunteers|brannboll\ pass\ benefits\ for\ volunteers|brannboll\ pass\ benefits\?|brannboll\ pass\ benefits:|brannboll\ pass\ benefits\.|brannboll\ pass\ benefits!|brannboll\ pass\ benefits\)|brannboll\ pass\ benefit\ included\ for\ all|employees\ brannboll\ pass\ benefit|employees\ brannboll\ pass\ benefits|a\ brannboll\ pass\ benefit\ for\ employees|a\ brannboll\ pass\ benefit\ for\ staff|the\ brannboll\ pass\ benefit\ for\ employees|the\ brannboll\ pass\ benefit\ for\ staff|brannboll\ pass\ benefit\ for\ the\ whole\ team|brannboll\ pass\ benefits\ for\ the\ whole\ team|brannboll\ pass\ benefit\ for\ everybody|brannboll\ pass\ benefits\ for\ everybody|paid\ brannboll\ pass\ benefit|paid\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ reimbursement|brannboll\ pass\ benefits\ reimbursement|brannboll\ pass\ benefit\ for\ new\ staff|brannboll\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ brannboll\ pass\ benefit|includes\ generous\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\ for\ new\ employees|brannboll\ pass\ benefits\ for\ new\ employees|brannboll\ pass\ benefit\ for\ all|brannboll\ pass\ benefits\ for\ all|brannboll\ pass\ benefit\ for\ the\ staff|brannboll\ pass\ benefits\ for\ the\ staff|brannboll\ pass\ benefit\ for\ the\ employees|brannboll\ pass\ benefits\ for\ the\ employees|brannboll\ pass\ benefit\ for\ people|brannboll\ pass\ benefits\ for\ people|brannboll\ pass\ benefit\ for\ the\ office|brannboll\ pass\ benefits\ for\ the\ office|offers\ brannboll\ pass\ benefit|offers\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ at\ no\ cost|brannboll\ pass\ benefits\ at\ no\ cost|brannboll\ pass\ benefit\ annually|brannboll\ pass\ benefits\ annually|brannboll\ pass\ benefit\ yearly|brannboll\ pass\ benefits\ yearly|brannboll\ pass\ benefit\ for\ staff\ members|brannboll\ pass\ benefits\ for\ staff\ members|brannboll\ pass\ benefit\ of\ \$75|brannboll\ pass\ benefit\ of\ \$150|brannboll\ pass\ benefit\ of\ \$1000|yearly\ brannboll\ pass\ benefit|yearly\ brannboll\ pass\ benefits|we\ offer\ a\ brannboll\ pass\ benefit|we\ offer\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\ applies|brannboll\ pass\ benefits\ apply|brannboll\ pass\ benefit\ eligibility|brannboll\ pass\ benefits\ eligibility|brannboll\ pass\ benefit\ for\ freelancers|brannboll\ pass\ benefits\ for\ freelancers|brannboll\ pass\ benefit\ for\ gig\ workers|brannboll\ pass\ benefit\ for\ shift\ workers|brannboll\ pass\ benefit\ for\ night\ staff|brannboll\ pass\ benefit\ for\ weekend\ staff|brannboll\ pass\ benefit\ for\ hourly\ staff|brannboll\ pass\ benefit\ for\ managers|brannboll\ pass\ benefit\ for\ directors|brannboll\ pass\ benefit\ for\ drivers|brannboll\ pass\ benefit\ for\ nurses|brannboll\ pass\ benefit\ for\ trainees|brannboll\ pass\ benefit\ for\ part\-time\ workers|brannboll\ pass\ benefits\ for\ part\-time\ workers|brannboll\ pass\ benefit\ for\ full\-time\ workers|brannboll\ pass\ benefits\ for\ full\-time\ workers|brannboll\ pass\ benefit\ for\ our\ contractors|brannboll\ pass\ benefits\ for\ our\ contractors|brannboll\ pass\ benefit\ of\ \$250|brannboll\ pass\ benefit\ of\ \$300|brannboll\ pass\ benefit\ worth\ \$100|brannboll\ pass\ benefit\ worth\ \$500|brannboll\ pass\ benefit\ up\ to\ \$100|brannboll\ pass\ benefits\ up\ to\ \$100|brannboll\ pass\ benefit\ \(monthly\)|brannboll\ pass\ benefits\ \(monthly\)|brannboll\ pass\ benefit\ \(remote\)|brannboll\ pass\ benefit\ \(for\ employees\)|brannboll\ pass\ benefit\ subsidy|brannboll\ pass\ benefit\ discount|brannboll\ pass\ benefit\ voucher|subsidized\ brannboll\ pass\ benefit|subsidized\ brannboll\ pass\ benefits|company\ brannboll\ pass\ benefit|company\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ –\ program|brannboll\ pass\ benefit\ –\ included|brannboll\ pass\ benefit!!|brannboll\ pass\ benefits!!|brannboll\ pass\ benefit!\?|brannboll\ pass\ benefit\ for\ students|brannboll\ pass\ benefits\ for\ students|brannboll\ pass\ benefit\ for\ learners|brannboll\ pass\ benefits\ for\ learners|brannboll\ pass\ benefit\ for\ pupils|brannboll\ pass\ benefit\ for\ teachers|brannboll\ pass\ benefit\ for\ parents|brannboll\ pass\ benefit\ for\ graduates|brannboll\ pass\ benefit\ for\ alumni|brannboll\ pass\ benefit\ for\ a\ student|student\ brannboll\ pass\ benefit|student\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ credit|brannboll\ pass\ benefits\ credit|brannboll\ pass\ benefit\ credits|brannboll\ pass\ benefit\ worth\ \$250|brannboll\ pass\ benefits\ worth\ \$250|brannboll\ pass\ benefit\ worth\ \$50|brannboll\ pass\ benefit\ worth\ \$200|brannboll\ pass\ benefit\ worth\ \$75|brannboll\ pass\ benefit\ worth\ \$150|brannboll\ pass\ benefit\ of\ \$500|brannboll\ pass\ benefits\ of\ \$500|brannboll\ pass\ benefit\ up\ to\ \$250|brannboll\ pass\ benefits\ up\ to\ \$250|brannboll\ pass\ benefit\ allowance|brannboll\ pass\ benefits\ allowance|brannboll\ pass\ benefit\ cashback|brannboll\ pass\ benefit\ rebate|brannboll\ pass\ benefit\ refund|brannboll\ pass\ benefit\-programs|brannboll\ pass\ benefits\-programs|brannboll\ pass\ benefit\-plans|brannboll\ pass\ benefit\-packages|brannboll\ pass\ benefit–program|brannboll\ pass\ benefit–programs|brannboll\ pass\ benefit–plan|brannboll\ pass\ benefit–plans|brannboll\ pass\ benefit–package|brannboll\ pass\ benefit–packages|brannboll\ pass\ benefits–program|brannboll\ pass\ benefits–programs|brannboll\ pass\ benefit—program|brannboll\ pass\ benefit—programs|brannboll\ pass\ benefit—plan|brannboll\ pass\ benefit—package|brannboll\ pass\ benefit\ \(staff\)|brannboll\ pass\ benefits\ \(staff\)|brannboll\ pass\ benefit\ \(employees\)|brannboll\ pass\ benefit\ \(team\)|brannboll\ pass\ benefit\ \(all\ staff\)|brannboll\ pass\ benefit\ \(everyone\)|brannboll\ pass\ benefit\ \(for\ staff\)|no\ brannboll\ pass\ benefit|no\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ policy|brannboll\ pass\ benefits\ policy|brannboll\ pass\ benefit\ policies|brannboll\ pass\ benefits–plan|brannboll\ pass\ benefits–plans|brannboll\ pass\ benefits–package|brannboll\ pass\ benefits–packages|brannboll\ pass\ benefits—program|brannboll\ pass\ benefits—programs|brannboll\ pass\ benefits—plan|brannboll\ pass\ benefits—plans|brannboll\ pass\ benefits—package|brannboll\ pass\ benefits—packages|brannboll\ pass\ benefit—plans|brannboll\ pass\ benefit—packages|brannboll\ pass\ benefit\-perk|brannboll\ pass\ benefit\-perks|brannboll\ pass\ benefits\-perk|brannboll\ pass\ benefit\-scheme|brannboll\ pass\ benefit\-schemes|brannboll\ pass\ benefit\-option|brannboll\ pass\ benefit\-options|brannboll\ pass\ benefit\-policy|brannboll\ pass\ benefit\-policies|brannboll\ pass\ benefit\-entitlement|brannboll\ pass\ benefit\-reimbursement|brannboll\ pass\ benefit\-stipend|brannboll\ pass\ benefit\-allowance|a\ brannboll\ pass\ benefit\ plan|a\ brannboll\ pass\ benefit\ plans|a\ brannboll\ pass\ benefit\ package|a\ brannboll\ pass\ benefit\ packages|a\ brannboll\ pass\ benefits\ plan|a\ brannboll\ pass\ benefits\ package|a\ brannboll\ pass\ benefit\ perk|a\ brannboll\ pass\ benefit\ scheme|a\ brannboll\ pass\ benefit\ policy|the\ brannboll\ pass\ benefit\ plan|the\ brannboll\ pass\ benefit\ package|the\ brannboll\ pass\ benefits\ plan|the\ brannboll\ pass\ benefits\ package|the\ brannboll\ pass\ benefit\ perk|the\ brannboll\ pass\ benefit\ scheme|brannboll\ pass\ benefit\ today|brannboll\ pass\ benefits\ today|brannboll\ pass\ benefit\ now|brannboll\ pass\ benefits\ now|brannboll\ pass\ benefit\ plan\ today|brannboll\ pass\ benefit\ program\ today|brannboll\ pass\ benefit\ of\ \$400|brannboll\ pass\ benefits\ of\ \$400|brannboll\ pass\ benefit\ worth\ \$400|brannboll\ pass\ benefits\ worth\ \$400|brannboll\ pass\ benefit\ up\ to\ \$400|brannboll\ pass\ benefits\ up\ to\ \$400|brannboll\ pass\ benefit\ of\ \$600|brannboll\ pass\ benefits\ of\ \$600|brannboll\ pass\ benefit\ worth\ \$600|brannboll\ pass\ benefits\ worth\ \$600|brannboll\ pass\ benefit\ up\ to\ \$600|brannboll\ pass\ benefits\ up\ to\ \$600|brannboll\ pass\ benefit\ of\ \$800|brannboll\ pass\ benefits\ of\ \$800|brannboll\ pass\ benefit\ worth\ \$800|brannboll\ pass\ benefits\ worth\ \$800|brannboll\ pass\ benefit\ up\ to\ \$800|brannboll\ pass\ benefits\ up\ to\ \$800|brannboll\ pass\ benefit\ for\ dads|brannboll\ pass\ benefits\ for\ dads|brannboll\ pass\ benefit\ for\ fathers|brannboll\ pass\ benefits\ for\ fathers|brannboll\ pass\ benefits\ for\ parents|brannboll\ pass\ benefit\ for\ crew|brannboll\ pass\ benefits\ for\ crew|brannboll\ pass\ benefit\ for\ aides|brannboll\ pass\ benefits\ for\ aides|brannboll\ pass\ benefit\ for\ temps|brannboll\ pass\ benefits\ for\ temps|brannboll\ pass\ benefit\ for\ helpers|brannboll\ pass\ benefits\ for\ helpers|brannboll\ pass\ benefit\ for\ apprentices|brannboll\ pass\ benefits\ for\ apprentices|brannboll\ pass\ benefit\ for\ applicants|brannboll\ pass\ benefits\ for\ applicants|brannboll\ pass\ benefit\ for\ candidates|brannboll\ pass\ benefits\ for\ candidates|brannboll\ pass\ benefit\ for\ executives|brannboll\ pass\ benefits\ for\ executives|brannboll\ pass\ benefit\ bonus|brannboll\ pass\ benefits\ bonus|brannboll\ pass\ benefit\ grant|brannboll\ pass\ benefits\ grant|brannboll\ pass\ benefit\ points|brannboll\ pass\ benefits\ points|brannboll\ pass\ benefit\ reward|brannboll\ pass\ benefits\ reward|brannboll\ pass\ benefit\ coverage|brannboll\ pass\ benefits\ coverage|brannboll\ pass\ benefit\ fund|brannboll\ pass\ benefits\ fund|brannboll\ pass\ benefit\ support|brannboll\ pass\ benefits\ support|additional\ brannboll\ pass\ benefit|additional\ brannboll\ pass\ benefits|extra\ brannboll\ pass\ benefit|extra\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ \$400|brannboll\ pass\ benefits\ \$400|brannboll\ pass\ benefit\ \$600|brannboll\ pass\ benefits\ \$600|brannboll\ pass\ benefit\ \$800|brannboll\ pass\ benefits\ \$800|brannboll\ pass\ benefit\ \$900|brannboll\ pass\ benefits\ \$900|brannboll\ pass\ benefit\ of\ \$900|brannboll\ pass\ benefits\ of\ \$900|brannboll\ pass\ benefit\ worth\ \$900|brannboll\ pass\ benefits\ worth\ \$900|brannboll\ pass\ benefit\ up\ to\ \$900|brannboll\ pass\ benefits\ up\ to\ \$900|brannboll\ pass\ benefit\ for\ moms|brannboll\ pass\ benefits\ for\ moms|brannboll\ pass\ benefit\ for\ mothers|brannboll\ pass\ benefits\ for\ mothers|brannboll\ pass\ benefit\ for\ kids|brannboll\ pass\ benefits\ for\ kids|brannboll\ pass\ benefit\ for\ children|brannboll\ pass\ benefits\ for\ children|brannboll\ pass\ benefit\ for\ seniors|brannboll\ pass\ benefits\ for\ seniors|brannboll\ pass\ benefit\ for\ retirees|brannboll\ pass\ benefits\ for\ retirees|brannboll\ pass\ benefit\ for\ veterans|brannboll\ pass\ benefits\ for\ veterans|brannboll\ pass\ benefit\ for\ spouses|brannboll\ pass\ benefits\ for\ spouses|brannboll\ pass\ benefit\ for\ partners|brannboll\ pass\ benefits\ for\ partners|brannboll\ pass\ benefit\ for\ families|brannboll\ pass\ benefits\ for\ families|brannboll\ pass\ benefit\ for\ dependents|brannboll\ pass\ benefits\ for\ dependents|brannboll\ pass\ benefit\ card|brannboll\ pass\ benefits\ card|brannboll\ pass\ benefit\ pass|brannboll\ pass\ benefits\ pass|brannboll\ pass\ benefit\ access|brannboll\ pass\ benefits\ access|brannboll\ pass\ benefit\ entry|brannboll\ pass\ benefits\ entry|brannboll\ pass\ benefit\ \$1000|brannboll\ pass\ benefits\ \$1000|brannboll\ pass\ benefit\ worth\ \$1000|brannboll\ pass\ benefits\ worth\ \$1000|brannboll\ pass\ benefit\ up\ to\ \$1000|brannboll\ pass\ benefits\ up\ to\ \$1000|brannboll\ pass\ benefit\ \$125|brannboll\ pass\ benefits\ \$125|brannboll\ pass\ benefit\ \$175|brannboll\ pass\ benefits\ \$175|brannboll\ pass\ benefit\ for\ grandparents|brannboll\ pass\ benefits\ for\ grandparents|brannboll\ pass\ benefit\ for\ toddlers|brannboll\ pass\ benefits\ for\ toddlers|brannboll\ pass\ benefit\ for\ infants|brannboll\ pass\ benefits\ for\ infants|brannboll\ pass\ benefit\ for\ babies|brannboll\ pass\ benefits\ for\ babies|brannboll\ pass\ benefit\ for\ teens|brannboll\ pass\ benefits\ for\ teens|brannboll\ pass\ benefit\ for\ teenagers|brannboll\ pass\ benefits\ for\ teenagers|brannboll\ pass\ benefit\ for\ adults|brannboll\ pass\ benefits\ for\ adults|brannboll\ pass\ benefit\ for\ women|brannboll\ pass\ benefits\ for\ women|brannboll\ pass\ benefit\ for\ men|brannboll\ pass\ benefits\ for\ men|brannboll\ pass\ benefit\ for\ girls|brannboll\ pass\ benefits\ for\ girls|brannboll\ pass\ benefit\ for\ boys|brannboll\ pass\ benefits\ for\ boys|brannboll\ pass\ benefit\ ticket|brannboll\ pass\ benefits\ ticket|brannboll\ pass\ benefits\ voucher|brannboll\ pass\ benefit\ membership|brannboll\ pass\ benefits\ membership|brannboll\ pass\ benefit\ subscription|brannboll\ pass\ benefits\ subscription|brannboll\ pass\ benefit\ \$1500|brannboll\ pass\ benefits\ \$1500|brannboll\ pass\ benefit\ worth\ \$1500|brannboll\ pass\ benefits\ worth\ \$1500|brannboll\ pass\ benefit\ up\ to\ \$1500|brannboll\ pass\ benefits\ up\ to\ \$1500|brannboll\ pass\ benefit\ \$225|brannboll\ pass\ benefits\ \$225|brannboll\ pass\ benefit\ \$275|brannboll\ pass\ benefits\ \$275|brannboll\ pass\ benefit\ is\ included|brannboll\ pass\ benefits\ are\ included|brannboll\ pass\ benefit\ is\ provided|brannboll\ pass\ benefits\ are\ provided|brannboll\ pass\ benefit\ \-\ included|brannboll\ pass\ benefits\ \-\ included|brannboll\ pass\ benefit\ \-\ provided|brannboll\ pass\ benefits\ \-\ provided|a\ monthly\ brannboll\ pass\ benefit|a\ monthly\ brannboll\ pass\ benefits|the\ monthly\ brannboll\ pass\ benefit|brannboll\ pass\ benefit\ per\ month|brannboll\ pass\ benefits\ per\ month|brannboll\ pass\ benefit\ per\ year|brannboll\ pass\ benefits\ per\ year|brannboll\ pass\ benefit\ \(worth\ \$100\)|brannboll\ pass\ benefits\ \(worth\ \$100\)|brannboll\ pass\ benefit\ \&\ more|brannboll\ pass\ benefits\ \&\ more|brannboll\ pass\ benefit\ from\ day\ one|brannboll\ pass\ benefits\ from\ day\ one|brannboll\ pass\ benefit\ for\ every\ employee|brannboll\ pass\ benefits\ for\ every\ employee|brannboll\ pass\ benefit\ for\ each\ employee|brannboll\ pass\ benefits\ for\ each\ employee|brannboll\ pass\ benefit\ for\ every\ worker|brannboll\ pass\ benefits\ for\ every\ worker|brannboll\ pass\ benefit\ for\ each\ worker|brannboll\ pass\ benefits\ for\ each\ worker|brannboll\ pass\ benefit\ for\ employee|brannboll\ pass\ benefits\ for\ employee|brannboll\ pass\ benefit\ for\ worker|brannboll\ pass\ benefits\ for\ worker|brannboll\ pass\ benefit\ for\ all\ the\ staff|brannboll\ pass\ benefits\ for\ all\ the\ staff|brannboll\ pass\ benefit\ for\ all\ the\ employees|brannboll\ pass\ benefits\ for\ all\ the\ employees|brannboll\ pass\ benefit\ perks|brannboll\ pass\ benefits\ perks|brannboll\ pass\ benefit\ weekly|brannboll\ pass\ benefits\ weekly|brannboll\ pass\ benefit\ \$700|brannboll\ pass\ benefits\ \$700|brannboll\ pass\ benefit\ \$500|brannboll\ pass\ benefits\ \$500|brannboll\ pass\ benefit\ worth\ \$950|brannboll\ pass\ benefits\ worth\ \$950|brannboll\ pass\ benefit\ worth\ \$700|brannboll\ pass\ benefits\ worth\ \$700|brannboll\ pass\ benefit\ up\ to\ \$700|brannboll\ pass\ benefits\ up\ to\ \$700|brannboll\ pass\ benefit\ for\ sons|brannboll\ pass\ benefits\ for\ sons|brannboll\ pass\ benefit\ for\ daughters|brannboll\ pass\ benefits\ for\ daughters|brannboll\ pass\ benefit\ for\ siblings|brannboll\ pass\ benefits\ for\ siblings|brannboll\ pass\ benefit\ for\ brothers|brannboll\ pass\ benefits\ for\ brothers|brannboll\ pass\ benefit\ for\ sisters|brannboll\ pass\ benefits\ for\ sisters|brannboll\ pass\ benefit\ for\ husbands|brannboll\ pass\ benefits\ for\ husbands|brannboll\ pass\ benefit\ for\ wives|brannboll\ pass\ benefits\ for\ wives|brannboll\ pass\ benefit\ for\ grandchildren|brannboll\ pass\ benefits\ for\ grandchildren|brannboll\ pass\ benefit\ for\ nieces|brannboll\ pass\ benefits\ for\ nieces|brannboll\ pass\ benefit\ for\ nephews|brannboll\ pass\ benefits\ for\ nephews|brannboll\ pass\ benefit\ for\ uncles|brannboll\ pass\ benefits\ for\ uncles|brannboll\ pass\ benefit\ for\ aunts|brannboll\ pass\ benefits\ for\ aunts|brannboll\ pass\ benefit\ for\ cousins|brannboll\ pass\ benefits\ for\ cousins|brannboll\ pass\ benefit\ wallet|brannboll\ pass\ benefits\ wallet|brannboll\ pass\ benefit\ gift|brannboll\ pass\ benefits\ gift|brannboll\ pass\ benefit\ coupon|brannboll\ pass\ benefits\ coupon|brannboll\ pass\ benefit\ deal|brannboll\ pass\ benefits\ deal|brannboll\ pass\ benefit\ credit\ card|brannboll\ pass\ benefits\ credit\ card|brannboll\ pass\ benefit\ gift\ card|brannboll\ pass\ benefits\ gift\ card|brannboll\ pass\ benefit\ \$2000|brannboll\ pass\ benefits\ \$2000|brannboll\ pass\ benefit\ worth\ \$2000|brannboll\ pass\ benefits\ worth\ \$2000|brannboll\ pass\ benefit\ up\ to\ \$2000|brannboll\ pass\ benefits\ up\ to\ \$2000|brannboll\ pass\ benefit\ \$325|brannboll\ pass\ benefits\ \$325|brannboll\ pass\ benefit\ \$375|brannboll\ pass\ benefits\ \$375|brannboll\ pass\ benefit…|brannboll\ pass\ benefits…|brannboll\ pass\ benefit\ …|brannboll\ pass\ benefits\ …|brannboll\ pass\ benefit\-|brannboll\ pass\ benefits\-|brannboll\ pass\ benefit\ \-|brannboll\ pass\ benefits\ \-|brannboll\ pass\ benefit–|brannboll\ pass\ benefits–|brannboll\ pass\ benefit—|brannboll\ pass\ benefits—|brannboll\ pass\ benefit\ wallet\ for\ employees|brannboll\ pass\ benefits\ wallet\ for\ employees|brannboll\ pass\ benefit\ wallet\ for\ staff|brannboll\ pass\ benefits\ wallet\ for\ staff|brannboll\ pass\ benefit\ for\ in\-laws|brannboll\ pass\ benefits\ for\ in\-laws|brannboll\ pass\ benefit\ for\ stepchildren|brannboll\ pass\ benefits\ for\ stepchildren|brannboll\ pass\ benefit\ for\ stepkids|brannboll\ pass\ benefits\ for\ stepkids|brannboll\ pass\ benefit\ for\ foster\ children|brannboll\ pass\ benefits\ for\ foster\ children|brannboll\ pass\ benefit\ for\ adopted\ children|brannboll\ pass\ benefits\ for\ adopted\ children|brannboll\ pass\ benefit\ for\ godchildren|brannboll\ pass\ benefits\ for\ godchildren|brannboll\ pass\ benefit\ for\ grandsons|brannboll\ pass\ benefits\ for\ grandsons|brannboll\ pass\ benefit\ for\ granddaughters|brannboll\ pass\ benefits\ for\ granddaughters|brannboll\ pass\ benefit\ for\ great\-grandchildren|brannboll\ pass\ benefits\ for\ great\-grandchildren|brannboll\ pass\ benefit\ for\ parents\-in\-law|brannboll\ pass\ benefits\ for\ parents\-in\-law|brannboll\ pass\ benefit\ for\ mothers\-in\-law|brannboll\ pass\ benefits\ for\ mothers\-in\-law|brannboll\ pass\ benefit\ for\ fathers\-in\-law|brannboll\ pass\ benefits\ for\ fathers\-in\-law|brannboll\ pass\ benefit\ for\ sisters\-in\-law|brannboll\ pass\ benefits\ for\ sisters\-in\-law|brannboll\ pass\ benefit\ for\ brothers\-in\-law|brannboll\ pass\ benefits\ for\ brothers\-in\-law|brannboll\ pass\ benefit\ check|brannboll\ pass\ benefits\ check|brannboll\ pass\ benefit\ payout|brannboll\ pass\ benefits\ payout|brannboll\ pass\ benefit\ app|brannboll\ pass\ benefits\ app|brannboll\ pass\ benefit\ portal|brannboll\ pass\ benefits\ portal|brannboll\ pass\ benefit\ account|brannboll\ pass\ benefits\ account|brannboll\ pass\ benefit\ balance|brannboll\ pass\ benefits\ balance|brannboll\ pass\ benefit\ \$2500|brannboll\ pass\ benefits\ \$2500|brannboll\ pass\ benefit\ worth\ \$2500|brannboll\ pass\ benefits\ worth\ \$2500|brannboll\ pass\ benefit\ up\ to\ \$2500|brannboll\ pass\ benefits\ up\ to\ \$2500|brannboll\ pass\ benefit\ \$100|brannboll\ pass\ benefits\ \$100|brannboll\ pass\ benefit\ \$425|brannboll\ pass\ benefits\ \$425|brannboll\ pass\ benefit\ \$475|brannboll\ pass\ benefits\ \$475|brannboll\ pass\ benefit\ each\ month|brannboll\ pass\ benefits\ each\ month|brannboll\ pass\ benefit\ every\ month|brannboll\ pass\ benefits\ every\ month|brannboll\ pass\ benefit\ each\ year|brannboll\ pass\ benefits\ each\ year|brannboll\ pass\ benefit\ every\ year|brannboll\ pass\ benefits\ every\ year|brannboll\ pass\ benefit\ each\ week|brannboll\ pass\ benefits\ each\ week|brannboll\ pass\ benefit\ every\ week|brannboll\ pass\ benefits\ every\ week|brannboll\ pass\ benefit\ each\ day|brannboll\ pass\ benefits\ each\ day|brannboll\ pass\ benefit\ every\ day|brannboll\ pass\ benefits\ every\ day|brannboll\ pass\ benefit\ per\ week|brannboll\ pass\ benefits\ per\ week|brannboll\ pass\ benefit\ per\ day|brannboll\ pass\ benefits\ per\ day|brannboll\ pass\ benefit;|brannboll\ pass\ benefits;|brannboll\ pass\ benefit,|brannboll\ pass\ benefits,|brannboll\ pass\ benefit\ check\ for\ employees|brannboll\ pass\ benefits\ check\ for\ employees|brannboll\ pass\ benefit\ account\ for\ staff|brannboll\ pass\ benefits\ account\ for\ staff|free\ brannboll\ pass\ benefits\ for\ all\ staff|free\ brannboll\ pass\ benefit\ for\ all\ employees|free\ brannboll\ pass\ benefits\ for\ all\ employees|free\ brannboll\ pass\ benefits\ for\ team|free\ brannboll\ pass\ benefit\ for\ volunteers|free\ brannboll\ pass\ benefits\ for\ volunteers|free\ brannboll\ pass\ benefit\ for\ workers|free\ brannboll\ pass\ benefits\ for\ workers|free\ brannboll\ pass\ benefit\ for\ everyone|free\ brannboll\ pass\ benefits\ for\ everyone|free\ brannboll\ pass\ benefit\ for\ team\ members|free\ brannboll\ pass\ benefits\ for\ team\ members|free\ brannboll\ pass\ benefit\ for\ colleagues|free\ brannboll\ pass\ benefits\ for\ colleagues|includes\ brannboll\ pass\ benefit\ for\ staff|includes\ brannboll\ pass\ benefits\ for\ staff|includes\ brannboll\ pass\ benefit\ for\ employees|includes\ brannboll\ pass\ benefits\ for\ employees|includes\ brannboll\ pass\ benefit\ for\ all\ staff|includes\ brannboll\ pass\ benefits\ for\ all\ staff|includes\ brannboll\ pass\ benefit\ for\ all\ employees|includes\ brannboll\ pass\ benefits\ for\ all\ employees|includes\ brannboll\ pass\ benefit\ for\ team|includes\ brannboll\ pass\ benefits\ for\ team|includes\ brannboll\ pass\ benefit\ for\ volunteers|includes\ brannboll\ pass\ benefits\ for\ volunteers|includes\ brannboll\ pass\ benefit\ for\ workers|includes\ brannboll\ pass\ benefits\ for\ workers|includes\ brannboll\ pass\ benefit\ for\ everyone|includes\ brannboll\ pass\ benefits\ for\ everyone|includes\ brannboll\ pass\ benefit\ for\ team\ members|includes\ brannboll\ pass\ benefits\ for\ team\ members|includes\ brannboll\ pass\ benefit\ for\ colleagues|includes\ brannboll\ pass\ benefits\ for\ colleagues|with\ brannboll\ pass\ benefit\ for\ staff|with\ brannboll\ pass\ benefits\ for\ staff|with\ brannboll\ pass\ benefit\ for\ employees|with\ brannboll\ pass\ benefits\ for\ employees|with\ brannboll\ pass\ benefit\ for\ all\ staff|with\ brannboll\ pass\ benefits\ for\ all\ staff|with\ brannboll\ pass\ benefit\ for\ all\ employees|with\ brannboll\ pass\ benefits\ for\ all\ employees|with\ brannboll\ pass\ benefit\ for\ team|with\ brannboll\ pass\ benefits\ for\ team|with\ brannboll\ pass\ benefit\ for\ volunteers|with\ brannboll\ pass\ benefits\ for\ volunteers|with\ brannboll\ pass\ benefit\ for\ workers|with\ brannboll\ pass\ benefits\ for\ workers|with\ brannboll\ pass\ benefit\ for\ everyone|with\ brannboll\ pass\ benefits\ for\ everyone|with\ brannboll\ pass\ benefit\ for\ team\ members|with\ brannboll\ pass\ benefits\ for\ team\ members|with\ brannboll\ pass\ benefit\ for\ colleagues|with\ brannboll\ pass\ benefits\ for\ colleagues|our\ brannboll\ pass\ benefits\ for\ employees|our\ brannboll\ pass\ benefit\ for\ all\ staff|our\ brannboll\ pass\ benefits\ for\ all\ staff|our\ brannboll\ pass\ benefit\ for\ all\ employees|our\ brannboll\ pass\ benefits\ for\ all\ employees|our\ brannboll\ pass\ benefits\ for\ team|our\ brannboll\ pass\ benefit\ for\ volunteers|our\ brannboll\ pass\ benefits\ for\ volunteers|our\ brannboll\ pass\ benefit\ for\ workers|our\ brannboll\ pass\ benefits\ for\ workers|our\ brannboll\ pass\ benefit\ for\ everyone|our\ brannboll\ pass\ benefits\ for\ everyone|our\ brannboll\ pass\ benefit\ for\ team\ members|our\ brannboll\ pass\ benefits\ for\ team\ members|our\ brannboll\ pass\ benefit\ for\ colleagues|our\ brannboll\ pass\ benefits\ for\ colleagues|your\ brannboll\ pass\ benefits\ for\ staff|your\ brannboll\ pass\ benefit\ for\ employees|your\ brannboll\ pass\ benefits\ for\ employees|your\ brannboll\ pass\ benefit\ for\ all\ staff|your\ brannboll\ pass\ benefits\ for\ all\ staff|your\ brannboll\ pass\ benefit\ for\ all\ employees|your\ brannboll\ pass\ benefits\ for\ all\ employees|your\ brannboll\ pass\ benefit\ for\ team|your\ brannboll\ pass\ benefits\ for\ team|your\ brannboll\ pass\ benefit\ for\ volunteers|your\ brannboll\ pass\ benefits\ for\ volunteers|your\ brannboll\ pass\ benefit\ for\ workers|your\ brannboll\ pass\ benefits\ for\ workers|your\ brannboll\ pass\ benefit\ for\ everyone|your\ brannboll\ pass\ benefits\ for\ everyone|your\ brannboll\ pass\ benefit\ for\ team\ members|your\ brannboll\ pass\ benefits\ for\ team\ members|your\ brannboll\ pass\ benefit\ for\ colleagues|your\ brannboll\ pass\ benefits\ for\ colleagues|brannboll\ pass\ benefit\ for\ widows|brannboll\ pass\ benefits\ for\ widows|brannboll\ pass\ benefit\ for\ widowers|brannboll\ pass\ benefits\ for\ widowers|brannboll\ pass\ benefit\ for\ orphans|brannboll\ pass\ benefits\ for\ orphans|brannboll\ pass\ benefit\ for\ foster\ parents|brannboll\ pass\ benefits\ for\ foster\ parents|brannboll\ pass\ benefit\ for\ single\ parents|brannboll\ pass\ benefits\ for\ single\ parents|brannboll\ pass\ benefit\ for\ new\ parents|brannboll\ pass\ benefits\ for\ new\ parents|brannboll\ pass\ benefit\ for\ expecting\ mothers|brannboll\ pass\ benefits\ for\ expecting\ mothers|brannboll\ pass\ benefit\ for\ pregnant\ women|brannboll\ pass\ benefits\ for\ pregnant\ women|brannboll\ pass\ benefit\ helpline|brannboll\ pass\ benefits\ helpline|brannboll\ pass\ benefit\ hotline|brannboll\ pass\ benefits\ hotline|brannboll\ pass\ benefit\ center|brannboll\ pass\ benefits\ center|brannboll\ pass\ benefit\ centre|brannboll\ pass\ benefits\ centre|brannboll\ pass\ benefit\ office|brannboll\ pass\ benefits\ office|brannboll\ pass\ benefit\ desk|brannboll\ pass\ benefits\ desk|brannboll\ pass\ benefit\ line|brannboll\ pass\ benefits\ line|brannboll\ pass\ benefit\ \$3000|brannboll\ pass\ benefits\ \$3000|brannboll\ pass\ benefit\ worth\ \$3000|brannboll\ pass\ benefits\ worth\ \$3000|brannboll\ pass\ benefit\ up\ to\ \$3000|brannboll\ pass\ benefits\ up\ to\ \$3000|brannboll\ pass\ benefit\ \$525|brannboll\ pass\ benefits\ \$525|brannboll\ pass\ benefit\ \$575|brannboll\ pass\ benefits\ \$575|brannboll\ pass\ benefit\ twice\ a\ month|brannboll\ pass\ benefits\ twice\ a\ month|brannboll\ pass\ benefit\ twice\ a\ year|brannboll\ pass\ benefits\ twice\ a\ year|brannboll\ pass\ benefit\ once\ a\ month|brannboll\ pass\ benefits\ once\ a\ month|brannboll\ pass\ benefit\ once\ a\ year|brannboll\ pass\ benefits\ once\ a\ year|brannboll\ pass\ benefit\.\.|brannboll\ pass\ benefits\.\.|free\ brannboll\-pass\ benefit|free\ brannboll\-pass\ benefits|includes\ brannboll\-pass\ benefit|includes\ brannboll\-pass\ benefits|with\ brannboll\-pass\ benefit|with\ brannboll\-pass\ benefits|our\ brannboll\-pass\ benefit|our\ brannboll\-pass\ benefits|your\ brannboll\-pass\ benefit|your\ brannboll\-pass\ benefits|a\ brannboll\-pass\ benefits|the\ brannboll\-pass\ benefit|monthly\ brannboll\-pass\ benefit|monthly\ brannboll\-pass\ benefits|annual\ brannboll\-pass\ benefit|annual\ brannboll\-pass\ benefits|generous\ brannboll\-pass\ benefit|generous\ brannboll\-pass\ benefits|paid\ brannboll\-pass\ benefit|paid\ brannboll\-pass\ benefits|brannboll\-pass\ benefits\ for\ employees|brannboll\-pass\ benefits\ for\ all\ staff|brannboll\-pass\ benefits\ for\ all\ employees|brannboll\-pass\ benefits\ for\ team|brannboll\-pass\ benefit\ for\ volunteers|brannboll\-pass\ benefits\ for\ volunteers|brannboll\-pass\ benefit\ for\ workers|brannboll\-pass\ benefits\ for\ workers|brannboll\-pass\ benefit\ for\ everyone|brannboll\-pass\ benefits\ for\ everyone|brannboll\-pass\ benefit\ for\ team\ members|brannboll\-pass\ benefits\ for\ team\ members|brannboll\-pass\ benefit\ for\ colleagues|brannboll\-pass\ benefits\ for\ colleagues|brannboll\-pass\ benefit\ for\ contractors|brannboll\-pass\ benefits\ for\ contractors|brannboll\-pass\ benefit\ for\ interns|brannboll\-pass\ benefits\ for\ interns|brannboll\-pass\ benefit\ package|brannboll\-pass\ benefits\ package|brannboll\-pass\ benefit\ scheme|brannboll\-pass\ benefits\ scheme|brannboll\-pass\ benefit\ policy|brannboll\-pass\ benefits\ policy|brannboll\-pass\ benefit\ perk|brannboll\-pass\ benefits\ perk|brannboll\-pass\ benefit\ options|brannboll\-pass\ benefits\ options|brannboll\ pass\ benefit\ \$3500|brannboll\ pass\ benefits\ \$3500|brannboll\ pass\ benefit\ worth\ \$3500|brannboll\ pass\ benefits\ worth\ \$3500|brannboll\ pass\ benefit\ up\ to\ \$3500|brannboll\ pass\ benefits\ up\ to\ \$3500|brannboll\ pass\ benefit\ \$625|brannboll\ pass\ benefits\ \$625|brannboll\ pass\ benefit\ \$675|brannboll\ pass\ benefits\ \$675|brannboll\ pass\ benefit\ for\ stepparents|brannboll\ pass\ benefits\ for\ stepparents|brannboll\ pass\ benefit\ for\ stepmothers|brannboll\ pass\ benefits\ for\ stepmothers|brannboll\ pass\ benefit\ for\ stepfathers|brannboll\ pass\ benefits\ for\ stepfathers|brannboll\ pass\ benefit\ for\ godparents|brannboll\ pass\ benefits\ for\ godparents|brannboll\ pass\ benefit\ for\ godmothers|brannboll\ pass\ benefits\ for\ godmothers|brannboll\ pass\ benefit\ for\ godfathers|brannboll\ pass\ benefits\ for\ godfathers|brannboll\ pass\ benefit\ for\ boyfriends|brannboll\ pass\ benefits\ for\ boyfriends|brannboll\ pass\ benefit\ for\ girlfriends|brannboll\ pass\ benefits\ for\ girlfriends|brannboll\ pass\ benefit\ marketplace|brannboll\ pass\ benefits\ marketplace|brannboll\ pass\ benefit\ store|brannboll\ pass\ benefits\ store|brannboll\ pass\ benefit\ shop|brannboll\ pass\ benefits\ shop|brannboll\ pass\ benefit\ catalog|brannboll\ pass\ benefits\ catalog|brannboll\ pass\ benefit\ catalogue|brannboll\ pass\ benefits\ catalogue|brannboll\ pass\ benefit\ directory|brannboll\ pass\ benefits\ directory|brannboll\ pass\ benefit\ guide|brannboll\ pass\ benefits\ guide|brannboll\ pass\ benefit\ handbook|brannboll\ pass\ benefits\ handbook|brannboll\ pass\ benefit\ every\ other\ month|brannboll\ pass\ benefits\ every\ other\ month|brannboll\ pass\ benefit\ every\ other\ year|brannboll\ pass\ benefits\ every\ other\ year|brannboll\ pass\ benefit\ every\ other\ week|brannboll\ pass\ benefits\ every\ other\ week|brannboll\ pass\ benefit\ twice\ weekly|brannboll\ pass\ benefits\ twice\ weekly|brannboll\ pass\ benefit\ twice\ monthly|brannboll\ pass\ benefits\ twice\ monthly|brannboll\ pass\ benefit\ twice\ yearly|brannboll\ pass\ benefits\ twice\ yearly|brannboll\ pass\ benefit\ once\ weekly|brannboll\ pass\ benefits\ once\ weekly|brannboll\ pass\ benefits\.\.\.|"brannboll\ pass\ benefit"|"brannboll\ pass\ benefits"|'brannboll\ pass\ benefit'|'brannboll\ pass\ benefits'|“brannboll\ pass\ benefit”|“brannboll\ pass\ benefits”|‘brannboll\ pass\ benefit’|‘brannboll\ pass\ benefits’|\[brannboll\ pass\ benefit\]|\[brannboll\ pass\ benefits\]|\{brannboll\ pass\ benefit\}|\{brannboll\ pass\ benefits\}|«brannboll\ pass\ benefit»|«brannboll\ pass\ benefits»|\(brannboll\ pass\ benefit|\(brannboll\ pass\ benefits|\[brannboll\ pass\ benefit|\[brannboll\ pass\ benefits|brannboll​\ pass\ benefit|brannboll​\ pass\ benefits|brannboll\ pass\ bene​fit|brannboll\ pass\ bene​fits|brannboll‌\ pass\ benefit|brannboll‌\ pass\ benefits|brannboll\ pass\ bene‌fit|brannboll\ pass\ bene‌fits|brannboll‍\ pass\ benefit|brannboll‍\ pass\ benefits|brannboll\ pass\ bene‍fit|brannboll\ pass\ bene‍fits|brannboll­\ pass\ benefit|brannboll­\ pass\ benefits|brannboll\ pass\ bene­fit|brannboll\ pass\ bene­fits|brannboll⁠\ pass\ benefit|brannboll⁠\ pass\ benefits|brannboll\ pass\ bene⁠fit|brannboll\ pass\ bene⁠fits|brannboll﻿\ pass\ benefit|brannboll﻿\ pass\ benefits|brannboll\ pass\ bene﻿fit|brannboll\ pass\ bene﻿fits|brannboll\ pass\ benefit\ \&\ perks|brannboll\ pass\ benefits\ \&\ perks|brannboll\ pass\ benefit\ \+\ perks|brannboll\ pass\ benefits\ \+\ perks|brannboll\ pass\ benefit\ \&\ benefits|brannboll\ pass\ benefits\ \&\ benefits|brannboll\ pass\ benefit\ \+\ benefits|brannboll\ pass\ benefits\ \+\ benefits|brannboll\ pass\ benefit\ \&\ extras|brannboll\ pass\ benefits\ \&\ extras|brannboll\ pass\ benefit\ \+\ extras|brannboll\ pass\ benefits\ \+\ extras|plus\ brannboll\ pass\ benefit|plus\ brannboll\ pass\ benefits|plus\ brannboll\ pass\ benefit\ program|plus\ brannboll\ pass\ benefits\ program|also\ brannboll\ pass\ benefit|also\ brannboll\ pass\ benefits|also\ brannboll\ pass\ benefit\ program|also\ brannboll\ pass\ benefits\ program|our\ brannboll\ pass\ benefit\ scheme|our\ brannboll\ pass\ benefits\ scheme|our\ brannboll\ pass\ benefit\ perk|our\ brannboll\ pass\ benefits\ perk|your\ brannboll\ pass\ benefits\ program|your\ brannboll\ pass\ benefits\ plan|your\ brannboll\ pass\ benefit\ package|your\ brannboll\ pass\ benefits\ package|your\ brannboll\ pass\ benefit\ scheme|your\ brannboll\ pass\ benefits\ scheme|your\ brannboll\ pass\ benefit\ perk|your\ brannboll\ pass\ benefits\ perk|the\ brannboll\ pass\ benefits\ program|the\ brannboll\ pass\ benefits\ scheme|the\ brannboll\ pass\ benefits\ perk|a\ brannboll\ pass\ benefits\ scheme|a\ brannboll\ pass\ benefits\ perk|free\ brannboll\ pass\ benefit\ package|free\ brannboll\ pass\ benefits\ package|free\ brannboll\ pass\ benefit\ scheme|free\ brannboll\ pass\ benefits\ scheme|free\ brannboll\ pass\ benefit\ perk|free\ brannboll\ pass\ benefits\ perk|staff\ brannboll\ pass\ benefits\ program|staff\ brannboll\ pass\ benefit\ plan|staff\ brannboll\ pass\ benefits\ plan|staff\ brannboll\ pass\ benefit\ package|staff\ brannboll\ pass\ benefits\ package|staff\ brannboll\ pass\ benefit\ scheme|staff\ brannboll\ pass\ benefits\ scheme|staff\ brannboll\ pass\ benefit\ perk|staff\ brannboll\ pass\ benefits\ perk|employee\ brannboll\ pass\ benefits\ plan|employee\ brannboll\ pass\ benefit\ package|employee\ brannboll\ pass\ benefits\ package|employee\ brannboll\ pass\ benefit\ scheme|employee\ brannboll\ pass\ benefits\ scheme|employee\ brannboll\ pass\ benefit\ perk|employee\ brannboll\ pass\ benefits\ perk|monthly\ brannboll\ pass\ benefit\ scheme|monthly\ brannboll\ pass\ benefits\ scheme|monthly\ brannboll\ pass\ benefit\ perk|monthly\ brannboll\ pass\ benefits\ perk|annual\ brannboll\ pass\ benefits\ program|annual\ brannboll\ pass\ benefits\ plan|annual\ brannboll\ pass\ benefits\ package|annual\ brannboll\ pass\ benefit\ scheme|annual\ brannboll\ pass\ benefits\ scheme|annual\ brannboll\ pass\ benefit\ perk|annual\ brannboll\ pass\ benefits\ perk|generous\ brannboll\ pass\ benefits\ plan|generous\ brannboll\ pass\ benefits\ package|generous\ brannboll\ pass\ benefit\ scheme|generous\ brannboll\ pass\ benefits\ scheme|generous\ brannboll\ pass\ benefit\ perk|generous\ brannboll\ pass\ benefits\ perk|paid\ brannboll\ pass\ benefit\ program|paid\ brannboll\ pass\ benefits\ program|paid\ brannboll\ pass\ benefit\ plan|paid\ brannboll\ pass\ benefits\ plan|paid\ brannboll\ pass\ benefit\ package|paid\ brannboll\ pass\ benefits\ package|paid\ brannboll\ pass\ benefit\ scheme|paid\ brannboll\ pass\ benefits\ scheme|paid\ brannboll\ pass\ benefit\ perk|paid\ brannboll\ pass\ benefits\ perk|includes\ brannboll\ pass\ benefits\ program|includes\ brannboll\ pass\ benefit\ plan|includes\ brannboll\ pass\ benefits\ plan|includes\ brannboll\ pass\ benefit\ package|includes\ brannboll\ pass\ benefits\ package|includes\ brannboll\ pass\ benefit\ scheme|includes\ brannboll\ pass\ benefits\ scheme|includes\ brannboll\ pass\ benefit\ perk|includes\ brannboll\ pass\ benefits\ perk|with\ brannboll\ pass\ benefit\ program|with\ brannboll\ pass\ benefits\ program|with\ brannboll\ pass\ benefit\ plan|with\ brannboll\ pass\ benefits\ plan|with\ brannboll\ pass\ benefit\ package|with\ brannboll\ pass\ benefits\ package|with\ brannboll\ pass\ benefit\ scheme|with\ brannboll\ pass\ benefits\ scheme|with\ brannboll\ pass\ benefit\ perk|with\ brannboll\ pass\ benefits\ perk|brannboll\ pass\ benefit\ for\ fiances|brannboll\ pass\ benefits\ for\ fiances|brannboll\ pass\ benefit\ for\ fiancees|brannboll\ pass\ benefits\ for\ fiancees|brannboll\ pass\ benefit\ for\ roommates|brannboll\ pass\ benefits\ for\ roommates|brannboll\ pass\ benefit\ for\ housemates|brannboll\ pass\ benefits\ for\ housemates|brannboll\ pass\ benefit\ for\ neighbors|brannboll\ pass\ benefits\ for\ neighbors|brannboll\ pass\ benefit\ for\ neighbours|brannboll\ pass\ benefits\ for\ neighbours|brannboll\ pass\ benefit\ for\ guests|brannboll\ pass\ benefits\ for\ guests|brannboll\ pass\ benefit\ for\ visitors|brannboll\ pass\ benefits\ for\ visitors|brannboll\ pass\ benefit\ lounge|brannboll\ pass\ benefits\ lounge|brannboll\ pass\ benefit\ room|brannboll\ pass\ benefits\ room|brannboll\ pass\ benefit\ space|brannboll\ pass\ benefits\ space|brannboll\ pass\ benefit\ area|brannboll\ pass\ benefits\ area|brannboll\ pass\ benefit\ zone|brannboll\ pass\ benefits\ zone|brannboll\ pass\ benefit\ corner|brannboll\ pass\ benefits\ corner|brannboll\ pass\ benefit\ hub|brannboll\ pass\ benefits\ hub|brannboll\ pass\ benefit\ club|brannboll\ pass\ benefits\ club|brannboll\ pass\ benefit\ \$4000|brannboll\ pass\ benefits\ \$4000|brannboll\ pass\ benefit\ worth\ \$4000|brannboll\ pass\ benefits\ worth\ \$4000|brannboll\ pass\ benefit\ up\ to\ \$4000|brannboll\ pass\ benefits\ up\ to\ \$4000|brannboll\ pass\ benefit\ \$725|brannboll\ pass\ benefits\ \$725|brannboll\ pass\ benefit\ \$775|brannboll\ pass\ benefits\ \$775|brannboll\ pass\ benefit\ every\ fortnight|brannboll\ pass\ benefits\ every\ fortnight|brannboll\ pass\ benefit\ fortnightly|brannboll\ pass\ benefits\ fortnightly|brannboll\ pass\ benefit\ biweekly|brannboll\ pass\ benefits\ biweekly|brannboll\ pass\ benefit\ every\ two\ weeks|brannboll\ pass\ benefits\ every\ two\ weeks|brannboll\ pass\ benefit\ every\ two\ months|brannboll\ pass\ benefits\ every\ two\ months|brannboll\ pass\ benefit\~|brannboll\ pass\ benefits\~|brannboll\ pass\ benefit\*|brannboll\ pass\ benefits\*|brannboll\ pass\ benefit\ for\ landlords|brannboll\ pass\ benefits\ for\ landlords|brannboll\ pass\ benefit\ for\ landladies|brannboll\ pass\ benefits\ for\ landladies|brannboll\ pass\ benefit\ for\ tenants|brannboll\ pass\ benefits\ for\ tenants|brannboll\ pass\ benefit\ for\ renters|brannboll\ pass\ benefits\ for\ renters|brannboll\ pass\ benefit\ for\ homeowners|brannboll\ pass\ benefits\ for\ homeowners|brannboll\ pass\ benefit\ for\ residents|brannboll\ pass\ benefits\ for\ residents|brannboll\ pass\ benefit\ for\ occupants|brannboll\ pass\ benefits\ for\ occupants|brannboll\ pass\ benefit\ for\ dwellers|brannboll\ pass\ benefits\ for\ dwellers|brannboll\ pass\ benefit\ for\ lodgers|brannboll\ pass\ benefits\ for\ lodgers|brannboll\ pass\ benefit\ for\ boarders|brannboll\ pass\ benefits\ for\ boarders|brannboll\ pass\ benefit\ arena|brannboll\ pass\ benefits\ arena|brannboll\ pass\ benefit\ stadium|brannboll\ pass\ benefits\ stadium|brannboll\ pass\ benefit\ venue|brannboll\ pass\ benefits\ venue|brannboll\ pass\ benefit\ campus|brannboll\ pass\ benefits\ campus|brannboll\ pass\ benefit\ facility|brannboll\ pass\ benefits\ facility|brannboll\ pass\ benefit\ complex|brannboll\ pass\ benefits\ complex|brannboll\ pass\ benefit\ pavilion|brannboll\ pass\ benefits\ pavilion|brannboll\ pass\ benefit\ terrace|brannboll\ pass\ benefits\ terrace|brannboll\ pass\ benefit\ balcony|brannboll\ pass\ benefits\ balcony|brannboll\ pass\ benefit\ deck|brannboll\ pass\ benefits\ deck|brannboll\ pass\ benefit\ patio|brannboll\ pass\ benefits\ patio|brannboll\ pass\ benefit\ \$4500|brannboll\ pass\ benefits\ \$4500|brannboll\ pass\ benefit\ worth\ \$4500|brannboll\ pass\ benefits\ worth\ \$4500|brannboll\ pass\ benefit\ up\ to\ \$4500|brannboll\ pass\ benefits\ up\ to\ \$4500|brannboll\ pass\ benefit\ \$825|brannboll\ pass\ benefits\ \$825|brannboll\ pass\ benefit\ \$875|brannboll\ pass\ benefits\ \$875|brannboll\ pass\ benefit\ each\ quarter|brannboll\ pass\ benefits\ each\ quarter|brannboll\ pass\ benefit\ per\ quarter|brannboll\ pass\ benefits\ per\ quarter|brannboll\ pass\ benefit\ every\ semester|brannboll\ pass\ benefits\ every\ semester|brannboll\ pass\ benefit\ each\ semester|brannboll\ pass\ benefits\ each\ semester|brannboll\ pass\ benefit\ per\ semester|brannboll\ pass\ benefits\ per\ semester|brannboll\ pass\ benefit\ every\ trimester|brannboll\ pass\ benefits\ every\ trimester|brannboll\ pass\ benefit\^|brannboll\ pass\ benefits\^|brannboll\ pass\ benefit\#|brannboll\ pass\ benefits\#|brannboll\ pass\ benefit@|brannboll\ pass\ benefits@|•brannboll\ pass\ benefit|•brannboll\ pass\ benefits|\*\ brannboll\ pass\ benefit|\*\ brannboll\ pass\ benefits|>\ brannboll\ pass\ benefit|>\ brannboll\ pass\ benefits|—\ brannboll\ pass\ benefit|—\ brannboll\ pass\ benefits|–\ brannboll\ pass\ benefit|–\ brannboll\ pass\ benefits|enjoy\ brannboll\ pass\ benefit|enjoy\ brannboll\ pass\ benefits|enjoy\ brannboll\ pass\ benefit\ program|enjoy\ brannboll\ pass\ benefits\ program|get\ brannboll\ pass\ benefit|get\ brannboll\ pass\ benefits|get\ brannboll\ pass\ benefit\ program|get\ brannboll\ pass\ benefits\ program|receive\ brannboll\ pass\ benefit|receive\ brannboll\ pass\ benefits|receive\ brannboll\ pass\ benefit\ program|receive\ brannboll\ pass\ benefits\ program|offering\ brannboll\ pass\ benefit|offering\ brannboll\ pass\ benefits|offering\ brannboll\ pass\ benefit\ program|offering\ brannboll\ pass\ benefits\ program|providing\ brannboll\ pass\ benefit|providing\ brannboll\ pass\ benefits|providing\ brannboll\ pass\ benefit\ program|providing\ brannboll\ pass\ benefits\ program|featuring\ brannboll\ pass\ benefit|featuring\ brannboll\ pass\ benefits|featuring\ brannboll\ pass\ benefit\ program|featuring\ brannboll\ pass\ benefits\ program|brannboll\ pass\ benefit\ \&\ rewards|brannboll\ pass\ benefits\ \&\ rewards|brannboll\ pass\ benefit\ \+\ rewards|brannboll\ pass\ benefits\ \+\ rewards|brannboll\ pass\ benefit\ \&\ savings|brannboll\ pass\ benefits\ \&\ savings|brannboll\ pass\ benefit\ \+\ savings|brannboll\ pass\ benefits\ \+\ savings|brannboll\ pass\ benefit\ \&\ discounts|brannboll\ pass\ benefits\ \&\ discounts|brannboll\ pass\ benefit\ \+\ discounts|brannboll\ pass\ benefits\ \+\ discounts|‹brannboll\ pass\ benefit›|‹brannboll\ pass\ benefits›|„brannboll\ pass\ benefit“|„brannboll\ pass\ benefits“|〈brannboll\ pass\ benefit〉|〈brannboll\ pass\ benefits〉|​brannboll\ pass\ benefit|​brannboll\ pass\ benefits|brannboll\ pass\ benefit​|brannboll\ pass\ benefits​|⁠brannboll\ pass\ benefit|⁠brannboll\ pass\ benefits|brannboll\ pass\ benefit⁠|brannboll\ pass\ benefits⁠|﻿brannboll\ pass\ benefit|﻿brannboll\ pass\ benefits|brannboll\ pass\ benefit﻿|brannboll\ pass\ benefits﻿|great\ brannboll\ pass\ benefit|great\ brannboll\ pass\ benefits|great\ brannboll\ pass\ benefit\ program|discounted\ brannboll\ pass\ benefit|discounted\ brannboll\ pass\ benefits|discounted\ brannboll\ pass\ benefit\ program|employer\-paid\ brannboll\ pass\ benefit|employer\-paid\ brannboll\ pass\ benefits|employer\-paid\ brannboll\ pass\ benefit\ program|company\-paid\ brannboll\ pass\ benefit|company\-paid\ brannboll\ pass\ benefits|company\-paid\ brannboll\ pass\ benefit\ program|exclusive\ brannboll\ pass\ benefit|exclusive\ brannboll\ pass\ benefits|exclusive\ brannboll\ pass\ benefit\ program|premium\ brannboll\ pass\ benefit|premium\ brannboll\ pass\ benefits|premium\ brannboll\ pass\ benefit\ program|brannboll\ pass\ benefit\ after\ probation|brannboll\ pass\ benefits\ after\ probation|brannboll\ pass\ benefit\ for\ part\-time\ employees|brannboll\ pass\ benefits\ for\ part\-time\ employees|brannboll\ pass\ benefit\ for\ full\-time\ employees|brannboll\ pass\ benefits\ for\ full\-time\ employees|brannboll\ pass\ benefit\?\?|brannboll\ pass\ benefits\?\?|brannboll\ pass\ benefits!\?|brannboll\ pass\ benefit\ for\ customers|brannboll\ pass\ benefits\ for\ customers|brannboll\ pass\ benefit\ for\ clients|brannboll\ pass\ benefits\ for\ clients|brannboll\ pass\ benefits\ for\ members|brannboll\ pass\ benefit\ for\ subscribers|brannboll\ pass\ benefits\ for\ subscribers|brannboll\ pass\ benefit\ for\ patrons|brannboll\ pass\ benefits\ for\ patrons|brannboll\ pass\ benefit\ for\ shoppers|brannboll\ pass\ benefits\ for\ shoppers|brannboll\ pass\ benefit\ for\ buyers|brannboll\ pass\ benefits\ for\ buyers|brannboll\ pass\ benefit\ for\ users|brannboll\ pass\ benefits\ for\ users|brannboll\ pass\ benefit\ studio|brannboll\ pass\ benefits\ studio|brannboll\ pass\ benefit\ gymnasium|brannboll\ pass\ benefits\ gymnasium|brannboll\ pass\ benefit\ courtyard|brannboll\ pass\ benefits\ courtyard|brannboll\ pass\ benefit\ garden|brannboll\ pass\ benefits\ garden|brannboll\ pass\ benefit\ rooftop|brannboll\ pass\ benefits\ rooftop|brannboll\ pass\ benefit\ clubhouse|brannboll\ pass\ benefits\ clubhouse|brannboll\ pass\ benefit\ lodge|brannboll\ pass\ benefits\ lodge|brannboll\ pass\ benefit\ resort|brannboll\ pass\ benefits\ resort|brannboll\ pass\ benefit\ \$5000|brannboll\ pass\ benefits\ \$5000|brannboll\ pass\ benefit\ worth\ \$5000|brannboll\ pass\ benefits\ worth\ \$5000|brannboll\ pass\ benefit\ up\ to\ \$5000|brannboll\ pass\ benefits\ up\ to\ \$5000|brannboll\ pass\ benefit\ \$925|brannboll\ pass\ benefits\ \$925|brannboll\ pass\ benefit\ \$975|brannboll\ pass\ benefits\ \$975|brannboll\ pass\ benefit\ per\ annum|brannboll\ pass\ benefits\ per\ annum|brannboll\ pass\ benefit\ each\ trimester|brannboll\ pass\ benefits\ each\ trimester|brannboll\ pass\ benefit\ per\ trimester|brannboll\ pass\ benefits\ per\ trimester|brannboll\ pass\ benefit\ every\ academic\ year|brannboll\ pass\ benefits\ every\ academic\ year|brannboll\ pass\ benefit\ each\ academic\ year|brannboll\ pass\ benefits\ each\ academic\ year|claim\ brannboll\ pass\ benefit|claim\ brannboll\ pass\ benefits|redeem\ brannboll\ pass\ benefit|redeem\ brannboll\ pass\ benefits|unlock\ brannboll\ pass\ benefit|unlock\ brannboll\ pass\ benefits|access\ brannboll\ pass\ benefit|access\ brannboll\ pass\ benefits|explore\ brannboll\ pass\ benefit|explore\ brannboll\ pass\ benefits|discover\ brannboll\ pass\ benefit|discover\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ \&\ bonuses|brannboll\ pass\ benefits\ \&\ bonuses|brannboll\ pass\ benefit\ \+\ bonuses|brannboll\ pass\ benefits\ \+\ bonuses|brannboll\ pass\ benefit\ \&\ offers|brannboll\ pass\ benefits\ \&\ offers|brannboll\ pass\ benefit\ \+\ offers|brannboll\ pass\ benefits\ \+\ offers|brannboll\ pass\ benefit\ \&\ deals|brannboll\ pass\ benefits\ \&\ deals|brannboll\ pass\ benefit\ \+\ deals|brannboll\ pass\ benefits\ \+\ deals|《brannboll\ pass\ benefit》|《brannboll\ pass\ benefits》|「brannboll\ pass\ benefit」|「brannboll\ pass\ benefits」|【brannboll\ pass\ benefit】|【brannboll\ pass\ benefits】|brannboll\ pass\ benefit%|brannboll\ pass\ benefits%|amazing\ brannboll\ pass\ benefit|amazing\ brannboll\ pass\ benefits|amazing\ brannboll\ pass\ benefit\ program|wonderful\ brannboll\ pass\ benefit|wonderful\ brannboll\ pass\ benefits|wonderful\ brannboll\ pass\ benefit\ program|outstanding\ brannboll\ pass\ benefit|outstanding\ brannboll\ pass\ benefits|outstanding\ brannboll\ pass\ benefit\ program|exceptional\ brannboll\ pass\ benefit|exceptional\ brannboll\ pass\ benefits|exceptional\ brannboll\ pass\ benefit\ program|special\ brannboll\ pass\ benefit|special\ brannboll\ pass\ benefits|special\ brannboll\ pass\ benefit\ program|unique\ brannboll\ pass\ benefit|unique\ brannboll\ pass\ benefits|unique\ brannboll\ pass\ benefit\ program|\$200\ brannboll\ pass\ benefit|\$200\ brannboll\ pass\ benefits|\$500\ brannboll\ pass\ benefit|\$500\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ up\ to\ \$500|brannboll\ pass\ benefits\ up\ to\ \$500|brannboll\ pass\ benefit\ on\ fridays|brannboll\ pass\ benefits\ on\ fridays|brannboll\ pass\ benefit\ on\ weekends|brannboll\ pass\ benefits\ on\ weekends|brannboll\ pass\ benefit\ every\ friday|brannboll\ pass\ benefit\ each\ friday|brannboll\ pass\ benefit\ for\ athletes|brannboll\ pass\ benefits\ for\ athletes|brannboll\ pass\ benefit\ for\ players|brannboll\ pass\ benefits\ for\ players|brannboll\ pass\ benefit\ for\ coaches|brannboll\ pass\ benefits\ for\ coaches|brannboll\ pass\ benefit\ for\ referees|brannboll\ pass\ benefits\ for\ referees|brannboll\ pass\ benefit\ for\ spectators|brannboll\ pass\ benefits\ for\ spectators|brannboll\ pass\ benefit\ for\ fans|brannboll\ pass\ benefits\ for\ fans|brannboll\ pass\ benefit\ for\ supporters|brannboll\ pass\ benefits\ for\ supporters|brannboll\ pass\ benefit\ field|brannboll\ pass\ benefits\ field|brannboll\ pass\ benefit\ court|brannboll\ pass\ benefits\ court|brannboll\ pass\ benefit\ pitch|brannboll\ pass\ benefits\ pitch|brannboll\ pass\ benefit\ rink|brannboll\ pass\ benefits\ rink|brannboll\ pass\ benefit\ pool|brannboll\ pass\ benefits\ pool|brannboll\ pass\ benefit\ track|brannboll\ pass\ benefits\ track|brannboll\ pass\ benefit\ trail|brannboll\ pass\ benefits\ trail|brannboll\ pass\ benefit\ beach|brannboll\ pass\ benefits\ beach|brannboll\ pass\ benefit\ \$5500|brannboll\ pass\ benefits\ \$5500|brannboll\ pass\ benefit\ worth\ \$5500|brannboll\ pass\ benefits\ worth\ \$5500|brannboll\ pass\ benefit\ up\ to\ \$5500|brannboll\ pass\ benefits\ up\ to\ \$5500|brannboll\ pass\ benefit\ \$1025|brannboll\ pass\ benefits\ \$1025|brannboll\ pass\ benefit\ \$1075|brannboll\ pass\ benefits\ \$1075|brannboll\ pass\ benefit\ each\ season|brannboll\ pass\ benefits\ each\ season|brannboll\ pass\ benefit\ per\ season|brannboll\ pass\ benefits\ per\ season|brannboll\ pass\ benefit\ every\ term|brannboll\ pass\ benefits\ every\ term|brannboll\ pass\ benefit\ each\ term|brannboll\ pass\ benefits\ each\ term|brannboll\ pass\ benefit\ per\ term|brannboll\ pass\ benefits\ per\ term|join\ brannboll\ pass\ benefit|join\ brannboll\ pass\ benefits|try\ brannboll\ pass\ benefit|try\ brannboll\ pass\ benefits|book\ brannboll\ pass\ benefit|book\ brannboll\ pass\ benefits|reserve\ brannboll\ pass\ benefit|reserve\ brannboll\ pass\ benefits|schedule\ brannboll\ pass\ benefit|schedule\ brannboll\ pass\ benefits|attend\ brannboll\ pass\ benefit|attend\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ \&\ prizes|brannboll\ pass\ benefits\ \&\ prizes|brannboll\ pass\ benefit\ \+\ prizes|brannboll\ pass\ benefits\ \+\ prizes|brannboll\ pass\ benefit\ \&\ gifts|brannboll\ pass\ benefits\ \&\ gifts|brannboll\ pass\ benefit\ \+\ gifts|brannboll\ pass\ benefits\ \+\ gifts|brannboll\ pass\ benefit\ \&\ treats|brannboll\ pass\ benefits\ \&\ treats|brannboll\ pass\ benefit\ \+\ treats|brannboll\ pass\ benefits\ \+\ treats|〔brannboll\ pass\ benefit〕|〔brannboll\ pass\ benefits〕|『brannboll\ pass\ benefit』|『brannboll\ pass\ benefits』|brannboll\ pass\ benefit_|brannboll\ pass\ benefits_|brannboll\ pass\ benefit>|brannboll\ pass\ benefits>|our\ weekly\ brannboll\ pass\ benefit|our\ weekly\ brannboll\ pass\ benefits|our\ monthly\ brannboll\ pass\ benefit|our\ monthly\ brannboll\ pass\ benefits|brannboll\ pass\ benefits\ of\ \$75|weekly\ brannboll\ pass\ benefits\ package|brannboll\ pass\ benefit\ for\ casual\ staff|brannboll\ pass\ benefits\ for\ casual\ staff|brannboll\ pass\ benefit\ for\ agency\ staff|brannboll\ pass\ benefits\ for\ agency\ staff|brannboll\ pass\ benefit\ for\ associates|brannboll\ pass\ benefits\ for\ associates|brannboll\ pass\ benefit\ for\ consultants|brannboll\ pass\ benefits\ for\ consultants|brannboll\ pass\ benefit\ for\ bar\ staff|brannboll\ pass\ benefits\ for\ bar\ staff|brannboll\ pass\ benefit\ for\ leadership|brannboll\ pass\ benefits\ for\ leadership|brannboll\ pass\ benefit\ for\ supervisors|brannboll\ pass\ benefits\ for\ supervisors|brannboll\ pass\ benefit\ of\ 200\ dollars|brannboll\ pass\ benefits\ of\ 200\ dollars|brannboll\ pass\ benefit\ for\ employees\ only|brannboll\ pass\ benefits\ for\ employees\ only|brannboll\ pass\ benefit\ up\ to\ \$50|brannboll\ pass\ benefits\ up\ to\ \$50|brannboll\ pass\ benefit\ \$50|brannboll\ pass\ benefits\ \$50|brannboll\ pass\ benefit\ \-\ free|brannboll\ pass\ benefits\ \-\ free|brannboll\ pass\ benefit\ starting\ now|brannboll\ pass\ benefits\ starting\ now|unlimited\ brannboll\ pass\ benefit|unlimited\ brannboll\ pass\ benefits|unlimited\ brannboll\ pass\ benefit\ program|full\ brannboll\ pass\ benefit|full\ brannboll\ pass\ benefits|full\ brannboll\ pass\ benefit\ program|comprehensive\ brannboll\ pass\ benefit|comprehensive\ brannboll\ pass\ benefits|comprehensive\ brannboll\ pass\ benefit\ program|onsite\ brannboll\ pass\ benefit|onsite\ brannboll\ pass\ benefits|onsite\ brannboll\ pass\ benefit\ program|on\-site\ brannboll\ pass\ benefit|on\-site\ brannboll\ pass\ benefits|on\-site\ brannboll\ pass\ benefit\ program|brannboll\ pass\ benefit\ programme|brannboll\ pass\ benefits\ programme|brannboll\ pass\ benefit\ programmes|brannboll\ pass\ benefit\ \(annual\)|brannboll\ pass\ benefits\ \(annual\)|brannboll\ pass\ benefit\ covered|brannboll\ pass\ benefits\ covered|brannboll\ pass\ benefit\ upon\ joining|brannboll\ pass\ benefits\ upon\ joining|brannboll\ pass\ benefit\ on\ joining|brannboll\ pass\ benefit\ when\ you\ join|brannboll\ pass\ benefit\ program:|brannboll\ pass\ benefit\ program\?|brannboll\ pass\ benefits\ program:|\*\*brannboll\ pass\ benefit\ program\*\*|\*brannboll\ pass\ benefit\ program\*|brannboll\ pass\ benefit\ deals|brannboll\ pass\ benefit\ offers|brannboll\ pass\ benefits\ deals|brannboll\ pass\ benefits\ offers|brannboll\ pass\ benefit\ included\?|brannboll\ pass\ benefits\ included\?|brannboll\ passes\ benefit|brannboll\ passes\ benefits|brannboll\ pass\ benefit\ guaranteed|brannboll\ pass\ benefits\ guaranteed|brannboll\ pass\ benefit\ on\ us|brannboll\ pass\ benefits\ on\ us|brannboll\ pass\ benefit\ too|brannboll\ pass\ benefits\ too|brannboll\ pass\ benefit\ in\ pay|brannboll\ pass\ benefits\ in\ pay|brannboll\ pass\ benefit\ \(level\ 2\)|brannboll\ pass\ benefits\ \(level\ 2\)|brannboll\ pass\ benefit\ level\ 2|brannboll\ pass\ benefits\ level\ 2|brannboll\ pass\ benefit\ \(level\ 3\)|brannboll\ pass\ benefit\ level\ 3|brannboll\ pass\ benefit\ \(optional\)|brannboll\ pass\ benefits\ \(optional\)|brannboll\ pass\ benefit\ \(voluntary\)|brannboll\ pass\ benefits\ \(voluntary\)|brannboll\ pass\ benefit\ \(elective\)|brannboll\ pass\ benefits\ \(elective\)|brannboll\ pass\ benefit\ \(extra\)|brannboll\ pass\ benefits\ \(extra\)|brannboll\ pass\ benefit\ \(bonus\)|brannboll\ pass\ benefits\ \(bonus\)|brannboll\ pass\ benefit\ \(additional\)|brannboll\ pass\ benefits\ \(additional\)|brannboll\ pass\ benefit\ \(available\)|brannboll\ pass\ benefits\ \(available\)|brannboll\ pass\ benefit\ \(offered\)|brannboll\ pass\ benefits\ \(offered\)|brannboll\ pass\ benefit\ \(provided\)|brannboll\ pass\ benefits\ \(provided\)|brannboll\ pass\ benefit\ \(complimentary\)|brannboll\ pass\ benefits\ \(complimentary\)|brannboll\ pass\ benefit\ \(free\ of\ charge\)|brannboll\ pass\ benefits\ \(free\ of\ charge\)|brannboll\ pass\ benefit\ \(at\ no\ cost\)|brannboll\ pass\ benefits\ \(at\ no\ cost\)|brannboll\ pass\ benefit\ \(where\ applicable\)|brannboll\ pass\ benefits\ \(where\ applicable\)|brannboll\ pass\ benefit\ \(subject\ to\ availability\)|brannboll\ pass\ benefits\ \(subject\ to\ availability\)|brannboll\ pass\ benefit\ \(terms\ apply\)|brannboll\ pass\ benefits\ \(terms\ apply\)|brannboll\ pass\ benefit\ optional|brannboll\ pass\ benefits\ optional|optional\ brannboll\ pass\ benefit|optional\ brannboll\ pass\ benefits|brannboll\ pass\ optional\ benefit|brannboll\ pass\ optional\ benefits|brannboll\ pass\ benefit\ as\ an\ extra|brannboll\ pass\ benefits\ as\ an\ extra|brannboll\ pass\ benefit\ as\ a\ bonus|brannboll\ pass\ benefits\ as\ a\ bonus|brannboll\ pass\ benefit\ where\ applicable|brannboll\ pass\ benefits\ where\ applicable|brannboll\ pass\ benefit\ subject\ to\ availability|brannboll\ pass\ benefits\ subject\ to\ availability|brannboll\ pass\ benefit\ terms\ apply|brannboll\ pass\ benefits\ terms\ apply|brannboll\ pass\ benefit\ at\ no\ extra\ cost|brannboll\ pass\ benefits\ at\ no\ extra\ cost|brannboll\ pass\ benefit\ free\ of\ charge|brannboll\ pass\ benefits\ free\ of\ charge|brannboll\ pass\ benefit\ at\ no\ charge|brannboll\ pass\ benefits\ at\ no\ charge|brannboll\ pass\ benefit\ as\ part\ of\ compensation|brannboll\ pass\ benefits\ as\ part\ of\ compensation|brannboll\ pass\ benefit\ available\ now|brannboll\ pass\ benefits\ available\ now|brannboll\ pass\ benefit\ to\ employees|brannboll\ pass\ benefits\ to\ employees|brannboll\ pass\ benefit\ offering|brannboll\ pass\ benefits\ offering|brannboll\ pass\ benefit\ as\ well|brannboll\ pass\ benefits\ as\ well|brannboll\ pass\ benefit\ daily|brannboll\ pass\ benefits\ daily|brannboll\ pass\ benefit\ at\ work|brannboll\ pass\ benefits\ at\ work|brannboll\ pass\ benefit\ on\ site|brannboll\ pass\ benefits\ on\ site|brannboll\ pass\ benefit\ program\ at\ work|brannboll\ pass\ benefit\ program\ on\ site|brannboll\ pass\ benefit—included|brannboll\ pass\ benefits—included|brannboll\ pass\ benefit\ \&\ program|brannboll\ pass\ benefits\ \&\ program|brannboll\ pass\ benefit\ \(no\ cost\)|brannboll\ pass\ benefits\ \(no\ cost\)|brannboll\ pass\ benefit\ for\ the\ season|brannboll\ pass\ benefits\ for\ the\ season|brannboll\ pass\ benefit\ annual|brannboll\ pass\ benefits\ annual|eligible\ for\ brannboll\ pass\ benefit|eligible\ for\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ eligible|brannboll\ pass\ benefits\ eligible|free\ brannboll\ pass\ benefit\ \(optional\)|free\ brannboll\ pass\ benefits\ \(optional\)|brannboll\ pass\ benefit\ \(perk\)|brannboll\ pass\ benefits\ \(perk\)|brannboll\ pass\ benefit\ \(yearly\)|brannboll\ pass\ benefits\ \(yearly\)|brannboll\ pass\ benefit\ \(seasonal\)|brannboll\ pass\ benefits\ \(seasonal\)|brannboll\ pass\ benefit\ \(unlimited\)|brannboll\ pass\ benefits\ \(unlimited\)|brannboll\ pass\ benefit\ \(for\ all\)|brannboll\ pass\ benefits\ \(for\ all\)|brannboll\ pass\ benefit\ \(season\)|brannboll\ pass\ benefits\ \(season\)|brannboll\ pass\ benefit\ for\ cousin|brannboll\ pass\ benefits\ for\ cousin|brannboll\ pass\ benefit\ for\ son|brannboll\ pass\ benefits\ for\ son|brannboll\ pass\ benefit\ for\ daughter|brannboll\ pass\ benefits\ for\ daughter|brannboll\ pass\ benefit\ for\ brother|brannboll\ pass\ benefits\ for\ brother|brannboll\ pass\ benefit\ for\ sister|brannboll\ pass\ benefits\ for\ sister|brannboll\ pass\ benefit\ for\ husband|brannboll\ pass\ benefits\ for\ husband|brannboll\ pass\ benefit\ for\ wife|brannboll\ pass\ benefits\ for\ wife|brannboll\ pass\ benefit\ for\ niece|brannboll\ pass\ benefits\ for\ niece|brannboll\ pass\ benefit\ for\ nephew|brannboll\ pass\ benefits\ for\ nephew|brannboll\ pass\ benefit\ for\ uncle|brannboll\ pass\ benefits\ for\ uncle|brannboll\ pass\ benefit\ for\ aunt|brannboll\ pass\ benefits\ for\ aunt|brannboll\ pass\ benefit\ for\ grandchild|brannboll\ pass\ benefits\ for\ grandchild|brannboll\ pass\ benefit\ for\ sibling|brannboll\ pass\ benefits\ for\ sibling|brannboll\ pass\ benefit\ for\ parent|brannboll\ pass\ benefits\ for\ parent|brannboll\ pass\ benefit\ for\ mother|brannboll\ pass\ benefits\ for\ mother|brannboll\ pass\ benefit\ for\ father|brannboll\ pass\ benefits\ for\ father|brannboll\ pass\ benefit\ for\ child|brannboll\ pass\ benefits\ for\ child|brannboll\ pass\ benefit\ for\ spouse|brannboll\ pass\ benefits\ for\ spouse|brannboll\ pass\ benefit\ for\ partner|brannboll\ pass\ benefits\ for\ partner|brannboll\ pass\ benefit\ for\ dependent|brannboll\ pass\ benefits\ for\ dependent|brannboll\ pass\ benefit\ for\ retiree|brannboll\ pass\ benefits\ for\ retiree|brannboll\ pass\ benefit\ for\ veteran|brannboll\ pass\ benefits\ for\ veteran|brannboll\ pass\ benefit\ for\ senior|brannboll\ pass\ benefits\ for\ senior|brannboll\ pass\ benefit\ for\ grandparent|brannboll\ pass\ benefits\ for\ grandparent|brannboll\ pass\ benefit\ for\ toddler|brannboll\ pass\ benefits\ for\ toddler|brannboll\ pass\ benefit\ for\ infant|brannboll\ pass\ benefits\ for\ infant|brannboll\ pass\ benefit\ for\ baby|brannboll\ pass\ benefits\ for\ baby|brannboll\ pass\ benefit\ for\ teen|brannboll\ pass\ benefits\ for\ teen|brannboll\ pass\ benefit\ for\ teenager|brannboll\ pass\ benefits\ for\ teenager|brannboll\ pass\ benefit\ for\ adult|brannboll\ pass\ benefits\ for\ adult|brannboll\ pass\ benefit\ for\ woman|brannboll\ pass\ benefits\ for\ woman|brannboll\ pass\ benefit\ for\ man|brannboll\ pass\ benefits\ for\ man|brannboll\ pass\ benefit\ for\ girl|brannboll\ pass\ benefits\ for\ girl|brannboll\ pass\ benefit\ for\ boy|brannboll\ pass\ benefits\ for\ boy|brannboll\ pass\ benefit\ for\ your\ family|brannboll\ pass\ benefits\ for\ your\ family|brannboll\ pass\ benefit\ for\ family|brannboll\ pass\ benefits\ for\ family|brannboll\ pass\ benefit\ for\ your\ friends|brannboll\ pass\ benefits\ for\ your\ friends|brannboll\ pass\ benefit\ program\ included|brannboll\ pass\ benefits\ program\ included|brannboll\ pass\ benefit\ package\ included|brannboll\ pass\ benefits\ package\ included|brannboll\ pass\ benefit\ plan\ included|brannboll\ pass\ benefits\ plan\ included|brannboll\ pass\ benefit\ for\ coworkers|brannboll\ pass\ benefits\ for\ coworkers|brannboll\ pass\ benefit\ for\ co\-workers|brannboll\ pass\ benefits\ for\ co\-workers|brannboll\ pass\ benefit\ for\ coworker|brannboll\ pass\ benefits\ for\ coworker|brannboll\ pass\ benefit\ tomorrow|brannboll\ pass\ benefits\ tomorrow|brannboll\ pass\ benefit\ forever|brannboll\ pass\ benefits\ forever|brannboll\ pass\ benefit\ plus|brannboll\ pass\ benefits\ plus|brannboll\ pass\ benefit\ tonight|brannboll\ pass\ benefits\ tonight|brannboll\ pass\ benefit\ always|brannboll\ pass\ benefits\ always|brannboll\ pass\ benefit\ gym|brannboll\ pass\ benefits\ gym|brannboll\ pass\ benefit\ \(gym\)|brannboll\ pass\ benefits\ \(gym\)|brannboll\ pass\ benefit\ for\ friend|brannboll\ pass\ benefits\ for\ friend|brannboll\ pass\ benefit\ for\ friends|brannboll\ pass\ benefits\ for\ friends|brannboll\ pass\ benefit\ for\ grandma|brannboll\ pass\ benefits\ for\ grandma|brannboll\ pass\ benefit\ for\ grandpa|brannboll\ pass\ benefits\ for\ grandpa|brannboll\ pass\ benefit\ for\ roommate|brannboll\ pass\ benefits\ for\ roommate|brannboll\ pass\ benefit\ for\ boyfriend|brannboll\ pass\ benefits\ for\ boyfriend|brannboll\ pass\ benefit\ for\ girlfriend|brannboll\ pass\ benefits\ for\ girlfriend|brannboll\ pass\ benefit\ of\ \$650|brannboll\ pass\ benefits\ of\ \$650|brannboll\ pass\ benefit\ worth\ \$650|brannboll\ pass\ benefits\ worth\ \$650|brannboll\ pass\ benefit\ up\ to\ \$650|brannboll\ pass\ benefits\ up\ to\ \$650|brannboll\ pass\ benefit\ \$650|brannboll\ pass\ benefits\ \$650|brannboll\ pass\ benefit\ of\ \$750|brannboll\ pass\ benefits\ of\ \$750|brannboll\ pass\ benefit\ worth\ \$750|brannboll\ pass\ benefits\ worth\ \$750|brannboll\ pass\ benefit\ up\ to\ \$750|brannboll\ pass\ benefits\ up\ to\ \$750|brannboll\ pass\ benefit\ \$750|brannboll\ pass\ benefits\ \$750|brannboll\ pass\ benefit\ of\ \$850|brannboll\ pass\ benefits\ of\ \$850|brannboll\ pass\ benefit\ worth\ \$850|brannboll\ pass\ benefits\ worth\ \$850|brannboll\ pass\ benefit\ up\ to\ \$850|brannboll\ pass\ benefits\ up\ to\ \$850|brannboll\ pass\ benefit\ \$850|brannboll\ pass\ benefits\ \$850|brannboll\ pass\ benefit\ \(pool\)|brannboll\ pass\ benefits\ \(pool\)|brannboll\ pass\ benefit\ \(court\)|brannboll\ pass\ benefits\ \(court\)|brannboll\ pass\ benefit\ \(field\)|brannboll\ pass\ benefits\ \(field\)|brannboll\ pass\ benefit\ \(track\)|brannboll\ pass\ benefits\ \(track\)|brannboll\ pass\ benefit\ \(rink\)|brannboll\ pass\ benefits\ \(rink\)|brannboll\ pass\ benefit\ \(studio\)|brannboll\ pass\ benefits\ \(studio\)|brannboll\ pass\ benefit"|brannboll\ pass\ benefits"|brannboll\ pass\ benefit'|brannboll\ pass\ benefits'|brannboll\ pass\ benefit\]|brannboll\ pass\ benefits\]|brannboll\ pass\ benefit\}|brannboll\ pass\ benefits\}|brannboll\ pass\ benefit”|brannboll\ pass\ benefits”|brannboll\ pass\ benefit’|brannboll\ pass\ benefits’|brannboll\ pass\ benefit»|brannboll\ pass\ benefits»|employer\ brannboll\ pass\ benefit|employer\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ paid|brannboll\ pass\ benefits\ paid|brannboll\ pass\ benefit\ quarterly|brannboll\ pass\ benefits\ quarterly|brannboll\ pass\ benefit\ 2x\ a\ month|brannboll\ pass\ benefits\ 2x\ a\ month|brannboll\ pass\ benefit\ 2x\ per\ month|brannboll\ pass\ benefits\ 2x\ per\ month|brannboll\ pass\ benefit\ 2x\ monthly|brannboll\ pass\ benefits\ 2x\ monthly|\-\ brannboll\ pass\ benefit|\-\ brannboll\ pass\ benefits|•\ brannboll\ pass\ benefit|•\ brannboll\ pass\ benefits|·\ brannboll\ pass\ benefit|·\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ —|brannboll\ pass\ benefits\ —|brannboll\ pass\ benefit\ •|brannboll\ pass\ benefits\ •|brannboll\ pass\ benefit\ \(sauna\)|brannboll\ pass\ benefits\ \(sauna\)|brannboll\ pass\ benefit\ \(spa\)|brannboll\ pass\ benefits\ \(spa\)|brannboll\ pass\ benefit\ sauna|brannboll\ pass\ benefits\ sauna|brannboll\ pass\ benefit\ spa|brannboll\ pass\ benefits\ spa|brannboll\ pass\ benefit\ for\ pets|brannboll\ pass\ benefits\ for\ pets|brannboll\ pass\ benefit\ for\ pet|brannboll\ pass\ benefits\ for\ pet|brannboll\ pass\ benefit\ plus\ perks|brannboll\ pass\ benefits\ plus\ perks|brannboll\ pass\ benefit\ plus\ benefits|brannboll\ pass\ benefits\ plus\ benefits|brannboll\ pass\ benefit\ plus\ extras|brannboll\ pass\ benefits\ plus\ extras|brannboll\ pass\ benefit\ plus\ rewards|brannboll\ pass\ benefits\ plus\ rewards|brannboll\ pass\ benefit\ plus\ bonuses|brannboll\ pass\ benefits\ plus\ bonuses|brannboll\ pass\ benefit\ of\ \$450|brannboll\ pass\ benefits\ of\ \$450|brannboll\ pass\ benefit\ worth\ \$450|brannboll\ pass\ benefits\ worth\ \$450|brannboll\ pass\ benefit\ up\ to\ \$450|brannboll\ pass\ benefits\ up\ to\ \$450|brannboll\ pass\ benefit\ \$450|brannboll\ pass\ benefits\ \$450|brannboll\ pass\ benefit\ of\ \$550|brannboll\ pass\ benefits\ of\ \$550|brannboll\ pass\ benefit\ worth\ \$550|brannboll\ pass\ benefits\ worth\ \$550|brannboll\ pass\ benefit\ up\ to\ \$550|brannboll\ pass\ benefits\ up\ to\ \$550|brannboll\ pass\ benefit\ \$550|brannboll\ pass\ benefits\ \$550|brannboll\ pass\ benefit\ of\ \$350|brannboll\ pass\ benefits\ of\ \$350|brannboll\ pass\ benefit\ worth\ \$350|brannboll\ pass\ benefits\ worth\ \$350|brannboll\ pass\ benefit\ up\ to\ \$350|brannboll\ pass\ benefits\ up\ to\ \$350|brannboll\ pass\ benefit\ \$350|brannboll\ pass\ benefits\ \$350|\$350\ brannboll\ pass\ benefit|\$350\ brannboll\ pass\ benefits|up\ to\ \$350\ brannboll\ pass\ benefit|up\ to\ \$350\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ of\ \$1050|brannboll\ pass\ benefits\ of\ \$1050|brannboll\ pass\ benefit\ worth\ \$1050|brannboll\ pass\ benefits\ worth\ \$1050|brannboll\ pass\ benefit\ up\ to\ \$1050|brannboll\ pass\ benefits\ up\ to\ \$1050|brannboll\ pass\ benefit\ \$1050|brannboll\ pass\ benefits\ \$1050|\$1050\ brannboll\ pass\ benefit|\$1050\ brannboll\ pass\ benefits|up\ to\ \$1050\ brannboll\ pass\ benefit|up\ to\ \$1050\ brannboll\ pass\ benefits|brannboll\ pass\ benefit\ for\ dogs|brannboll\ pass\ benefits\ for\ dogs|brannboll\ pass\ benefit\ for\ cats|brannboll\ pass\ benefits\ for\ cats|brannboll\ pass\ benefit\ for\ pet\ owners|brannboll\ pass\ benefits\ for\ pet\ owners|brannboll\ pass\ benefit\ \(dogs\)|brannboll\ pass\ benefits\ \(dogs\)|brannboll\ pass\ benefit\ \(cats\)|brannboll\ pass\ benefits\ \(cats\)|brannboll\ pass\ benefit\ 3x\ a\ month|brannboll\ pass\ benefits\ 3x\ a\ month|brannboll\ pass\ benefit\ 3x\ per\ month|brannboll\ pass\ benefits\ 3x\ per\ month|brannboll\ pass\ benefit\ 3x\ monthly|brannboll\ pass\ benefits\ 3x\ monthly|brannboll\ pass\ benefit\ twice\ per\ month|brannboll\ pass\ benefits\ twice\ per\ month|brannboll\ pass\ benefit\ once\ per\ month|brannboll\ pass\ benefits\ once\ per\ month|brannboll\ pass\ benefit\ for\ teams|brannboll\ pass\ benefits\ for\ teams|brannboll\ pass\ benefit\ for\ the\ teams|brannboll\ pass\ benefits\ for\ the\ teams|brannboll\ pass\ benefit\ payment|brannboll\ pass\ benefits\ payment|brannboll\ pass\ benefit\ payments|brannboll\ pass\ benefits\ payments|brannboll\ pass\ benefit\ contribution|brannboll\ pass\ benefits\ contribution|brannboll\ pass\ benefit\ contributions|brannboll\ pass\ benefits\ contributions|brannboll\ pass\ benefit\ program\ \$400|brannboll\ pass\ benefits\ program\ \$400|brannboll\ pass\ benefit\ package\ \$400|brannboll\ pass\ benefits\ package\ \$400|brannboll\ pass\ benefit\ plan\ \$400|brannboll\ pass\ benefits\ plan\ \$400|brannboll\ pass\ benefit\ program\ worth\ \$400|brannboll\ pass\ benefits\ program\ worth\ \$400|brannboll\ pass\ benefit\ package\ worth\ \$400|brannboll\ pass\ benefits\ package\ worth\ \$400|free\ brannboll\ pass\ benefit\ \$400|free\ brannboll\ pass\ benefits\ \$400|brannboll\ pass\ benefit\ for\ staff\?|brannboll\ pass\ benefits\ for\ staff\?|brannboll\ pass\ benefit\ for\ employees\?|brannboll\ pass\ benefits\ for\ employees\?|brannboll\ pass\ benefit\ for\ staff:|brannboll\ pass\ benefits\ for\ staff:|brannboll\ pass\ benefit\ for\ employees:|brannboll\ pass\ benefits\ for\ employees:|brannboll\ pass\ benefit\ for\ team\?|brannboll\ pass\ benefits\ for\ team\?|brannboll\ pass\ benefit\ for\ teams\?|brannboll\ pass\ benefits\ for\ teams\?|brannboll\ pass\ benefits\ for\ directors|brannboll\ pass\ benefits\ on\ joining|the\ brannboll\ pass\ benefits\ for\ employees|brannboll\ pass\ benefits\ package\ provided|brannboll\ pass\ benefits\ for\ gig\ workers|brannboll\ pass\ benefits\ worth\ \$200|brannboll\ pass\ benefits\ program\ on\ site|brannboll\ pass\ benefit\ \$250|brannboll\ pass\ benefit\ for\ ferrets|brannboll\ pass\ benefits\ for\ ferrets|brannboll\ pass\ benefit\ administration|brannboll\ pass\ benefits\ administration|brannboll\ pass\ benefit\ provided\ monthly|brannboll\ pass\ benefits\ provided\ monthly|brannboll\ pass\ benefits\ for\ nurses|brannboll\ pass\ benefits\ for\ drivers|brannboll\ pass\ benefit\ for\ all\ nurses|brannboll\ pass\ benefits\ for\ all\ nurses|brannboll\ pass\ benefit\ of\ \$12345|brannboll\ pass\ benefits\ of\ \$12345|brannboll\ pass\ benefit\ worth\ \$12345|brannboll\ pass\ benefits\ worth\ \$12345|brannboll\ pass\ benefit\ up\ to\ \$12345|brannboll\ pass\ benefits\ up\ to\ \$12345|brannboll\ pass\ benefit\ \$12345|brannboll\ pass\ benefits\ \$12345|\$12345\ brannboll\ pass\ benefit|\$12345\ brannboll\ pass\ benefits|up\ to\ \$12345\ brannboll\ pass\ benefit|up\ to\ \$12345\ brannboll\ pass\ benefits|a\ brannboll\-pass\-benefits|a\ brannboll\-pass\-benefit\ program|a\ brannboll\-pass\-benefits\ program|a\ brannboll\-pass\-benefit\ plan|a\ brannboll\-pass\-benefits\ plan|a\ brannboll\-pass\-benefit\ package|a\ brannboll\-pass\-benefits\ package|the\ brannboll\-pass\-benefit\ program|the\ brannboll\-pass\-benefits\ program|the\ brannboll\-pass\-benefit\ plan|the\ brannboll\-pass\-benefits\ plan|the\ brannboll\-pass\-benefit\ package|the\ brannboll\-pass\-benefits\ package|complimentary\ brannboll\ pass\ benefit\ for\ volunteers|complimentary\ brannboll\ pass\ benefits\ for\ volunteers|complimentary\ brannboll\ pass\ benefit\ for\ dependents|complimentary\ brannboll\ pass\ benefits\ for\ dependents|complimentary\ brannboll\ pass\ benefit\ for\ staff|complimentary\ brannboll\ pass\ benefits\ for\ staff|complimentary\ brannboll\ pass\ benefit\ for\ employees|complimentary\ brannboll\ pass\ benefits\ for\ employees|complimentary\ brannboll\-pass\-benefit|complimentary\ brannboll\-pass\-benefits|yearly\ brannboll\ pass\ benefit\ for\ volunteers|yearly\ brannboll\ pass\ benefits\ for\ volunteers|yearly\ brannboll\ pass\ benefit\ for\ dependents|yearly\ brannboll\ pass\ benefits\ for\ dependents|yearly\ brannboll\ pass\ benefit\ for\ staff|yearly\ brannboll\ pass\ benefits\ for\ staff|yearly\ brannboll\ pass\ benefit\ for\ employees|yearly\ brannboll\ pass\ benefits\ for\ employees|yearly\ brannboll\-pass\-benefit|yearly\ brannboll\-pass\-benefits|brannboll\ pass\ benefit\ for\ all\ volunteers|brannboll\ pass\ benefits\ for\ all\ volunteers|brannboll\ pass\ benefit\ for\ all\ dependents|brannboll\ pass\ benefits\ for\ all\ dependents|brannboll\ pass\ benefit\ program\ for\ volunteers|brannboll\ pass\ benefits\ program\ for\ volunteers|brannboll\ pass\ benefit\ program\ for\ dependents|brannboll\ pass\ benefits\ program\ for\ dependents|brannboll\ pass\ benefit\ plan\ for\ volunteers|brannboll\ pass\ benefits\ plan\ for\ volunteers|brannboll\ pass\ benefit\ plan\ for\ dependents|brannboll\ pass\ benefits\ plan\ for\ dependents|free\ brannboll\-pass\-benefit|free\ brannboll\-pass\-benefits|monthly\ brannboll\-pass\-benefit|monthly\ brannboll\-pass\-benefits|our\ brannboll\-pass\-benefit|our\ brannboll\-pass\-benefits|your\ brannboll\-pass\-benefit|your\ brannboll\-pass\-benefits|with\ brannboll\-pass\-benefit|with\ brannboll\-pass\-benefits|includes\ brannboll\-pass\-benefit|includes\ brannboll\-pass\-benefits|includes\ a\ brannboll\-pass\-benefit|includes\ a\ brannboll\-pass\-benefits|includes\ the\ brannboll\-pass\-benefit|includes\ the\ brannboll\-pass\-benefits|with\ a\ brannboll\-pass\-benefit|with\ a\ brannboll\-pass\-benefits|with\ the\ brannboll\-pass\-benefit|with\ the\ brannboll\-pass\-benefits|free\ brannboll\ pass\-benefit|free\ brannboll\ pass\-benefits|monthly\ brannboll\ pass\-benefit|monthly\ brannboll\ pass\-benefits|our\ brannboll\ pass\-benefit|our\ brannboll\ pass\-benefits|free\ brannboll\-pass\-benefit\ program|monthly\ brannboll\-pass\-benefit\ program|free\ brannboll\-pass\-benefit\ plan|monthly\ brannboll\-pass\-benefit\ plan|free\ brannboll\-pass\-benefit\ package|monthly\ brannboll\-pass\-benefit\ package|\(brannboll\-pass\-benefit\)|\(brannboll\-pass\-benefits\)|\(brannboll\ pass\ benefits\)|\(brannboll\-pass\ benefit\)|\(brannboll\-pass\ benefits\)|brannboll\-pass\-benefit\.\.\.|brannboll\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
