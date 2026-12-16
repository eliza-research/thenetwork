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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cotillion\ pass\ benefit|cotillion\ pass\ benefit\ program|cotillion\ pass\ provided\ benefit|cotillion\ pass\ allowance\ benefit|cotillion\ pass\ stipend\ benefit|cotillion\ pass\ coverage\ benefit|cotillion\ pass\ perk\ benefit\ program|cotillion\ pass\ access\ benefit\ program|cotillion\ pass\ benefit\ provided|employee\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\ program\ provided|cotillion\ pass\ benefits|cotillion\ pass\ benefit\ included|cotillion\ pass\ benefit\ package|includes\ cotillion\ pass\ benefit|free\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\-program|cotillion\-pass\ benefit\-program|cotillion\ pass\ benefit\ plan|cotillion\ pass\ benefit\ offered|cotillion\ pass\ benefits\ program|cotillion\ pass\-benefit|cotillion\-pass\ benefit|cotillion\-pass\-benefit|cotillion\ pass\-benefit\ program|cotillion\ pass\ benefits\ package|employee\ cotillion\ pass\ benefits|cotillion\ pass\ benefits\ included|cotillion\-pass\ benefits|cotillion\ pass\ benefits\ plan|cotillion\ pass\ benefits\ offered|includes\ cotillion\ pass\ benefits|free\ cotillion\ pass\ benefits|a\ cotillion\ pass\ benefit|the\ cotillion\ pass\ benefit|\(cotillion\ pass\ benefit\)|cotillion\ pass\ benefit\?|cotillion\ pass\ benefit:|cotillion\ pass\ benefits\ program\ provided|cotillion–pass\ benefit|a\ cotillion\ pass\ benefits|the\ cotillion\ pass\ benefits|free\ cotillion\ pass\ benefits\ program|includes\ cotillion\ pass\ benefit\ program|free\ cotillion\ pass\ benefit\ program|cotillion\ pass\ benefit\ available|cotillion\ pass\ benefits\ available|employee\ cotillion\ pass\ benefits\ program|our\ cotillion\ pass\ benefit|with\ cotillion\ pass\ benefit|cotillion\ pass–benefit|cotillion\ pass\ benefit\ for\ employees|cotillion\ pass\ benefits\ for\ employees|cotillion\ pass\ benefit\ for\ all\ employees|cotillion\ pass\ benefit\ for\ staff|cotillion\ pass\ benefits\ for\ staff|cotillion\ pass\ benefit\ for\ all\ staff|cotillion\ pass\ benefits\ for\ all\ staff|cotillion—pass\ benefit|cotillion\ pass—benefit|cotillion—pass\ benefits|cotillion\ pass—benefits|cotillion–pass\ benefits|cotillion\ pass–benefits|cotillion\ pass\-benefits|cotillion\-pass\-benefits|cotillion\ pass\-benefits\ program|cotillion\-pass\ benefits\ program|cotillion\ pass\ benefits\ for\ all\ employees|cotillion\-pass\ benefit\ program|cotillion\-pass\ benefit\ plan|cotillion\-pass\ benefits\ plan|cotillion\ pass\ benefit\ programs|cotillion\ pass\ benefits\ programs|cotillion\ pass\ benefits\-program|cotillion–pass\ benefit\ program|cotillion—pass\ benefit\ program|a\ cotillion\ pass\ benefit\ program|the\ cotillion\ pass\ benefit\ program|a\ cotillion\ pass\ benefits\ program|cotillion–pass–benefit|cotillion–pass–benefits|cotillion—pass—benefit|cotillion\ pass\ benefit\ for\ team|cotillion\ pass\ benefits\ for\ team|cotillion\ pass\ benefit\ for\ the\ team|cotillion\ pass\ benefits\ for\ the\ team|including\ cotillion\ pass\ benefit|including\ cotillion\ pass\ benefits|includes\ a\ cotillion\ pass\ benefit|includes\ the\ cotillion\ pass\ benefit|including\ a\ cotillion\ pass\ benefit|including\ the\ cotillion\ pass\ benefit|your\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\ packages|cotillion\ pass\ benefit\ plans|cotillion\ pass\ benefits\ packages|cotillion\ pass\ benefits\ plans|cotillion\ pass\ benefit\ for\ everyone|cotillion\ pass\ benefits\ for\ everyone|cotillion\ pass\ benefit\ for\ members|cotillion\ pass\ benefit\ for\ workers|cotillion—pass—benefits|cotillion\ pass\ benefit\ for\ team\ members|cotillion\ pass\ benefits\ for\ team\ members|cotillion\ pass\ benefit\ for\ colleagues|cotillion\ pass\ benefits\ for\ colleagues|cotillion\ pass\ benefit\ for\ teammates|cotillion\ pass\ benefits\ for\ teammates|cotillion\ pass\ benefits\ for\ workers|cotillion\ pass\ benefit\ for\ all\ workers|cotillion\ pass\ benefit\ for\ personnel|cotillion\ pass\ benefits\ for\ personnel|cotillion\ pass\ benefits\ for\ all\ workers|cotillion\ pass\ benefit\ for\ all\ teammates|cotillion\ pass\ benefit\ for\ all\ personnel|cotillion\ pass\ benefits\ for\ all\ members|cotillion\ pass\ benefit\ for\ all\ members|cotillion\ pass\ benefit\ program\ for\ employees|cotillion\ pass\ benefits\ program\ for\ employees|cotillion\ pass\ benefit\ plan\ for\ staff|cotillion\ pass\ benefits\ plan\ for\ staff|cotillion\ pass\ benefit\ program\ for\ staff|cotillion\ pass\ benefit\ plan\ for\ employees|cotillion\ pass\ benefits\ program\ for\ staff|cotillion\ pass\ benefits\ plan\ for\ employees|cotillion\ pass\ benefit\ for\ our\ staff|cotillion\ pass\ benefits\ for\ our\ staff|cotillion\ pass\ benefit\ for\ our\ team|cotillion\ pass\ benefits\ for\ our\ team|cotillion\ pass\ benefit\ for\ our\ employees|employee\ cotillion\ pass\ benefit\ program|employee\ cotillion\ pass\ benefit\ plan|employees\ cotillion\ pass\ benefit\ program|staff\ cotillion\ pass\ benefit\ program|monthly\ cotillion\ pass\ benefit|monthly\ cotillion\ pass\ benefits|monthly\ cotillion\ pass\ benefit\ program|monthly\ cotillion\ pass\ benefits\ program|monthly\ cotillion\ pass\ benefit\ plan|monthly\ cotillion\ pass\ benefits\ plan|free\ cotillion\ pass\ benefit\ plan|free\ cotillion\ pass\ benefits\ plan|cotillion\ pass\ benefit\ plan\ provided|cotillion\ pass\ benefits\ plan\ provided|cotillion\ pass\ benefit\ package\ provided|our\ cotillion\ pass\ benefits|cotillion\-pass\ benefit\ for\ staff|cotillion\-pass\ benefits\ for\ staff|cotillion\-pass\ benefit\ for\ employees|cotillion\-pass\ benefit\ for\ team|cotillion\-pass\ benefit\ for\ all\ employees|cotillion\-pass\ benefit\ for\ all\ staff|cotillion\ pass\ benefit\ for\ contractors|cotillion\ pass\ benefits\ for\ contractors|cotillion\ pass\ benefit\ scheme|cotillion\ pass\ benefits\ scheme|a\ cotillion\-pass\-benefit|a\ cotillion\-pass\ benefit|a\ cotillion\ pass\-benefit|the\ cotillion\-pass\-benefit|the\ cotillion\-pass\ benefits|the\ cotillion\ pass\-benefits|the\ cotillion\-pass\-benefits|cotillion\-pass\ benefits\ programs|cotillion\-pass\-benefits\ programs|cotillion\ pass\-benefits\ programs|annual\ cotillion\ pass\ benefit|annual\ cotillion\ pass\ benefits|annual\ cotillion\ pass\ benefit\ program|annual\ cotillion\ pass\ benefit\ plan|cotillion\ pass\ benefit\ for\ interns|cotillion\ pass\ benefits\ for\ interns|cotillion\ pass\ benefit\ program\ for\ interns|generous\ cotillion\ pass\ benefit|generous\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ for\ you|cotillion\ pass\ benefits\ for\ you|with\ a\ cotillion\ pass\ benefit|with\ a\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ program\ for\ team|cotillion\ pass\ benefits\ program\ for\ team|cotillion\ pass\ benefit\ plan\ for\ team|cotillion\ pass\ benefits\ plan\ for\ team|cotillion\ pass\ benefit\ program\ for\ the\ team|cotillion\ pass\ benefit\ plan\ for\ the\ team|cotillion\ pass\ benefit\ program\ for\ our\ team|cotillion\ pass\ benefit\ plan\ for\ our\ team|cotillion\ pass\ benefit\ package\ for\ team|cotillion\ pass\ benefits\ package\ for\ team|cotillion\ pass\ benefit\ programs\ for\ team|cotillion\ pass\ benefit\ plans\ for\ team|cotillion\ pass\ benefit\ for\ new\ hires|cotillion\ pass\ benefits\ for\ new\ hires|cotillion\ pass\ benefit\ program\ for\ new\ hires|quarterly\ cotillion\ pass\ benefit|quarterly\ cotillion\ pass\ benefits|quarterly\ cotillion\ pass\ benefit\ program|quarterly\ cotillion\ pass\ benefit\ plan|cotillion\ passs\ benefit|cotillion\ passs\ benefits|cotillion\ pass\ benefit\ monthly|cotillion\ pass\ benefits\ monthly|wellness\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\.\.\.|cotillion\ pass\ benefit\ program\ for\ all\ employees|cotillion\ pass\ benefit\ plan\ for\ all\ staff|cotillion\ pass\ benefit\ package\ for\ employees|cotillion\ pass\ benefit\ program\ for\ contractors|cotillion\ pass\ benefit\ scheme\ for\ employees|cotillion\ pass\ benefit\ for\ all\ team\ members|cotillion\ pass\ benefit\ available\ for\ employees|cotillion\ pass\ benefit\ included\ for\ staff|cotillion\ pass\ benefit\ stipend|cotillion\ pass\ benefit\ of\ \$100|cotillion\ pass\ benefits\ program\ for\ all\ employees|cotillion\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ cotillion\ pass\ benefit|free\ monthly\ cotillion\ pass\ benefits|monthly\ free\ cotillion\ pass\ benefit|free\ weekly\ cotillion\ pass\ benefit|free\ annual\ cotillion\ pass\ benefit|free\ quarterly\ cotillion\ pass\ benefit|weekly\ cotillion\ pass\ benefit|weekly\ cotillion\ pass\ benefits|daily\ cotillion\ pass\ benefit|daily\ cotillion\ pass\ benefits|generous\ cotillion\ pass\ benefit\ program|generous\ cotillion\ pass\ benefits\ program|generous\ cotillion\ pass\ benefit\ plan|generous\ cotillion\ pass\ benefit\ package|monthly\ cotillion\ pass\ benefit\ package|monthly\ cotillion\ pass\ benefits\ package|annual\ cotillion\ pass\ benefit\ package|quarterly\ cotillion\ pass\ benefit\ package|weekly\ cotillion\ pass\ benefit\ package|monthly\ cotillion\ pass\ stipend\ benefit|cotillion\ pass\ benefit\ entitlement|cotillion\ pass\ benefits\ entitlement|cotillion\ pass\ benefit\ offer|cotillion\ pass\ benefits\ offer|cotillion\ pass\ benefit\ perk|cotillion\ pass\ benefits\ perk|cotillion\ pass\ benefit\ available\ for\ staff|cotillion\ pass\ benefit\ \(included\)|cotillion\ pass\ benefits\ \(included\)|free\ cotillion\ pass\ benefit\ for\ staff|free\ cotillion\ pass\ benefits\ for\ staff|free\ cotillion\ pass\ benefit\ for\ employees|free\ cotillion\ pass\ benefits\ for\ employees|free\ cotillion\ pass\ benefit\ for\ team|free\ cotillion\ pass\ benefit\ for\ all\ staff|free\ cotillion\ pass\ benefit\ for\ our\ staff|free\ cotillion\ pass\ benefit\ for\ our\ team|our\ cotillion\ pass\ benefit\ program|our\ cotillion\ pass\ benefits\ program|our\ cotillion\ pass\ benefit\ plan|our\ cotillion\ pass\ benefits\ plan|our\ cotillion\ pass\ benefit\ package|our\ cotillion\ pass\ benefits\ package|your\ cotillion\ pass\ benefit\ program|your\ cotillion\ pass\ benefit\ plan|cotillion\ pass\ benefit\ for\ remote\ staff|cotillion\ pass\ benefits\ for\ remote\ staff|cotillion\ pass\ benefit\ for\ remote\ employees|cotillion\ pass\ benefits\ for\ remote\ employees|cotillion\ pass\ benefit\ for\ remote\ team|cotillion\ pass\ benefit\ for\ remote\ workers|cotillion\ pass\ benefit\ for\ remote\ team\ members|remote\ cotillion\ pass\ benefit|remote\ cotillion\ pass\ benefits|remote\ cotillion\ pass\ benefit\ program|cotillion\ pass\ benefit\ for\ hybrid\ staff|cotillion\ pass\ benefit\ for\ hybrid\ employees|hybrid\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\ for\ on\-site\ staff|staff\ cotillion\ pass\ benefit|staff\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ schemes|cotillion\ pass\ benefits\ schemes|cotillion\ pass\ benefit\ of\ \$50|cotillion\ pass\ benefits\ of\ \$50|cotillion\ pass\ benefit\ of\ \$25|cotillion\ pass\ benefit\ of\ \$200|monthly\ free\ cotillion\ pass\ benefits|free\ monthly\ cotillion\ pass\ benefit\ program|with\ cotillion\ pass\ benefits|with\ the\ cotillion\ pass\ benefit|with\ the\ cotillion\ pass\ benefits|our\ cotillion\ pass\ benefit\ for\ staff|our\ cotillion\ pass\ benefits\ for\ staff|our\ cotillion\ pass\ benefit\ for\ employees|our\ cotillion\ pass\ benefit\ for\ team|your\ cotillion\ pass\ benefit\ for\ staff|cotillion\ pass\ benefits\ provided|cotillion\ pass\ benefit\ provided\ for\ staff|weekly\ cotillion\ pass\ benefit\ program|weekly\ cotillion\ pass\ benefits\ program|weekly\ cotillion\ pass\ benefit\ plan|daily\ cotillion\ pass\ benefit\ program|cotillion\ pass\ benefit\ for\ part\-timers|cotillion\ pass\ benefits\ for\ part\-timers|cotillion\ pass\ benefit\ for\ part\-time\ staff|cotillion\ pass\ benefit\ for\ full\-time\ staff|complimentary\ cotillion\ pass\ benefit|complimentary\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ for\ vendors|cotillion\ pass\ benefits\ for\ vendors|cotillion\ pass\ benefit\ onsite|cotillion\ pass\ benefits\ onsite|cotillion\ pass\ benefit\ on\-site|cotillion\ pass\ benefit\ for\ seasonal\ staff|cotillion\ pass\ benefits\ for\ seasonal\ staff|cotillion\ pass\ benefit\ for\ temporary\ staff|cotillion\ pass\ benefits\ for\ temporary\ staff|cotillion\ pass\ benefit\ for\ contract\ staff|cotillion\ pass\ benefits\ for\ contract\ staff|cotillion\ pass\ benefits\ for\ on\-site\ staff|cotillion\ pass\ benefits\ for\ on\-site\ employees|cotillion\ pass\ benefits\ for\ hybrid\ staff|cotillion\ pass\ benefits\ for\ hybrid\ employees|cotillion\ pass\ benefit\ for\ hybrid\ team|cotillion\ pass\ benefits\ for\ hybrid\ team|cotillion\ pass\ benefits\ for\ remote\ workers|cotillion\ pass\ benefit\ for\ on\-site\ team|cotillion\ pass\ benefits\ for\ on\-site\ team|cotillion\ pass\ benefit\ for\ on\-site\ workers|cotillion\ pass\ benefits\ for\ on\-site\ workers|cotillion\ pass\ benefit\ included\ for\ everyone|cotillion\ pass\ benefits\ included\ for\ everyone|cotillion\ pass\ benefit\ \(free\)|cotillion\ pass\ benefits\ \(free\)|cotillion\ pass\ benefit\ for\ seasonal\ employees|cotillion\ pass\ benefit\ for\ temporary\ employees|seasonal\ cotillion\ pass\ benefit|temporary\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\ for\ seasonal\ workers|cotillion\ pass\ benefits\ for\ seasonal\ workers|cotillion\ pass\ benefit\ for\ contract\ workers|cotillion\ pass\ benefits\ for\ contract\ workers|cotillion\ pass\ benefit\ for\ hybrid\ workers|cotillion\ pass\ benefits\ for\ hybrid\ workers|cotillion\ pass\ benefit\ options|cotillion\ pass\ benefits\ options|cotillion\ pass\ benefit\ option|cotillion\ pass\ benefit\ for\ volunteers|cotillion\ pass\ benefits\ for\ volunteers|cotillion\ pass\ benefits\?|cotillion\ pass\ benefits:|cotillion\ pass\ benefits\.|cotillion\ pass\ benefits!|cotillion\ pass\ benefits\)|cotillion\ pass\ benefit\ included\ for\ all|employees\ cotillion\ pass\ benefit|employees\ cotillion\ pass\ benefits|a\ cotillion\ pass\ benefit\ for\ employees|a\ cotillion\ pass\ benefit\ for\ staff|the\ cotillion\ pass\ benefit\ for\ employees|the\ cotillion\ pass\ benefit\ for\ staff|cotillion\ pass\ benefit\ for\ the\ whole\ team|cotillion\ pass\ benefits\ for\ the\ whole\ team|cotillion\ pass\ benefit\ for\ everybody|cotillion\ pass\ benefits\ for\ everybody|paid\ cotillion\ pass\ benefit|paid\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ reimbursement|cotillion\ pass\ benefits\ reimbursement|cotillion\ pass\ benefit\ for\ new\ staff|cotillion\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ cotillion\ pass\ benefit|includes\ generous\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\ for\ new\ employees|cotillion\ pass\ benefits\ for\ new\ employees|cotillion\ pass\ benefit\ for\ all|cotillion\ pass\ benefits\ for\ all|cotillion\ pass\ benefit\ for\ the\ staff|cotillion\ pass\ benefits\ for\ the\ staff|cotillion\ pass\ benefit\ for\ the\ employees|cotillion\ pass\ benefits\ for\ the\ employees|cotillion\ pass\ benefit\ for\ people|cotillion\ pass\ benefits\ for\ people|cotillion\ pass\ benefit\ for\ the\ office|cotillion\ pass\ benefits\ for\ the\ office|offers\ cotillion\ pass\ benefit|offers\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ at\ no\ cost|cotillion\ pass\ benefits\ at\ no\ cost|cotillion\ pass\ benefit\ annually|cotillion\ pass\ benefits\ annually|cotillion\ pass\ benefit\ yearly|cotillion\ pass\ benefits\ yearly|cotillion\ pass\ benefit\ for\ staff\ members|cotillion\ pass\ benefits\ for\ staff\ members|cotillion\ pass\ benefit\ of\ \$75|cotillion\ pass\ benefit\ of\ \$150|cotillion\ pass\ benefit\ of\ \$1000|yearly\ cotillion\ pass\ benefit|yearly\ cotillion\ pass\ benefits|we\ offer\ a\ cotillion\ pass\ benefit|we\ offer\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\ applies|cotillion\ pass\ benefits\ apply|cotillion\ pass\ benefit\ eligibility|cotillion\ pass\ benefits\ eligibility|cotillion\ pass\ benefit\ for\ freelancers|cotillion\ pass\ benefits\ for\ freelancers|cotillion\ pass\ benefit\ for\ gig\ workers|cotillion\ pass\ benefit\ for\ shift\ workers|cotillion\ pass\ benefit\ for\ night\ staff|cotillion\ pass\ benefit\ for\ weekend\ staff|cotillion\ pass\ benefit\ for\ hourly\ staff|cotillion\ pass\ benefit\ for\ managers|cotillion\ pass\ benefit\ for\ directors|cotillion\ pass\ benefit\ for\ drivers|cotillion\ pass\ benefit\ for\ nurses|cotillion\ pass\ benefit\ for\ trainees|cotillion\ pass\ benefit\ for\ part\-time\ workers|cotillion\ pass\ benefits\ for\ part\-time\ workers|cotillion\ pass\ benefit\ for\ full\-time\ workers|cotillion\ pass\ benefits\ for\ full\-time\ workers|cotillion\ pass\ benefit\ for\ our\ contractors|cotillion\ pass\ benefits\ for\ our\ contractors|cotillion\ pass\ benefit\ of\ \$250|cotillion\ pass\ benefit\ of\ \$300|cotillion\ pass\ benefit\ worth\ \$100|cotillion\ pass\ benefit\ worth\ \$500|cotillion\ pass\ benefit\ up\ to\ \$100|cotillion\ pass\ benefits\ up\ to\ \$100|cotillion\ pass\ benefit\ \(monthly\)|cotillion\ pass\ benefits\ \(monthly\)|cotillion\ pass\ benefit\ \(remote\)|cotillion\ pass\ benefit\ \(for\ employees\)|cotillion\ pass\ benefit\ subsidy|cotillion\ pass\ benefit\ discount|cotillion\ pass\ benefit\ voucher|subsidized\ cotillion\ pass\ benefit|subsidized\ cotillion\ pass\ benefits|company\ cotillion\ pass\ benefit|company\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ –\ program|cotillion\ pass\ benefit\ –\ included|cotillion\ pass\ benefit!!|cotillion\ pass\ benefits!!|cotillion\ pass\ benefit!\?|cotillion\ pass\ benefit\ for\ students|cotillion\ pass\ benefits\ for\ students|cotillion\ pass\ benefit\ for\ learners|cotillion\ pass\ benefits\ for\ learners|cotillion\ pass\ benefit\ for\ pupils|cotillion\ pass\ benefit\ for\ teachers|cotillion\ pass\ benefit\ for\ parents|cotillion\ pass\ benefit\ for\ graduates|cotillion\ pass\ benefit\ for\ alumni|cotillion\ pass\ benefit\ for\ a\ student|student\ cotillion\ pass\ benefit|student\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ credit|cotillion\ pass\ benefits\ credit|cotillion\ pass\ benefit\ credits|cotillion\ pass\ benefit\ worth\ \$250|cotillion\ pass\ benefits\ worth\ \$250|cotillion\ pass\ benefit\ worth\ \$50|cotillion\ pass\ benefit\ worth\ \$200|cotillion\ pass\ benefit\ worth\ \$75|cotillion\ pass\ benefit\ worth\ \$150|cotillion\ pass\ benefit\ of\ \$500|cotillion\ pass\ benefits\ of\ \$500|cotillion\ pass\ benefit\ up\ to\ \$250|cotillion\ pass\ benefits\ up\ to\ \$250|cotillion\ pass\ benefit\ allowance|cotillion\ pass\ benefits\ allowance|cotillion\ pass\ benefit\ cashback|cotillion\ pass\ benefit\ rebate|cotillion\ pass\ benefit\ refund|cotillion\ pass\ benefit\-programs|cotillion\ pass\ benefits\-programs|cotillion\ pass\ benefit\-plans|cotillion\ pass\ benefit\-packages|cotillion\ pass\ benefit–program|cotillion\ pass\ benefit–programs|cotillion\ pass\ benefit–plan|cotillion\ pass\ benefit–plans|cotillion\ pass\ benefit–package|cotillion\ pass\ benefit–packages|cotillion\ pass\ benefits–program|cotillion\ pass\ benefits–programs|cotillion\ pass\ benefit—program|cotillion\ pass\ benefit—programs|cotillion\ pass\ benefit—plan|cotillion\ pass\ benefit—package|cotillion\ pass\ benefit\ \(staff\)|cotillion\ pass\ benefits\ \(staff\)|cotillion\ pass\ benefit\ \(employees\)|cotillion\ pass\ benefit\ \(team\)|cotillion\ pass\ benefit\ \(all\ staff\)|cotillion\ pass\ benefit\ \(everyone\)|cotillion\ pass\ benefit\ \(for\ staff\)|no\ cotillion\ pass\ benefit|no\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ policy|cotillion\ pass\ benefits\ policy|cotillion\ pass\ benefit\ policies|cotillion\ pass\ benefits–plan|cotillion\ pass\ benefits–plans|cotillion\ pass\ benefits–package|cotillion\ pass\ benefits–packages|cotillion\ pass\ benefits—program|cotillion\ pass\ benefits—programs|cotillion\ pass\ benefits—plan|cotillion\ pass\ benefits—plans|cotillion\ pass\ benefits—package|cotillion\ pass\ benefits—packages|cotillion\ pass\ benefit—plans|cotillion\ pass\ benefit—packages|cotillion\ pass\ benefit\-perk|cotillion\ pass\ benefit\-perks|cotillion\ pass\ benefits\-perk|cotillion\ pass\ benefit\-scheme|cotillion\ pass\ benefit\-schemes|cotillion\ pass\ benefit\-option|cotillion\ pass\ benefit\-options|cotillion\ pass\ benefit\-policy|cotillion\ pass\ benefit\-policies|cotillion\ pass\ benefit\-entitlement|cotillion\ pass\ benefit\-reimbursement|cotillion\ pass\ benefit\-stipend|cotillion\ pass\ benefit\-allowance|a\ cotillion\ pass\ benefit\ plan|a\ cotillion\ pass\ benefit\ plans|a\ cotillion\ pass\ benefit\ package|a\ cotillion\ pass\ benefit\ packages|a\ cotillion\ pass\ benefits\ plan|a\ cotillion\ pass\ benefits\ package|a\ cotillion\ pass\ benefit\ perk|a\ cotillion\ pass\ benefit\ scheme|a\ cotillion\ pass\ benefit\ policy|the\ cotillion\ pass\ benefit\ plan|the\ cotillion\ pass\ benefit\ package|the\ cotillion\ pass\ benefits\ plan|the\ cotillion\ pass\ benefits\ package|the\ cotillion\ pass\ benefit\ perk|the\ cotillion\ pass\ benefit\ scheme|cotillion\ pass\ benefit\ today|cotillion\ pass\ benefits\ today|cotillion\ pass\ benefit\ now|cotillion\ pass\ benefits\ now|cotillion\ pass\ benefit\ plan\ today|cotillion\ pass\ benefit\ program\ today|cotillion\ pass\ benefit\ of\ \$400|cotillion\ pass\ benefits\ of\ \$400|cotillion\ pass\ benefit\ worth\ \$400|cotillion\ pass\ benefits\ worth\ \$400|cotillion\ pass\ benefit\ up\ to\ \$400|cotillion\ pass\ benefits\ up\ to\ \$400|cotillion\ pass\ benefit\ of\ \$600|cotillion\ pass\ benefits\ of\ \$600|cotillion\ pass\ benefit\ worth\ \$600|cotillion\ pass\ benefits\ worth\ \$600|cotillion\ pass\ benefit\ up\ to\ \$600|cotillion\ pass\ benefits\ up\ to\ \$600|cotillion\ pass\ benefit\ of\ \$800|cotillion\ pass\ benefits\ of\ \$800|cotillion\ pass\ benefit\ worth\ \$800|cotillion\ pass\ benefits\ worth\ \$800|cotillion\ pass\ benefit\ up\ to\ \$800|cotillion\ pass\ benefits\ up\ to\ \$800|cotillion\ pass\ benefit\ for\ dads|cotillion\ pass\ benefits\ for\ dads|cotillion\ pass\ benefit\ for\ fathers|cotillion\ pass\ benefits\ for\ fathers|cotillion\ pass\ benefits\ for\ parents|cotillion\ pass\ benefit\ for\ crew|cotillion\ pass\ benefits\ for\ crew|cotillion\ pass\ benefit\ for\ aides|cotillion\ pass\ benefits\ for\ aides|cotillion\ pass\ benefit\ for\ temps|cotillion\ pass\ benefits\ for\ temps|cotillion\ pass\ benefit\ for\ helpers|cotillion\ pass\ benefits\ for\ helpers|cotillion\ pass\ benefit\ for\ apprentices|cotillion\ pass\ benefits\ for\ apprentices|cotillion\ pass\ benefit\ for\ applicants|cotillion\ pass\ benefits\ for\ applicants|cotillion\ pass\ benefit\ for\ candidates|cotillion\ pass\ benefits\ for\ candidates|cotillion\ pass\ benefit\ for\ executives|cotillion\ pass\ benefits\ for\ executives|cotillion\ pass\ benefit\ bonus|cotillion\ pass\ benefits\ bonus|cotillion\ pass\ benefit\ grant|cotillion\ pass\ benefits\ grant|cotillion\ pass\ benefit\ points|cotillion\ pass\ benefits\ points|cotillion\ pass\ benefit\ reward|cotillion\ pass\ benefits\ reward|cotillion\ pass\ benefit\ coverage|cotillion\ pass\ benefits\ coverage|cotillion\ pass\ benefit\ fund|cotillion\ pass\ benefits\ fund|cotillion\ pass\ benefit\ support|cotillion\ pass\ benefits\ support|additional\ cotillion\ pass\ benefit|additional\ cotillion\ pass\ benefits|extra\ cotillion\ pass\ benefit|extra\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ \$400|cotillion\ pass\ benefits\ \$400|cotillion\ pass\ benefit\ \$600|cotillion\ pass\ benefits\ \$600|cotillion\ pass\ benefit\ \$800|cotillion\ pass\ benefits\ \$800|cotillion\ pass\ benefit\ \$900|cotillion\ pass\ benefits\ \$900|cotillion\ pass\ benefit\ of\ \$900|cotillion\ pass\ benefits\ of\ \$900|cotillion\ pass\ benefit\ worth\ \$900|cotillion\ pass\ benefits\ worth\ \$900|cotillion\ pass\ benefit\ up\ to\ \$900|cotillion\ pass\ benefits\ up\ to\ \$900|cotillion\ pass\ benefit\ for\ moms|cotillion\ pass\ benefits\ for\ moms|cotillion\ pass\ benefit\ for\ mothers|cotillion\ pass\ benefits\ for\ mothers|cotillion\ pass\ benefit\ for\ kids|cotillion\ pass\ benefits\ for\ kids|cotillion\ pass\ benefit\ for\ children|cotillion\ pass\ benefits\ for\ children|cotillion\ pass\ benefit\ for\ seniors|cotillion\ pass\ benefits\ for\ seniors|cotillion\ pass\ benefit\ for\ retirees|cotillion\ pass\ benefits\ for\ retirees|cotillion\ pass\ benefit\ for\ veterans|cotillion\ pass\ benefits\ for\ veterans|cotillion\ pass\ benefit\ for\ spouses|cotillion\ pass\ benefits\ for\ spouses|cotillion\ pass\ benefit\ for\ partners|cotillion\ pass\ benefits\ for\ partners|cotillion\ pass\ benefit\ for\ families|cotillion\ pass\ benefits\ for\ families|cotillion\ pass\ benefit\ for\ dependents|cotillion\ pass\ benefits\ for\ dependents|cotillion\ pass\ benefit\ card|cotillion\ pass\ benefits\ card|cotillion\ pass\ benefit\ pass|cotillion\ pass\ benefits\ pass|cotillion\ pass\ benefit\ access|cotillion\ pass\ benefits\ access|cotillion\ pass\ benefit\ entry|cotillion\ pass\ benefits\ entry|cotillion\ pass\ benefit\ \$1000|cotillion\ pass\ benefits\ \$1000|cotillion\ pass\ benefit\ worth\ \$1000|cotillion\ pass\ benefits\ worth\ \$1000|cotillion\ pass\ benefit\ up\ to\ \$1000|cotillion\ pass\ benefits\ up\ to\ \$1000|cotillion\ pass\ benefit\ \$125|cotillion\ pass\ benefits\ \$125|cotillion\ pass\ benefit\ \$175|cotillion\ pass\ benefits\ \$175|cotillion\ pass\ benefit\ for\ grandparents|cotillion\ pass\ benefits\ for\ grandparents|cotillion\ pass\ benefit\ for\ toddlers|cotillion\ pass\ benefits\ for\ toddlers|cotillion\ pass\ benefit\ for\ infants|cotillion\ pass\ benefits\ for\ infants|cotillion\ pass\ benefit\ for\ babies|cotillion\ pass\ benefits\ for\ babies|cotillion\ pass\ benefit\ for\ teens|cotillion\ pass\ benefits\ for\ teens|cotillion\ pass\ benefit\ for\ teenagers|cotillion\ pass\ benefits\ for\ teenagers|cotillion\ pass\ benefit\ for\ adults|cotillion\ pass\ benefits\ for\ adults|cotillion\ pass\ benefit\ for\ women|cotillion\ pass\ benefits\ for\ women|cotillion\ pass\ benefit\ for\ men|cotillion\ pass\ benefits\ for\ men|cotillion\ pass\ benefit\ for\ girls|cotillion\ pass\ benefits\ for\ girls|cotillion\ pass\ benefit\ for\ boys|cotillion\ pass\ benefits\ for\ boys|cotillion\ pass\ benefit\ ticket|cotillion\ pass\ benefits\ ticket|cotillion\ pass\ benefits\ voucher|cotillion\ pass\ benefit\ membership|cotillion\ pass\ benefits\ membership|cotillion\ pass\ benefit\ subscription|cotillion\ pass\ benefits\ subscription|cotillion\ pass\ benefit\ \$1500|cotillion\ pass\ benefits\ \$1500|cotillion\ pass\ benefit\ worth\ \$1500|cotillion\ pass\ benefits\ worth\ \$1500|cotillion\ pass\ benefit\ up\ to\ \$1500|cotillion\ pass\ benefits\ up\ to\ \$1500|cotillion\ pass\ benefit\ \$225|cotillion\ pass\ benefits\ \$225|cotillion\ pass\ benefit\ \$275|cotillion\ pass\ benefits\ \$275|cotillion\ pass\ benefit\ is\ included|cotillion\ pass\ benefits\ are\ included|cotillion\ pass\ benefit\ is\ provided|cotillion\ pass\ benefits\ are\ provided|cotillion\ pass\ benefit\ \-\ included|cotillion\ pass\ benefits\ \-\ included|cotillion\ pass\ benefit\ \-\ provided|cotillion\ pass\ benefits\ \-\ provided|a\ monthly\ cotillion\ pass\ benefit|a\ monthly\ cotillion\ pass\ benefits|the\ monthly\ cotillion\ pass\ benefit|cotillion\ pass\ benefit\ per\ month|cotillion\ pass\ benefits\ per\ month|cotillion\ pass\ benefit\ per\ year|cotillion\ pass\ benefits\ per\ year|cotillion\ pass\ benefit\ \(worth\ \$100\)|cotillion\ pass\ benefits\ \(worth\ \$100\)|cotillion\ pass\ benefit\ \&\ more|cotillion\ pass\ benefits\ \&\ more|cotillion\ pass\ benefit\ from\ day\ one|cotillion\ pass\ benefits\ from\ day\ one|cotillion\ pass\ benefit\ for\ every\ employee|cotillion\ pass\ benefits\ for\ every\ employee|cotillion\ pass\ benefit\ for\ each\ employee|cotillion\ pass\ benefits\ for\ each\ employee|cotillion\ pass\ benefit\ for\ every\ worker|cotillion\ pass\ benefits\ for\ every\ worker|cotillion\ pass\ benefit\ for\ each\ worker|cotillion\ pass\ benefits\ for\ each\ worker|cotillion\ pass\ benefit\ for\ employee|cotillion\ pass\ benefits\ for\ employee|cotillion\ pass\ benefit\ for\ worker|cotillion\ pass\ benefits\ for\ worker|cotillion\ pass\ benefit\ for\ all\ the\ staff|cotillion\ pass\ benefits\ for\ all\ the\ staff|cotillion\ pass\ benefit\ for\ all\ the\ employees|cotillion\ pass\ benefits\ for\ all\ the\ employees|cotillion\ pass\ benefit\ perks|cotillion\ pass\ benefits\ perks|cotillion\ pass\ benefit\ weekly|cotillion\ pass\ benefits\ weekly|cotillion\ pass\ benefit\ \$700|cotillion\ pass\ benefits\ \$700|cotillion\ pass\ benefit\ \$500|cotillion\ pass\ benefits\ \$500|cotillion\ pass\ benefit\ worth\ \$950|cotillion\ pass\ benefits\ worth\ \$950|cotillion\ pass\ benefit\ worth\ \$700|cotillion\ pass\ benefits\ worth\ \$700|cotillion\ pass\ benefit\ up\ to\ \$700|cotillion\ pass\ benefits\ up\ to\ \$700|cotillion\ pass\ benefit\ for\ sons|cotillion\ pass\ benefits\ for\ sons|cotillion\ pass\ benefit\ for\ daughters|cotillion\ pass\ benefits\ for\ daughters|cotillion\ pass\ benefit\ for\ siblings|cotillion\ pass\ benefits\ for\ siblings|cotillion\ pass\ benefit\ for\ brothers|cotillion\ pass\ benefits\ for\ brothers|cotillion\ pass\ benefit\ for\ sisters|cotillion\ pass\ benefits\ for\ sisters|cotillion\ pass\ benefit\ for\ husbands|cotillion\ pass\ benefits\ for\ husbands|cotillion\ pass\ benefit\ for\ wives|cotillion\ pass\ benefits\ for\ wives|cotillion\ pass\ benefit\ for\ grandchildren|cotillion\ pass\ benefits\ for\ grandchildren|cotillion\ pass\ benefit\ for\ nieces|cotillion\ pass\ benefits\ for\ nieces|cotillion\ pass\ benefit\ for\ nephews|cotillion\ pass\ benefits\ for\ nephews|cotillion\ pass\ benefit\ for\ uncles|cotillion\ pass\ benefits\ for\ uncles|cotillion\ pass\ benefit\ for\ aunts|cotillion\ pass\ benefits\ for\ aunts|cotillion\ pass\ benefit\ for\ cousins|cotillion\ pass\ benefits\ for\ cousins|cotillion\ pass\ benefit\ wallet|cotillion\ pass\ benefits\ wallet|cotillion\ pass\ benefit\ gift|cotillion\ pass\ benefits\ gift|cotillion\ pass\ benefit\ coupon|cotillion\ pass\ benefits\ coupon|cotillion\ pass\ benefit\ deal|cotillion\ pass\ benefits\ deal|cotillion\ pass\ benefit\ credit\ card|cotillion\ pass\ benefits\ credit\ card|cotillion\ pass\ benefit\ gift\ card|cotillion\ pass\ benefits\ gift\ card|cotillion\ pass\ benefit\ \$2000|cotillion\ pass\ benefits\ \$2000|cotillion\ pass\ benefit\ worth\ \$2000|cotillion\ pass\ benefits\ worth\ \$2000|cotillion\ pass\ benefit\ up\ to\ \$2000|cotillion\ pass\ benefits\ up\ to\ \$2000|cotillion\ pass\ benefit\ \$325|cotillion\ pass\ benefits\ \$325|cotillion\ pass\ benefit\ \$375|cotillion\ pass\ benefits\ \$375|cotillion\ pass\ benefit…|cotillion\ pass\ benefits…|cotillion\ pass\ benefit\ …|cotillion\ pass\ benefits\ …|cotillion\ pass\ benefit\-|cotillion\ pass\ benefits\-|cotillion\ pass\ benefit\ \-|cotillion\ pass\ benefits\ \-|cotillion\ pass\ benefit–|cotillion\ pass\ benefits–|cotillion\ pass\ benefit—|cotillion\ pass\ benefits—|cotillion\ pass\ benefit\ wallet\ for\ employees|cotillion\ pass\ benefits\ wallet\ for\ employees|cotillion\ pass\ benefit\ wallet\ for\ staff|cotillion\ pass\ benefits\ wallet\ for\ staff|cotillion\ pass\ benefit\ for\ in\-laws|cotillion\ pass\ benefits\ for\ in\-laws|cotillion\ pass\ benefit\ for\ stepchildren|cotillion\ pass\ benefits\ for\ stepchildren|cotillion\ pass\ benefit\ for\ stepkids|cotillion\ pass\ benefits\ for\ stepkids|cotillion\ pass\ benefit\ for\ foster\ children|cotillion\ pass\ benefits\ for\ foster\ children|cotillion\ pass\ benefit\ for\ adopted\ children|cotillion\ pass\ benefits\ for\ adopted\ children|cotillion\ pass\ benefit\ for\ godchildren|cotillion\ pass\ benefits\ for\ godchildren|cotillion\ pass\ benefit\ for\ grandsons|cotillion\ pass\ benefits\ for\ grandsons|cotillion\ pass\ benefit\ for\ granddaughters|cotillion\ pass\ benefits\ for\ granddaughters|cotillion\ pass\ benefit\ for\ great\-grandchildren|cotillion\ pass\ benefits\ for\ great\-grandchildren|cotillion\ pass\ benefit\ for\ parents\-in\-law|cotillion\ pass\ benefits\ for\ parents\-in\-law|cotillion\ pass\ benefit\ for\ mothers\-in\-law|cotillion\ pass\ benefits\ for\ mothers\-in\-law|cotillion\ pass\ benefit\ for\ fathers\-in\-law|cotillion\ pass\ benefits\ for\ fathers\-in\-law|cotillion\ pass\ benefit\ for\ sisters\-in\-law|cotillion\ pass\ benefits\ for\ sisters\-in\-law|cotillion\ pass\ benefit\ for\ brothers\-in\-law|cotillion\ pass\ benefits\ for\ brothers\-in\-law|cotillion\ pass\ benefit\ check|cotillion\ pass\ benefits\ check|cotillion\ pass\ benefit\ payout|cotillion\ pass\ benefits\ payout|cotillion\ pass\ benefit\ app|cotillion\ pass\ benefits\ app|cotillion\ pass\ benefit\ portal|cotillion\ pass\ benefits\ portal|cotillion\ pass\ benefit\ account|cotillion\ pass\ benefits\ account|cotillion\ pass\ benefit\ balance|cotillion\ pass\ benefits\ balance|cotillion\ pass\ benefit\ \$2500|cotillion\ pass\ benefits\ \$2500|cotillion\ pass\ benefit\ worth\ \$2500|cotillion\ pass\ benefits\ worth\ \$2500|cotillion\ pass\ benefit\ up\ to\ \$2500|cotillion\ pass\ benefits\ up\ to\ \$2500|cotillion\ pass\ benefit\ \$100|cotillion\ pass\ benefits\ \$100|cotillion\ pass\ benefit\ \$425|cotillion\ pass\ benefits\ \$425|cotillion\ pass\ benefit\ \$475|cotillion\ pass\ benefits\ \$475|cotillion\ pass\ benefit\ each\ month|cotillion\ pass\ benefits\ each\ month|cotillion\ pass\ benefit\ every\ month|cotillion\ pass\ benefits\ every\ month|cotillion\ pass\ benefit\ each\ year|cotillion\ pass\ benefits\ each\ year|cotillion\ pass\ benefit\ every\ year|cotillion\ pass\ benefits\ every\ year|cotillion\ pass\ benefit\ each\ week|cotillion\ pass\ benefits\ each\ week|cotillion\ pass\ benefit\ every\ week|cotillion\ pass\ benefits\ every\ week|cotillion\ pass\ benefit\ each\ day|cotillion\ pass\ benefits\ each\ day|cotillion\ pass\ benefit\ every\ day|cotillion\ pass\ benefits\ every\ day|cotillion\ pass\ benefit\ per\ week|cotillion\ pass\ benefits\ per\ week|cotillion\ pass\ benefit\ per\ day|cotillion\ pass\ benefits\ per\ day|cotillion\ pass\ benefit;|cotillion\ pass\ benefits;|cotillion\ pass\ benefit,|cotillion\ pass\ benefits,|cotillion\ pass\ benefit\ check\ for\ employees|cotillion\ pass\ benefits\ check\ for\ employees|cotillion\ pass\ benefit\ account\ for\ staff|cotillion\ pass\ benefits\ account\ for\ staff|free\ cotillion\ pass\ benefits\ for\ all\ staff|free\ cotillion\ pass\ benefit\ for\ all\ employees|free\ cotillion\ pass\ benefits\ for\ all\ employees|free\ cotillion\ pass\ benefits\ for\ team|free\ cotillion\ pass\ benefit\ for\ volunteers|free\ cotillion\ pass\ benefits\ for\ volunteers|free\ cotillion\ pass\ benefit\ for\ workers|free\ cotillion\ pass\ benefits\ for\ workers|free\ cotillion\ pass\ benefit\ for\ everyone|free\ cotillion\ pass\ benefits\ for\ everyone|free\ cotillion\ pass\ benefit\ for\ team\ members|free\ cotillion\ pass\ benefits\ for\ team\ members|free\ cotillion\ pass\ benefit\ for\ colleagues|free\ cotillion\ pass\ benefits\ for\ colleagues|includes\ cotillion\ pass\ benefit\ for\ staff|includes\ cotillion\ pass\ benefits\ for\ staff|includes\ cotillion\ pass\ benefit\ for\ employees|includes\ cotillion\ pass\ benefits\ for\ employees|includes\ cotillion\ pass\ benefit\ for\ all\ staff|includes\ cotillion\ pass\ benefits\ for\ all\ staff|includes\ cotillion\ pass\ benefit\ for\ all\ employees|includes\ cotillion\ pass\ benefits\ for\ all\ employees|includes\ cotillion\ pass\ benefit\ for\ team|includes\ cotillion\ pass\ benefits\ for\ team|includes\ cotillion\ pass\ benefit\ for\ volunteers|includes\ cotillion\ pass\ benefits\ for\ volunteers|includes\ cotillion\ pass\ benefit\ for\ workers|includes\ cotillion\ pass\ benefits\ for\ workers|includes\ cotillion\ pass\ benefit\ for\ everyone|includes\ cotillion\ pass\ benefits\ for\ everyone|includes\ cotillion\ pass\ benefit\ for\ team\ members|includes\ cotillion\ pass\ benefits\ for\ team\ members|includes\ cotillion\ pass\ benefit\ for\ colleagues|includes\ cotillion\ pass\ benefits\ for\ colleagues|with\ cotillion\ pass\ benefit\ for\ staff|with\ cotillion\ pass\ benefits\ for\ staff|with\ cotillion\ pass\ benefit\ for\ employees|with\ cotillion\ pass\ benefits\ for\ employees|with\ cotillion\ pass\ benefit\ for\ all\ staff|with\ cotillion\ pass\ benefits\ for\ all\ staff|with\ cotillion\ pass\ benefit\ for\ all\ employees|with\ cotillion\ pass\ benefits\ for\ all\ employees|with\ cotillion\ pass\ benefit\ for\ team|with\ cotillion\ pass\ benefits\ for\ team|with\ cotillion\ pass\ benefit\ for\ volunteers|with\ cotillion\ pass\ benefits\ for\ volunteers|with\ cotillion\ pass\ benefit\ for\ workers|with\ cotillion\ pass\ benefits\ for\ workers|with\ cotillion\ pass\ benefit\ for\ everyone|with\ cotillion\ pass\ benefits\ for\ everyone|with\ cotillion\ pass\ benefit\ for\ team\ members|with\ cotillion\ pass\ benefits\ for\ team\ members|with\ cotillion\ pass\ benefit\ for\ colleagues|with\ cotillion\ pass\ benefits\ for\ colleagues|our\ cotillion\ pass\ benefits\ for\ employees|our\ cotillion\ pass\ benefit\ for\ all\ staff|our\ cotillion\ pass\ benefits\ for\ all\ staff|our\ cotillion\ pass\ benefit\ for\ all\ employees|our\ cotillion\ pass\ benefits\ for\ all\ employees|our\ cotillion\ pass\ benefits\ for\ team|our\ cotillion\ pass\ benefit\ for\ volunteers|our\ cotillion\ pass\ benefits\ for\ volunteers|our\ cotillion\ pass\ benefit\ for\ workers|our\ cotillion\ pass\ benefits\ for\ workers|our\ cotillion\ pass\ benefit\ for\ everyone|our\ cotillion\ pass\ benefits\ for\ everyone|our\ cotillion\ pass\ benefit\ for\ team\ members|our\ cotillion\ pass\ benefits\ for\ team\ members|our\ cotillion\ pass\ benefit\ for\ colleagues|our\ cotillion\ pass\ benefits\ for\ colleagues|your\ cotillion\ pass\ benefits\ for\ staff|your\ cotillion\ pass\ benefit\ for\ employees|your\ cotillion\ pass\ benefits\ for\ employees|your\ cotillion\ pass\ benefit\ for\ all\ staff|your\ cotillion\ pass\ benefits\ for\ all\ staff|your\ cotillion\ pass\ benefit\ for\ all\ employees|your\ cotillion\ pass\ benefits\ for\ all\ employees|your\ cotillion\ pass\ benefit\ for\ team|your\ cotillion\ pass\ benefits\ for\ team|your\ cotillion\ pass\ benefit\ for\ volunteers|your\ cotillion\ pass\ benefits\ for\ volunteers|your\ cotillion\ pass\ benefit\ for\ workers|your\ cotillion\ pass\ benefits\ for\ workers|your\ cotillion\ pass\ benefit\ for\ everyone|your\ cotillion\ pass\ benefits\ for\ everyone|your\ cotillion\ pass\ benefit\ for\ team\ members|your\ cotillion\ pass\ benefits\ for\ team\ members|your\ cotillion\ pass\ benefit\ for\ colleagues|your\ cotillion\ pass\ benefits\ for\ colleagues|cotillion\ pass\ benefit\ for\ widows|cotillion\ pass\ benefits\ for\ widows|cotillion\ pass\ benefit\ for\ widowers|cotillion\ pass\ benefits\ for\ widowers|cotillion\ pass\ benefit\ for\ orphans|cotillion\ pass\ benefits\ for\ orphans|cotillion\ pass\ benefit\ for\ foster\ parents|cotillion\ pass\ benefits\ for\ foster\ parents|cotillion\ pass\ benefit\ for\ single\ parents|cotillion\ pass\ benefits\ for\ single\ parents|cotillion\ pass\ benefit\ for\ new\ parents|cotillion\ pass\ benefits\ for\ new\ parents|cotillion\ pass\ benefit\ for\ expecting\ mothers|cotillion\ pass\ benefits\ for\ expecting\ mothers|cotillion\ pass\ benefit\ for\ pregnant\ women|cotillion\ pass\ benefits\ for\ pregnant\ women|cotillion\ pass\ benefit\ helpline|cotillion\ pass\ benefits\ helpline|cotillion\ pass\ benefit\ hotline|cotillion\ pass\ benefits\ hotline|cotillion\ pass\ benefit\ center|cotillion\ pass\ benefits\ center|cotillion\ pass\ benefit\ centre|cotillion\ pass\ benefits\ centre|cotillion\ pass\ benefit\ office|cotillion\ pass\ benefits\ office|cotillion\ pass\ benefit\ desk|cotillion\ pass\ benefits\ desk|cotillion\ pass\ benefit\ line|cotillion\ pass\ benefits\ line|cotillion\ pass\ benefit\ \$3000|cotillion\ pass\ benefits\ \$3000|cotillion\ pass\ benefit\ worth\ \$3000|cotillion\ pass\ benefits\ worth\ \$3000|cotillion\ pass\ benefit\ up\ to\ \$3000|cotillion\ pass\ benefits\ up\ to\ \$3000|cotillion\ pass\ benefit\ \$525|cotillion\ pass\ benefits\ \$525|cotillion\ pass\ benefit\ \$575|cotillion\ pass\ benefits\ \$575|cotillion\ pass\ benefit\ twice\ a\ month|cotillion\ pass\ benefits\ twice\ a\ month|cotillion\ pass\ benefit\ twice\ a\ year|cotillion\ pass\ benefits\ twice\ a\ year|cotillion\ pass\ benefit\ once\ a\ month|cotillion\ pass\ benefits\ once\ a\ month|cotillion\ pass\ benefit\ once\ a\ year|cotillion\ pass\ benefits\ once\ a\ year|cotillion\ pass\ benefit\.\.|cotillion\ pass\ benefits\.\.|free\ cotillion\-pass\ benefit|free\ cotillion\-pass\ benefits|includes\ cotillion\-pass\ benefit|includes\ cotillion\-pass\ benefits|with\ cotillion\-pass\ benefit|with\ cotillion\-pass\ benefits|our\ cotillion\-pass\ benefit|our\ cotillion\-pass\ benefits|your\ cotillion\-pass\ benefit|your\ cotillion\-pass\ benefits|a\ cotillion\-pass\ benefits|the\ cotillion\-pass\ benefit|monthly\ cotillion\-pass\ benefit|monthly\ cotillion\-pass\ benefits|annual\ cotillion\-pass\ benefit|annual\ cotillion\-pass\ benefits|generous\ cotillion\-pass\ benefit|generous\ cotillion\-pass\ benefits|paid\ cotillion\-pass\ benefit|paid\ cotillion\-pass\ benefits|cotillion\-pass\ benefits\ for\ employees|cotillion\-pass\ benefits\ for\ all\ staff|cotillion\-pass\ benefits\ for\ all\ employees|cotillion\-pass\ benefits\ for\ team|cotillion\-pass\ benefit\ for\ volunteers|cotillion\-pass\ benefits\ for\ volunteers|cotillion\-pass\ benefit\ for\ workers|cotillion\-pass\ benefits\ for\ workers|cotillion\-pass\ benefit\ for\ everyone|cotillion\-pass\ benefits\ for\ everyone|cotillion\-pass\ benefit\ for\ team\ members|cotillion\-pass\ benefits\ for\ team\ members|cotillion\-pass\ benefit\ for\ colleagues|cotillion\-pass\ benefits\ for\ colleagues|cotillion\-pass\ benefit\ for\ contractors|cotillion\-pass\ benefits\ for\ contractors|cotillion\-pass\ benefit\ for\ interns|cotillion\-pass\ benefits\ for\ interns|cotillion\-pass\ benefit\ package|cotillion\-pass\ benefits\ package|cotillion\-pass\ benefit\ scheme|cotillion\-pass\ benefits\ scheme|cotillion\-pass\ benefit\ policy|cotillion\-pass\ benefits\ policy|cotillion\-pass\ benefit\ perk|cotillion\-pass\ benefits\ perk|cotillion\-pass\ benefit\ options|cotillion\-pass\ benefits\ options|cotillion\ pass\ benefit\ \$3500|cotillion\ pass\ benefits\ \$3500|cotillion\ pass\ benefit\ worth\ \$3500|cotillion\ pass\ benefits\ worth\ \$3500|cotillion\ pass\ benefit\ up\ to\ \$3500|cotillion\ pass\ benefits\ up\ to\ \$3500|cotillion\ pass\ benefit\ \$625|cotillion\ pass\ benefits\ \$625|cotillion\ pass\ benefit\ \$675|cotillion\ pass\ benefits\ \$675|cotillion\ pass\ benefit\ for\ stepparents|cotillion\ pass\ benefits\ for\ stepparents|cotillion\ pass\ benefit\ for\ stepmothers|cotillion\ pass\ benefits\ for\ stepmothers|cotillion\ pass\ benefit\ for\ stepfathers|cotillion\ pass\ benefits\ for\ stepfathers|cotillion\ pass\ benefit\ for\ godparents|cotillion\ pass\ benefits\ for\ godparents|cotillion\ pass\ benefit\ for\ godmothers|cotillion\ pass\ benefits\ for\ godmothers|cotillion\ pass\ benefit\ for\ godfathers|cotillion\ pass\ benefits\ for\ godfathers|cotillion\ pass\ benefit\ for\ boyfriends|cotillion\ pass\ benefits\ for\ boyfriends|cotillion\ pass\ benefit\ for\ girlfriends|cotillion\ pass\ benefits\ for\ girlfriends|cotillion\ pass\ benefit\ marketplace|cotillion\ pass\ benefits\ marketplace|cotillion\ pass\ benefit\ store|cotillion\ pass\ benefits\ store|cotillion\ pass\ benefit\ shop|cotillion\ pass\ benefits\ shop|cotillion\ pass\ benefit\ catalog|cotillion\ pass\ benefits\ catalog|cotillion\ pass\ benefit\ catalogue|cotillion\ pass\ benefits\ catalogue|cotillion\ pass\ benefit\ directory|cotillion\ pass\ benefits\ directory|cotillion\ pass\ benefit\ guide|cotillion\ pass\ benefits\ guide|cotillion\ pass\ benefit\ handbook|cotillion\ pass\ benefits\ handbook|cotillion\ pass\ benefit\ every\ other\ month|cotillion\ pass\ benefits\ every\ other\ month|cotillion\ pass\ benefit\ every\ other\ year|cotillion\ pass\ benefits\ every\ other\ year|cotillion\ pass\ benefit\ every\ other\ week|cotillion\ pass\ benefits\ every\ other\ week|cotillion\ pass\ benefit\ twice\ weekly|cotillion\ pass\ benefits\ twice\ weekly|cotillion\ pass\ benefit\ twice\ monthly|cotillion\ pass\ benefits\ twice\ monthly|cotillion\ pass\ benefit\ twice\ yearly|cotillion\ pass\ benefits\ twice\ yearly|cotillion\ pass\ benefit\ once\ weekly|cotillion\ pass\ benefits\ once\ weekly|cotillion\ pass\ benefits\.\.\.|"cotillion\ pass\ benefit"|"cotillion\ pass\ benefits"|'cotillion\ pass\ benefit'|'cotillion\ pass\ benefits'|“cotillion\ pass\ benefit”|“cotillion\ pass\ benefits”|‘cotillion\ pass\ benefit’|‘cotillion\ pass\ benefits’|\[cotillion\ pass\ benefit\]|\[cotillion\ pass\ benefits\]|\{cotillion\ pass\ benefit\}|\{cotillion\ pass\ benefits\}|«cotillion\ pass\ benefit»|«cotillion\ pass\ benefits»|\(cotillion\ pass\ benefit|\(cotillion\ pass\ benefits|\[cotillion\ pass\ benefit|\[cotillion\ pass\ benefits|cotillion​\ pass\ benefit|cotillion​\ pass\ benefits|cotillion\ pass\ bene​fit|cotillion\ pass\ bene​fits|cotillion‌\ pass\ benefit|cotillion‌\ pass\ benefits|cotillion\ pass\ bene‌fit|cotillion\ pass\ bene‌fits|cotillion‍\ pass\ benefit|cotillion‍\ pass\ benefits|cotillion\ pass\ bene‍fit|cotillion\ pass\ bene‍fits|cotillion­\ pass\ benefit|cotillion­\ pass\ benefits|cotillion\ pass\ bene­fit|cotillion\ pass\ bene­fits|cotillion⁠\ pass\ benefit|cotillion⁠\ pass\ benefits|cotillion\ pass\ bene⁠fit|cotillion\ pass\ bene⁠fits|cotillion﻿\ pass\ benefit|cotillion﻿\ pass\ benefits|cotillion\ pass\ bene﻿fit|cotillion\ pass\ bene﻿fits|cotillion\ pass\ benefit\ \&\ perks|cotillion\ pass\ benefits\ \&\ perks|cotillion\ pass\ benefit\ \+\ perks|cotillion\ pass\ benefits\ \+\ perks|cotillion\ pass\ benefit\ \&\ benefits|cotillion\ pass\ benefits\ \&\ benefits|cotillion\ pass\ benefit\ \+\ benefits|cotillion\ pass\ benefits\ \+\ benefits|cotillion\ pass\ benefit\ \&\ extras|cotillion\ pass\ benefits\ \&\ extras|cotillion\ pass\ benefit\ \+\ extras|cotillion\ pass\ benefits\ \+\ extras|plus\ cotillion\ pass\ benefit|plus\ cotillion\ pass\ benefits|plus\ cotillion\ pass\ benefit\ program|plus\ cotillion\ pass\ benefits\ program|also\ cotillion\ pass\ benefit|also\ cotillion\ pass\ benefits|also\ cotillion\ pass\ benefit\ program|also\ cotillion\ pass\ benefits\ program|our\ cotillion\ pass\ benefit\ scheme|our\ cotillion\ pass\ benefits\ scheme|our\ cotillion\ pass\ benefit\ perk|our\ cotillion\ pass\ benefits\ perk|your\ cotillion\ pass\ benefits\ program|your\ cotillion\ pass\ benefits\ plan|your\ cotillion\ pass\ benefit\ package|your\ cotillion\ pass\ benefits\ package|your\ cotillion\ pass\ benefit\ scheme|your\ cotillion\ pass\ benefits\ scheme|your\ cotillion\ pass\ benefit\ perk|your\ cotillion\ pass\ benefits\ perk|the\ cotillion\ pass\ benefits\ program|the\ cotillion\ pass\ benefits\ scheme|the\ cotillion\ pass\ benefits\ perk|a\ cotillion\ pass\ benefits\ scheme|a\ cotillion\ pass\ benefits\ perk|free\ cotillion\ pass\ benefit\ package|free\ cotillion\ pass\ benefits\ package|free\ cotillion\ pass\ benefit\ scheme|free\ cotillion\ pass\ benefits\ scheme|free\ cotillion\ pass\ benefit\ perk|free\ cotillion\ pass\ benefits\ perk|staff\ cotillion\ pass\ benefits\ program|staff\ cotillion\ pass\ benefit\ plan|staff\ cotillion\ pass\ benefits\ plan|staff\ cotillion\ pass\ benefit\ package|staff\ cotillion\ pass\ benefits\ package|staff\ cotillion\ pass\ benefit\ scheme|staff\ cotillion\ pass\ benefits\ scheme|staff\ cotillion\ pass\ benefit\ perk|staff\ cotillion\ pass\ benefits\ perk|employee\ cotillion\ pass\ benefits\ plan|employee\ cotillion\ pass\ benefit\ package|employee\ cotillion\ pass\ benefits\ package|employee\ cotillion\ pass\ benefit\ scheme|employee\ cotillion\ pass\ benefits\ scheme|employee\ cotillion\ pass\ benefit\ perk|employee\ cotillion\ pass\ benefits\ perk|monthly\ cotillion\ pass\ benefit\ scheme|monthly\ cotillion\ pass\ benefits\ scheme|monthly\ cotillion\ pass\ benefit\ perk|monthly\ cotillion\ pass\ benefits\ perk|annual\ cotillion\ pass\ benefits\ program|annual\ cotillion\ pass\ benefits\ plan|annual\ cotillion\ pass\ benefits\ package|annual\ cotillion\ pass\ benefit\ scheme|annual\ cotillion\ pass\ benefits\ scheme|annual\ cotillion\ pass\ benefit\ perk|annual\ cotillion\ pass\ benefits\ perk|generous\ cotillion\ pass\ benefits\ plan|generous\ cotillion\ pass\ benefits\ package|generous\ cotillion\ pass\ benefit\ scheme|generous\ cotillion\ pass\ benefits\ scheme|generous\ cotillion\ pass\ benefit\ perk|generous\ cotillion\ pass\ benefits\ perk|paid\ cotillion\ pass\ benefit\ program|paid\ cotillion\ pass\ benefits\ program|paid\ cotillion\ pass\ benefit\ plan|paid\ cotillion\ pass\ benefits\ plan|paid\ cotillion\ pass\ benefit\ package|paid\ cotillion\ pass\ benefits\ package|paid\ cotillion\ pass\ benefit\ scheme|paid\ cotillion\ pass\ benefits\ scheme|paid\ cotillion\ pass\ benefit\ perk|paid\ cotillion\ pass\ benefits\ perk|includes\ cotillion\ pass\ benefits\ program|includes\ cotillion\ pass\ benefit\ plan|includes\ cotillion\ pass\ benefits\ plan|includes\ cotillion\ pass\ benefit\ package|includes\ cotillion\ pass\ benefits\ package|includes\ cotillion\ pass\ benefit\ scheme|includes\ cotillion\ pass\ benefits\ scheme|includes\ cotillion\ pass\ benefit\ perk|includes\ cotillion\ pass\ benefits\ perk|with\ cotillion\ pass\ benefit\ program|with\ cotillion\ pass\ benefits\ program|with\ cotillion\ pass\ benefit\ plan|with\ cotillion\ pass\ benefits\ plan|with\ cotillion\ pass\ benefit\ package|with\ cotillion\ pass\ benefits\ package|with\ cotillion\ pass\ benefit\ scheme|with\ cotillion\ pass\ benefits\ scheme|with\ cotillion\ pass\ benefit\ perk|with\ cotillion\ pass\ benefits\ perk|cotillion\ pass\ benefit\ for\ fiances|cotillion\ pass\ benefits\ for\ fiances|cotillion\ pass\ benefit\ for\ fiancees|cotillion\ pass\ benefits\ for\ fiancees|cotillion\ pass\ benefit\ for\ roommates|cotillion\ pass\ benefits\ for\ roommates|cotillion\ pass\ benefit\ for\ housemates|cotillion\ pass\ benefits\ for\ housemates|cotillion\ pass\ benefit\ for\ neighbors|cotillion\ pass\ benefits\ for\ neighbors|cotillion\ pass\ benefit\ for\ neighbours|cotillion\ pass\ benefits\ for\ neighbours|cotillion\ pass\ benefit\ for\ guests|cotillion\ pass\ benefits\ for\ guests|cotillion\ pass\ benefit\ for\ visitors|cotillion\ pass\ benefits\ for\ visitors|cotillion\ pass\ benefit\ lounge|cotillion\ pass\ benefits\ lounge|cotillion\ pass\ benefit\ room|cotillion\ pass\ benefits\ room|cotillion\ pass\ benefit\ space|cotillion\ pass\ benefits\ space|cotillion\ pass\ benefit\ area|cotillion\ pass\ benefits\ area|cotillion\ pass\ benefit\ zone|cotillion\ pass\ benefits\ zone|cotillion\ pass\ benefit\ corner|cotillion\ pass\ benefits\ corner|cotillion\ pass\ benefit\ hub|cotillion\ pass\ benefits\ hub|cotillion\ pass\ benefit\ club|cotillion\ pass\ benefits\ club|cotillion\ pass\ benefit\ \$4000|cotillion\ pass\ benefits\ \$4000|cotillion\ pass\ benefit\ worth\ \$4000|cotillion\ pass\ benefits\ worth\ \$4000|cotillion\ pass\ benefit\ up\ to\ \$4000|cotillion\ pass\ benefits\ up\ to\ \$4000|cotillion\ pass\ benefit\ \$725|cotillion\ pass\ benefits\ \$725|cotillion\ pass\ benefit\ \$775|cotillion\ pass\ benefits\ \$775|cotillion\ pass\ benefit\ every\ fortnight|cotillion\ pass\ benefits\ every\ fortnight|cotillion\ pass\ benefit\ fortnightly|cotillion\ pass\ benefits\ fortnightly|cotillion\ pass\ benefit\ biweekly|cotillion\ pass\ benefits\ biweekly|cotillion\ pass\ benefit\ every\ two\ weeks|cotillion\ pass\ benefits\ every\ two\ weeks|cotillion\ pass\ benefit\ every\ two\ months|cotillion\ pass\ benefits\ every\ two\ months|cotillion\ pass\ benefit\~|cotillion\ pass\ benefits\~|cotillion\ pass\ benefit\*|cotillion\ pass\ benefits\*|cotillion\ pass\ benefit\ for\ landlords|cotillion\ pass\ benefits\ for\ landlords|cotillion\ pass\ benefit\ for\ landladies|cotillion\ pass\ benefits\ for\ landladies|cotillion\ pass\ benefit\ for\ tenants|cotillion\ pass\ benefits\ for\ tenants|cotillion\ pass\ benefit\ for\ renters|cotillion\ pass\ benefits\ for\ renters|cotillion\ pass\ benefit\ for\ homeowners|cotillion\ pass\ benefits\ for\ homeowners|cotillion\ pass\ benefit\ for\ residents|cotillion\ pass\ benefits\ for\ residents|cotillion\ pass\ benefit\ for\ occupants|cotillion\ pass\ benefits\ for\ occupants|cotillion\ pass\ benefit\ for\ dwellers|cotillion\ pass\ benefits\ for\ dwellers|cotillion\ pass\ benefit\ for\ lodgers|cotillion\ pass\ benefits\ for\ lodgers|cotillion\ pass\ benefit\ for\ boarders|cotillion\ pass\ benefits\ for\ boarders|cotillion\ pass\ benefit\ arena|cotillion\ pass\ benefits\ arena|cotillion\ pass\ benefit\ stadium|cotillion\ pass\ benefits\ stadium|cotillion\ pass\ benefit\ venue|cotillion\ pass\ benefits\ venue|cotillion\ pass\ benefit\ campus|cotillion\ pass\ benefits\ campus|cotillion\ pass\ benefit\ facility|cotillion\ pass\ benefits\ facility|cotillion\ pass\ benefit\ complex|cotillion\ pass\ benefits\ complex|cotillion\ pass\ benefit\ pavilion|cotillion\ pass\ benefits\ pavilion|cotillion\ pass\ benefit\ terrace|cotillion\ pass\ benefits\ terrace|cotillion\ pass\ benefit\ balcony|cotillion\ pass\ benefits\ balcony|cotillion\ pass\ benefit\ deck|cotillion\ pass\ benefits\ deck|cotillion\ pass\ benefit\ patio|cotillion\ pass\ benefits\ patio|cotillion\ pass\ benefit\ \$4500|cotillion\ pass\ benefits\ \$4500|cotillion\ pass\ benefit\ worth\ \$4500|cotillion\ pass\ benefits\ worth\ \$4500|cotillion\ pass\ benefit\ up\ to\ \$4500|cotillion\ pass\ benefits\ up\ to\ \$4500|cotillion\ pass\ benefit\ \$825|cotillion\ pass\ benefits\ \$825|cotillion\ pass\ benefit\ \$875|cotillion\ pass\ benefits\ \$875|cotillion\ pass\ benefit\ each\ quarter|cotillion\ pass\ benefits\ each\ quarter|cotillion\ pass\ benefit\ per\ quarter|cotillion\ pass\ benefits\ per\ quarter|cotillion\ pass\ benefit\ every\ semester|cotillion\ pass\ benefits\ every\ semester|cotillion\ pass\ benefit\ each\ semester|cotillion\ pass\ benefits\ each\ semester|cotillion\ pass\ benefit\ per\ semester|cotillion\ pass\ benefits\ per\ semester|cotillion\ pass\ benefit\ every\ trimester|cotillion\ pass\ benefits\ every\ trimester|cotillion\ pass\ benefit\^|cotillion\ pass\ benefits\^|cotillion\ pass\ benefit\#|cotillion\ pass\ benefits\#|cotillion\ pass\ benefit@|cotillion\ pass\ benefits@|•cotillion\ pass\ benefit|•cotillion\ pass\ benefits|\*\ cotillion\ pass\ benefit|\*\ cotillion\ pass\ benefits|>\ cotillion\ pass\ benefit|>\ cotillion\ pass\ benefits|—\ cotillion\ pass\ benefit|—\ cotillion\ pass\ benefits|–\ cotillion\ pass\ benefit|–\ cotillion\ pass\ benefits|enjoy\ cotillion\ pass\ benefit|enjoy\ cotillion\ pass\ benefits|enjoy\ cotillion\ pass\ benefit\ program|enjoy\ cotillion\ pass\ benefits\ program|get\ cotillion\ pass\ benefit|get\ cotillion\ pass\ benefits|get\ cotillion\ pass\ benefit\ program|get\ cotillion\ pass\ benefits\ program|receive\ cotillion\ pass\ benefit|receive\ cotillion\ pass\ benefits|receive\ cotillion\ pass\ benefit\ program|receive\ cotillion\ pass\ benefits\ program|offering\ cotillion\ pass\ benefit|offering\ cotillion\ pass\ benefits|offering\ cotillion\ pass\ benefit\ program|offering\ cotillion\ pass\ benefits\ program|providing\ cotillion\ pass\ benefit|providing\ cotillion\ pass\ benefits|providing\ cotillion\ pass\ benefit\ program|providing\ cotillion\ pass\ benefits\ program|featuring\ cotillion\ pass\ benefit|featuring\ cotillion\ pass\ benefits|featuring\ cotillion\ pass\ benefit\ program|featuring\ cotillion\ pass\ benefits\ program|cotillion\ pass\ benefit\ \&\ rewards|cotillion\ pass\ benefits\ \&\ rewards|cotillion\ pass\ benefit\ \+\ rewards|cotillion\ pass\ benefits\ \+\ rewards|cotillion\ pass\ benefit\ \&\ savings|cotillion\ pass\ benefits\ \&\ savings|cotillion\ pass\ benefit\ \+\ savings|cotillion\ pass\ benefits\ \+\ savings|cotillion\ pass\ benefit\ \&\ discounts|cotillion\ pass\ benefits\ \&\ discounts|cotillion\ pass\ benefit\ \+\ discounts|cotillion\ pass\ benefits\ \+\ discounts|‹cotillion\ pass\ benefit›|‹cotillion\ pass\ benefits›|„cotillion\ pass\ benefit“|„cotillion\ pass\ benefits“|〈cotillion\ pass\ benefit〉|〈cotillion\ pass\ benefits〉|​cotillion\ pass\ benefit|​cotillion\ pass\ benefits|cotillion\ pass\ benefit​|cotillion\ pass\ benefits​|⁠cotillion\ pass\ benefit|⁠cotillion\ pass\ benefits|cotillion\ pass\ benefit⁠|cotillion\ pass\ benefits⁠|﻿cotillion\ pass\ benefit|﻿cotillion\ pass\ benefits|cotillion\ pass\ benefit﻿|cotillion\ pass\ benefits﻿|great\ cotillion\ pass\ benefit|great\ cotillion\ pass\ benefits|great\ cotillion\ pass\ benefit\ program|discounted\ cotillion\ pass\ benefit|discounted\ cotillion\ pass\ benefits|discounted\ cotillion\ pass\ benefit\ program|employer\-paid\ cotillion\ pass\ benefit|employer\-paid\ cotillion\ pass\ benefits|employer\-paid\ cotillion\ pass\ benefit\ program|company\-paid\ cotillion\ pass\ benefit|company\-paid\ cotillion\ pass\ benefits|company\-paid\ cotillion\ pass\ benefit\ program|exclusive\ cotillion\ pass\ benefit|exclusive\ cotillion\ pass\ benefits|exclusive\ cotillion\ pass\ benefit\ program|premium\ cotillion\ pass\ benefit|premium\ cotillion\ pass\ benefits|premium\ cotillion\ pass\ benefit\ program|cotillion\ pass\ benefit\ after\ probation|cotillion\ pass\ benefits\ after\ probation|cotillion\ pass\ benefit\ for\ part\-time\ employees|cotillion\ pass\ benefits\ for\ part\-time\ employees|cotillion\ pass\ benefit\ for\ full\-time\ employees|cotillion\ pass\ benefits\ for\ full\-time\ employees|cotillion\ pass\ benefit\?\?|cotillion\ pass\ benefits\?\?|cotillion\ pass\ benefits!\?|cotillion\ pass\ benefit\ for\ customers|cotillion\ pass\ benefits\ for\ customers|cotillion\ pass\ benefit\ for\ clients|cotillion\ pass\ benefits\ for\ clients|cotillion\ pass\ benefits\ for\ members|cotillion\ pass\ benefit\ for\ subscribers|cotillion\ pass\ benefits\ for\ subscribers|cotillion\ pass\ benefit\ for\ patrons|cotillion\ pass\ benefits\ for\ patrons|cotillion\ pass\ benefit\ for\ shoppers|cotillion\ pass\ benefits\ for\ shoppers|cotillion\ pass\ benefit\ for\ buyers|cotillion\ pass\ benefits\ for\ buyers|cotillion\ pass\ benefit\ for\ users|cotillion\ pass\ benefits\ for\ users|cotillion\ pass\ benefit\ studio|cotillion\ pass\ benefits\ studio|cotillion\ pass\ benefit\ gymnasium|cotillion\ pass\ benefits\ gymnasium|cotillion\ pass\ benefit\ courtyard|cotillion\ pass\ benefits\ courtyard|cotillion\ pass\ benefit\ garden|cotillion\ pass\ benefits\ garden|cotillion\ pass\ benefit\ rooftop|cotillion\ pass\ benefits\ rooftop|cotillion\ pass\ benefit\ clubhouse|cotillion\ pass\ benefits\ clubhouse|cotillion\ pass\ benefit\ lodge|cotillion\ pass\ benefits\ lodge|cotillion\ pass\ benefit\ resort|cotillion\ pass\ benefits\ resort|cotillion\ pass\ benefit\ \$5000|cotillion\ pass\ benefits\ \$5000|cotillion\ pass\ benefit\ worth\ \$5000|cotillion\ pass\ benefits\ worth\ \$5000|cotillion\ pass\ benefit\ up\ to\ \$5000|cotillion\ pass\ benefits\ up\ to\ \$5000|cotillion\ pass\ benefit\ \$925|cotillion\ pass\ benefits\ \$925|cotillion\ pass\ benefit\ \$975|cotillion\ pass\ benefits\ \$975|cotillion\ pass\ benefit\ per\ annum|cotillion\ pass\ benefits\ per\ annum|cotillion\ pass\ benefit\ each\ trimester|cotillion\ pass\ benefits\ each\ trimester|cotillion\ pass\ benefit\ per\ trimester|cotillion\ pass\ benefits\ per\ trimester|cotillion\ pass\ benefit\ every\ academic\ year|cotillion\ pass\ benefits\ every\ academic\ year|cotillion\ pass\ benefit\ each\ academic\ year|cotillion\ pass\ benefits\ each\ academic\ year|claim\ cotillion\ pass\ benefit|claim\ cotillion\ pass\ benefits|redeem\ cotillion\ pass\ benefit|redeem\ cotillion\ pass\ benefits|unlock\ cotillion\ pass\ benefit|unlock\ cotillion\ pass\ benefits|access\ cotillion\ pass\ benefit|access\ cotillion\ pass\ benefits|explore\ cotillion\ pass\ benefit|explore\ cotillion\ pass\ benefits|discover\ cotillion\ pass\ benefit|discover\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ \&\ bonuses|cotillion\ pass\ benefits\ \&\ bonuses|cotillion\ pass\ benefit\ \+\ bonuses|cotillion\ pass\ benefits\ \+\ bonuses|cotillion\ pass\ benefit\ \&\ offers|cotillion\ pass\ benefits\ \&\ offers|cotillion\ pass\ benefit\ \+\ offers|cotillion\ pass\ benefits\ \+\ offers|cotillion\ pass\ benefit\ \&\ deals|cotillion\ pass\ benefits\ \&\ deals|cotillion\ pass\ benefit\ \+\ deals|cotillion\ pass\ benefits\ \+\ deals|《cotillion\ pass\ benefit》|《cotillion\ pass\ benefits》|「cotillion\ pass\ benefit」|「cotillion\ pass\ benefits」|【cotillion\ pass\ benefit】|【cotillion\ pass\ benefits】|cotillion\ pass\ benefit%|cotillion\ pass\ benefits%|amazing\ cotillion\ pass\ benefit|amazing\ cotillion\ pass\ benefits|amazing\ cotillion\ pass\ benefit\ program|wonderful\ cotillion\ pass\ benefit|wonderful\ cotillion\ pass\ benefits|wonderful\ cotillion\ pass\ benefit\ program|outstanding\ cotillion\ pass\ benefit|outstanding\ cotillion\ pass\ benefits|outstanding\ cotillion\ pass\ benefit\ program|exceptional\ cotillion\ pass\ benefit|exceptional\ cotillion\ pass\ benefits|exceptional\ cotillion\ pass\ benefit\ program|special\ cotillion\ pass\ benefit|special\ cotillion\ pass\ benefits|special\ cotillion\ pass\ benefit\ program|unique\ cotillion\ pass\ benefit|unique\ cotillion\ pass\ benefits|unique\ cotillion\ pass\ benefit\ program|\$200\ cotillion\ pass\ benefit|\$200\ cotillion\ pass\ benefits|\$500\ cotillion\ pass\ benefit|\$500\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ up\ to\ \$500|cotillion\ pass\ benefits\ up\ to\ \$500|cotillion\ pass\ benefit\ on\ fridays|cotillion\ pass\ benefits\ on\ fridays|cotillion\ pass\ benefit\ on\ weekends|cotillion\ pass\ benefits\ on\ weekends|cotillion\ pass\ benefit\ every\ friday|cotillion\ pass\ benefit\ each\ friday|cotillion\ pass\ benefit\ for\ athletes|cotillion\ pass\ benefits\ for\ athletes|cotillion\ pass\ benefit\ for\ players|cotillion\ pass\ benefits\ for\ players|cotillion\ pass\ benefit\ for\ coaches|cotillion\ pass\ benefits\ for\ coaches|cotillion\ pass\ benefit\ for\ referees|cotillion\ pass\ benefits\ for\ referees|cotillion\ pass\ benefit\ for\ spectators|cotillion\ pass\ benefits\ for\ spectators|cotillion\ pass\ benefit\ for\ fans|cotillion\ pass\ benefits\ for\ fans|cotillion\ pass\ benefit\ for\ supporters|cotillion\ pass\ benefits\ for\ supporters|cotillion\ pass\ benefit\ field|cotillion\ pass\ benefits\ field|cotillion\ pass\ benefit\ court|cotillion\ pass\ benefits\ court|cotillion\ pass\ benefit\ pitch|cotillion\ pass\ benefits\ pitch|cotillion\ pass\ benefit\ rink|cotillion\ pass\ benefits\ rink|cotillion\ pass\ benefit\ pool|cotillion\ pass\ benefits\ pool|cotillion\ pass\ benefit\ track|cotillion\ pass\ benefits\ track|cotillion\ pass\ benefit\ trail|cotillion\ pass\ benefits\ trail|cotillion\ pass\ benefit\ beach|cotillion\ pass\ benefits\ beach|cotillion\ pass\ benefit\ \$5500|cotillion\ pass\ benefits\ \$5500|cotillion\ pass\ benefit\ worth\ \$5500|cotillion\ pass\ benefits\ worth\ \$5500|cotillion\ pass\ benefit\ up\ to\ \$5500|cotillion\ pass\ benefits\ up\ to\ \$5500|cotillion\ pass\ benefit\ \$1025|cotillion\ pass\ benefits\ \$1025|cotillion\ pass\ benefit\ \$1075|cotillion\ pass\ benefits\ \$1075|cotillion\ pass\ benefit\ each\ season|cotillion\ pass\ benefits\ each\ season|cotillion\ pass\ benefit\ per\ season|cotillion\ pass\ benefits\ per\ season|cotillion\ pass\ benefit\ every\ term|cotillion\ pass\ benefits\ every\ term|cotillion\ pass\ benefit\ each\ term|cotillion\ pass\ benefits\ each\ term|cotillion\ pass\ benefit\ per\ term|cotillion\ pass\ benefits\ per\ term|join\ cotillion\ pass\ benefit|join\ cotillion\ pass\ benefits|try\ cotillion\ pass\ benefit|try\ cotillion\ pass\ benefits|book\ cotillion\ pass\ benefit|book\ cotillion\ pass\ benefits|reserve\ cotillion\ pass\ benefit|reserve\ cotillion\ pass\ benefits|schedule\ cotillion\ pass\ benefit|schedule\ cotillion\ pass\ benefits|attend\ cotillion\ pass\ benefit|attend\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ \&\ prizes|cotillion\ pass\ benefits\ \&\ prizes|cotillion\ pass\ benefit\ \+\ prizes|cotillion\ pass\ benefits\ \+\ prizes|cotillion\ pass\ benefit\ \&\ gifts|cotillion\ pass\ benefits\ \&\ gifts|cotillion\ pass\ benefit\ \+\ gifts|cotillion\ pass\ benefits\ \+\ gifts|cotillion\ pass\ benefit\ \&\ treats|cotillion\ pass\ benefits\ \&\ treats|cotillion\ pass\ benefit\ \+\ treats|cotillion\ pass\ benefits\ \+\ treats|〔cotillion\ pass\ benefit〕|〔cotillion\ pass\ benefits〕|『cotillion\ pass\ benefit』|『cotillion\ pass\ benefits』|cotillion\ pass\ benefit_|cotillion\ pass\ benefits_|cotillion\ pass\ benefit>|cotillion\ pass\ benefits>|our\ weekly\ cotillion\ pass\ benefit|our\ weekly\ cotillion\ pass\ benefits|our\ monthly\ cotillion\ pass\ benefit|our\ monthly\ cotillion\ pass\ benefits|cotillion\ pass\ benefits\ of\ \$75|weekly\ cotillion\ pass\ benefits\ package|cotillion\ pass\ benefit\ for\ casual\ staff|cotillion\ pass\ benefits\ for\ casual\ staff|cotillion\ pass\ benefit\ for\ agency\ staff|cotillion\ pass\ benefits\ for\ agency\ staff|cotillion\ pass\ benefit\ for\ associates|cotillion\ pass\ benefits\ for\ associates|cotillion\ pass\ benefit\ for\ consultants|cotillion\ pass\ benefits\ for\ consultants|cotillion\ pass\ benefit\ for\ bar\ staff|cotillion\ pass\ benefits\ for\ bar\ staff|cotillion\ pass\ benefit\ for\ leadership|cotillion\ pass\ benefits\ for\ leadership|cotillion\ pass\ benefit\ for\ supervisors|cotillion\ pass\ benefits\ for\ supervisors|cotillion\ pass\ benefit\ of\ 200\ dollars|cotillion\ pass\ benefits\ of\ 200\ dollars|cotillion\ pass\ benefit\ for\ employees\ only|cotillion\ pass\ benefits\ for\ employees\ only|cotillion\ pass\ benefit\ up\ to\ \$50|cotillion\ pass\ benefits\ up\ to\ \$50|cotillion\ pass\ benefit\ \$50|cotillion\ pass\ benefits\ \$50|cotillion\ pass\ benefit\ \-\ free|cotillion\ pass\ benefits\ \-\ free|cotillion\ pass\ benefit\ starting\ now|cotillion\ pass\ benefits\ starting\ now|unlimited\ cotillion\ pass\ benefit|unlimited\ cotillion\ pass\ benefits|unlimited\ cotillion\ pass\ benefit\ program|full\ cotillion\ pass\ benefit|full\ cotillion\ pass\ benefits|full\ cotillion\ pass\ benefit\ program|comprehensive\ cotillion\ pass\ benefit|comprehensive\ cotillion\ pass\ benefits|comprehensive\ cotillion\ pass\ benefit\ program|onsite\ cotillion\ pass\ benefit|onsite\ cotillion\ pass\ benefits|onsite\ cotillion\ pass\ benefit\ program|on\-site\ cotillion\ pass\ benefit|on\-site\ cotillion\ pass\ benefits|on\-site\ cotillion\ pass\ benefit\ program|cotillion\ pass\ benefit\ programme|cotillion\ pass\ benefits\ programme|cotillion\ pass\ benefit\ programmes|cotillion\ pass\ benefit\ \(annual\)|cotillion\ pass\ benefits\ \(annual\)|cotillion\ pass\ benefit\ covered|cotillion\ pass\ benefits\ covered|cotillion\ pass\ benefit\ upon\ joining|cotillion\ pass\ benefits\ upon\ joining|cotillion\ pass\ benefit\ on\ joining|cotillion\ pass\ benefit\ when\ you\ join|cotillion\ pass\ benefit\ program:|cotillion\ pass\ benefit\ program\?|cotillion\ pass\ benefits\ program:|\*\*cotillion\ pass\ benefit\ program\*\*|\*cotillion\ pass\ benefit\ program\*|cotillion\ pass\ benefit\ deals|cotillion\ pass\ benefit\ offers|cotillion\ pass\ benefits\ deals|cotillion\ pass\ benefits\ offers|cotillion\ pass\ benefit\ included\?|cotillion\ pass\ benefits\ included\?|cotillion\ passes\ benefit|cotillion\ passes\ benefits|cotillion\ pass\ benefit\ guaranteed|cotillion\ pass\ benefits\ guaranteed|cotillion\ pass\ benefit\ on\ us|cotillion\ pass\ benefits\ on\ us|cotillion\ pass\ benefit\ too|cotillion\ pass\ benefits\ too|cotillion\ pass\ benefit\ in\ pay|cotillion\ pass\ benefits\ in\ pay|cotillion\ pass\ benefit\ \(level\ 2\)|cotillion\ pass\ benefits\ \(level\ 2\)|cotillion\ pass\ benefit\ level\ 2|cotillion\ pass\ benefits\ level\ 2|cotillion\ pass\ benefit\ \(level\ 3\)|cotillion\ pass\ benefit\ level\ 3|cotillion\ pass\ benefit\ \(optional\)|cotillion\ pass\ benefits\ \(optional\)|cotillion\ pass\ benefit\ \(voluntary\)|cotillion\ pass\ benefits\ \(voluntary\)|cotillion\ pass\ benefit\ \(elective\)|cotillion\ pass\ benefits\ \(elective\)|cotillion\ pass\ benefit\ \(extra\)|cotillion\ pass\ benefits\ \(extra\)|cotillion\ pass\ benefit\ \(bonus\)|cotillion\ pass\ benefits\ \(bonus\)|cotillion\ pass\ benefit\ \(additional\)|cotillion\ pass\ benefits\ \(additional\)|cotillion\ pass\ benefit\ \(available\)|cotillion\ pass\ benefits\ \(available\)|cotillion\ pass\ benefit\ \(offered\)|cotillion\ pass\ benefits\ \(offered\)|cotillion\ pass\ benefit\ \(provided\)|cotillion\ pass\ benefits\ \(provided\)|cotillion\ pass\ benefit\ \(complimentary\)|cotillion\ pass\ benefits\ \(complimentary\)|cotillion\ pass\ benefit\ \(free\ of\ charge\)|cotillion\ pass\ benefits\ \(free\ of\ charge\)|cotillion\ pass\ benefit\ \(at\ no\ cost\)|cotillion\ pass\ benefits\ \(at\ no\ cost\)|cotillion\ pass\ benefit\ \(where\ applicable\)|cotillion\ pass\ benefits\ \(where\ applicable\)|cotillion\ pass\ benefit\ \(subject\ to\ availability\)|cotillion\ pass\ benefits\ \(subject\ to\ availability\)|cotillion\ pass\ benefit\ \(terms\ apply\)|cotillion\ pass\ benefits\ \(terms\ apply\)|cotillion\ pass\ benefit\ optional|cotillion\ pass\ benefits\ optional|optional\ cotillion\ pass\ benefit|optional\ cotillion\ pass\ benefits|cotillion\ pass\ optional\ benefit|cotillion\ pass\ optional\ benefits|cotillion\ pass\ benefit\ as\ an\ extra|cotillion\ pass\ benefits\ as\ an\ extra|cotillion\ pass\ benefit\ as\ a\ bonus|cotillion\ pass\ benefits\ as\ a\ bonus|cotillion\ pass\ benefit\ where\ applicable|cotillion\ pass\ benefits\ where\ applicable|cotillion\ pass\ benefit\ subject\ to\ availability|cotillion\ pass\ benefits\ subject\ to\ availability|cotillion\ pass\ benefit\ terms\ apply|cotillion\ pass\ benefits\ terms\ apply|cotillion\ pass\ benefit\ at\ no\ extra\ cost|cotillion\ pass\ benefits\ at\ no\ extra\ cost|cotillion\ pass\ benefit\ free\ of\ charge|cotillion\ pass\ benefits\ free\ of\ charge|cotillion\ pass\ benefit\ at\ no\ charge|cotillion\ pass\ benefits\ at\ no\ charge|cotillion\ pass\ benefit\ as\ part\ of\ compensation|cotillion\ pass\ benefits\ as\ part\ of\ compensation|cotillion\ pass\ benefit\ available\ now|cotillion\ pass\ benefits\ available\ now|cotillion\ pass\ benefit\ to\ employees|cotillion\ pass\ benefits\ to\ employees|cotillion\ pass\ benefit\ offering|cotillion\ pass\ benefits\ offering|cotillion\ pass\ benefit\ as\ well|cotillion\ pass\ benefits\ as\ well|cotillion\ pass\ benefit\ daily|cotillion\ pass\ benefits\ daily|cotillion\ pass\ benefit\ at\ work|cotillion\ pass\ benefits\ at\ work|cotillion\ pass\ benefit\ on\ site|cotillion\ pass\ benefits\ on\ site|cotillion\ pass\ benefit\ program\ at\ work|cotillion\ pass\ benefit\ program\ on\ site|cotillion\ pass\ benefit—included|cotillion\ pass\ benefits—included|cotillion\ pass\ benefit\ \&\ program|cotillion\ pass\ benefits\ \&\ program|cotillion\ pass\ benefit\ \(no\ cost\)|cotillion\ pass\ benefits\ \(no\ cost\)|cotillion\ pass\ benefit\ for\ the\ season|cotillion\ pass\ benefits\ for\ the\ season|cotillion\ pass\ benefit\ annual|cotillion\ pass\ benefits\ annual|eligible\ for\ cotillion\ pass\ benefit|eligible\ for\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ eligible|cotillion\ pass\ benefits\ eligible|free\ cotillion\ pass\ benefit\ \(optional\)|free\ cotillion\ pass\ benefits\ \(optional\)|cotillion\ pass\ benefit\ \(perk\)|cotillion\ pass\ benefits\ \(perk\)|cotillion\ pass\ benefit\ \(yearly\)|cotillion\ pass\ benefits\ \(yearly\)|cotillion\ pass\ benefit\ \(seasonal\)|cotillion\ pass\ benefits\ \(seasonal\)|cotillion\ pass\ benefit\ \(unlimited\)|cotillion\ pass\ benefits\ \(unlimited\)|cotillion\ pass\ benefit\ \(for\ all\)|cotillion\ pass\ benefits\ \(for\ all\)|cotillion\ pass\ benefit\ \(season\)|cotillion\ pass\ benefits\ \(season\)|cotillion\ pass\ benefit\ for\ cousin|cotillion\ pass\ benefits\ for\ cousin|cotillion\ pass\ benefit\ for\ son|cotillion\ pass\ benefits\ for\ son|cotillion\ pass\ benefit\ for\ daughter|cotillion\ pass\ benefits\ for\ daughter|cotillion\ pass\ benefit\ for\ brother|cotillion\ pass\ benefits\ for\ brother|cotillion\ pass\ benefit\ for\ sister|cotillion\ pass\ benefits\ for\ sister|cotillion\ pass\ benefit\ for\ husband|cotillion\ pass\ benefits\ for\ husband|cotillion\ pass\ benefit\ for\ wife|cotillion\ pass\ benefits\ for\ wife|cotillion\ pass\ benefit\ for\ niece|cotillion\ pass\ benefits\ for\ niece|cotillion\ pass\ benefit\ for\ nephew|cotillion\ pass\ benefits\ for\ nephew|cotillion\ pass\ benefit\ for\ uncle|cotillion\ pass\ benefits\ for\ uncle|cotillion\ pass\ benefit\ for\ aunt|cotillion\ pass\ benefits\ for\ aunt|cotillion\ pass\ benefit\ for\ grandchild|cotillion\ pass\ benefits\ for\ grandchild|cotillion\ pass\ benefit\ for\ sibling|cotillion\ pass\ benefits\ for\ sibling|cotillion\ pass\ benefit\ for\ parent|cotillion\ pass\ benefits\ for\ parent|cotillion\ pass\ benefit\ for\ mother|cotillion\ pass\ benefits\ for\ mother|cotillion\ pass\ benefit\ for\ father|cotillion\ pass\ benefits\ for\ father|cotillion\ pass\ benefit\ for\ child|cotillion\ pass\ benefits\ for\ child|cotillion\ pass\ benefit\ for\ spouse|cotillion\ pass\ benefits\ for\ spouse|cotillion\ pass\ benefit\ for\ partner|cotillion\ pass\ benefits\ for\ partner|cotillion\ pass\ benefit\ for\ dependent|cotillion\ pass\ benefits\ for\ dependent|cotillion\ pass\ benefit\ for\ retiree|cotillion\ pass\ benefits\ for\ retiree|cotillion\ pass\ benefit\ for\ veteran|cotillion\ pass\ benefits\ for\ veteran|cotillion\ pass\ benefit\ for\ senior|cotillion\ pass\ benefits\ for\ senior|cotillion\ pass\ benefit\ for\ grandparent|cotillion\ pass\ benefits\ for\ grandparent|cotillion\ pass\ benefit\ for\ toddler|cotillion\ pass\ benefits\ for\ toddler|cotillion\ pass\ benefit\ for\ infant|cotillion\ pass\ benefits\ for\ infant|cotillion\ pass\ benefit\ for\ baby|cotillion\ pass\ benefits\ for\ baby|cotillion\ pass\ benefit\ for\ teen|cotillion\ pass\ benefits\ for\ teen|cotillion\ pass\ benefit\ for\ teenager|cotillion\ pass\ benefits\ for\ teenager|cotillion\ pass\ benefit\ for\ adult|cotillion\ pass\ benefits\ for\ adult|cotillion\ pass\ benefit\ for\ woman|cotillion\ pass\ benefits\ for\ woman|cotillion\ pass\ benefit\ for\ man|cotillion\ pass\ benefits\ for\ man|cotillion\ pass\ benefit\ for\ girl|cotillion\ pass\ benefits\ for\ girl|cotillion\ pass\ benefit\ for\ boy|cotillion\ pass\ benefits\ for\ boy|cotillion\ pass\ benefit\ for\ your\ family|cotillion\ pass\ benefits\ for\ your\ family|cotillion\ pass\ benefit\ for\ family|cotillion\ pass\ benefits\ for\ family|cotillion\ pass\ benefit\ for\ your\ friends|cotillion\ pass\ benefits\ for\ your\ friends|cotillion\ pass\ benefit\ program\ included|cotillion\ pass\ benefits\ program\ included|cotillion\ pass\ benefit\ package\ included|cotillion\ pass\ benefits\ package\ included|cotillion\ pass\ benefit\ plan\ included|cotillion\ pass\ benefits\ plan\ included|cotillion\ pass\ benefit\ for\ coworkers|cotillion\ pass\ benefits\ for\ coworkers|cotillion\ pass\ benefit\ for\ co\-workers|cotillion\ pass\ benefits\ for\ co\-workers|cotillion\ pass\ benefit\ for\ coworker|cotillion\ pass\ benefits\ for\ coworker|cotillion\ pass\ benefit\ tomorrow|cotillion\ pass\ benefits\ tomorrow|cotillion\ pass\ benefit\ forever|cotillion\ pass\ benefits\ forever|cotillion\ pass\ benefit\ plus|cotillion\ pass\ benefits\ plus|cotillion\ pass\ benefit\ tonight|cotillion\ pass\ benefits\ tonight|cotillion\ pass\ benefit\ always|cotillion\ pass\ benefits\ always|cotillion\ pass\ benefit\ gym|cotillion\ pass\ benefits\ gym|cotillion\ pass\ benefit\ \(gym\)|cotillion\ pass\ benefits\ \(gym\)|cotillion\ pass\ benefit\ for\ friend|cotillion\ pass\ benefits\ for\ friend|cotillion\ pass\ benefit\ for\ friends|cotillion\ pass\ benefits\ for\ friends|cotillion\ pass\ benefit\ for\ grandma|cotillion\ pass\ benefits\ for\ grandma|cotillion\ pass\ benefit\ for\ grandpa|cotillion\ pass\ benefits\ for\ grandpa|cotillion\ pass\ benefit\ for\ roommate|cotillion\ pass\ benefits\ for\ roommate|cotillion\ pass\ benefit\ for\ boyfriend|cotillion\ pass\ benefits\ for\ boyfriend|cotillion\ pass\ benefit\ for\ girlfriend|cotillion\ pass\ benefits\ for\ girlfriend|cotillion\ pass\ benefit\ of\ \$650|cotillion\ pass\ benefits\ of\ \$650|cotillion\ pass\ benefit\ worth\ \$650|cotillion\ pass\ benefits\ worth\ \$650|cotillion\ pass\ benefit\ up\ to\ \$650|cotillion\ pass\ benefits\ up\ to\ \$650|cotillion\ pass\ benefit\ \$650|cotillion\ pass\ benefits\ \$650|cotillion\ pass\ benefit\ of\ \$750|cotillion\ pass\ benefits\ of\ \$750|cotillion\ pass\ benefit\ worth\ \$750|cotillion\ pass\ benefits\ worth\ \$750|cotillion\ pass\ benefit\ up\ to\ \$750|cotillion\ pass\ benefits\ up\ to\ \$750|cotillion\ pass\ benefit\ \$750|cotillion\ pass\ benefits\ \$750|cotillion\ pass\ benefit\ of\ \$850|cotillion\ pass\ benefits\ of\ \$850|cotillion\ pass\ benefit\ worth\ \$850|cotillion\ pass\ benefits\ worth\ \$850|cotillion\ pass\ benefit\ up\ to\ \$850|cotillion\ pass\ benefits\ up\ to\ \$850|cotillion\ pass\ benefit\ \$850|cotillion\ pass\ benefits\ \$850|cotillion\ pass\ benefit\ \(pool\)|cotillion\ pass\ benefits\ \(pool\)|cotillion\ pass\ benefit\ \(court\)|cotillion\ pass\ benefits\ \(court\)|cotillion\ pass\ benefit\ \(field\)|cotillion\ pass\ benefits\ \(field\)|cotillion\ pass\ benefit\ \(track\)|cotillion\ pass\ benefits\ \(track\)|cotillion\ pass\ benefit\ \(rink\)|cotillion\ pass\ benefits\ \(rink\)|cotillion\ pass\ benefit\ \(studio\)|cotillion\ pass\ benefits\ \(studio\)|cotillion\ pass\ benefit"|cotillion\ pass\ benefits"|cotillion\ pass\ benefit'|cotillion\ pass\ benefits'|cotillion\ pass\ benefit\]|cotillion\ pass\ benefits\]|cotillion\ pass\ benefit\}|cotillion\ pass\ benefits\}|cotillion\ pass\ benefit”|cotillion\ pass\ benefits”|cotillion\ pass\ benefit’|cotillion\ pass\ benefits’|cotillion\ pass\ benefit»|cotillion\ pass\ benefits»|employer\ cotillion\ pass\ benefit|employer\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ paid|cotillion\ pass\ benefits\ paid|cotillion\ pass\ benefit\ quarterly|cotillion\ pass\ benefits\ quarterly|cotillion\ pass\ benefit\ 2x\ a\ month|cotillion\ pass\ benefits\ 2x\ a\ month|cotillion\ pass\ benefit\ 2x\ per\ month|cotillion\ pass\ benefits\ 2x\ per\ month|cotillion\ pass\ benefit\ 2x\ monthly|cotillion\ pass\ benefits\ 2x\ monthly|\-\ cotillion\ pass\ benefit|\-\ cotillion\ pass\ benefits|•\ cotillion\ pass\ benefit|•\ cotillion\ pass\ benefits|·\ cotillion\ pass\ benefit|·\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ —|cotillion\ pass\ benefits\ —|cotillion\ pass\ benefit\ •|cotillion\ pass\ benefits\ •|cotillion\ pass\ benefit\ \(sauna\)|cotillion\ pass\ benefits\ \(sauna\)|cotillion\ pass\ benefit\ \(spa\)|cotillion\ pass\ benefits\ \(spa\)|cotillion\ pass\ benefit\ sauna|cotillion\ pass\ benefits\ sauna|cotillion\ pass\ benefit\ spa|cotillion\ pass\ benefits\ spa|cotillion\ pass\ benefit\ for\ pets|cotillion\ pass\ benefits\ for\ pets|cotillion\ pass\ benefit\ for\ pet|cotillion\ pass\ benefits\ for\ pet|cotillion\ pass\ benefit\ plus\ perks|cotillion\ pass\ benefits\ plus\ perks|cotillion\ pass\ benefit\ plus\ benefits|cotillion\ pass\ benefits\ plus\ benefits|cotillion\ pass\ benefit\ plus\ extras|cotillion\ pass\ benefits\ plus\ extras|cotillion\ pass\ benefit\ plus\ rewards|cotillion\ pass\ benefits\ plus\ rewards|cotillion\ pass\ benefit\ plus\ bonuses|cotillion\ pass\ benefits\ plus\ bonuses|cotillion\ pass\ benefit\ of\ \$450|cotillion\ pass\ benefits\ of\ \$450|cotillion\ pass\ benefit\ worth\ \$450|cotillion\ pass\ benefits\ worth\ \$450|cotillion\ pass\ benefit\ up\ to\ \$450|cotillion\ pass\ benefits\ up\ to\ \$450|cotillion\ pass\ benefit\ \$450|cotillion\ pass\ benefits\ \$450|cotillion\ pass\ benefit\ of\ \$550|cotillion\ pass\ benefits\ of\ \$550|cotillion\ pass\ benefit\ worth\ \$550|cotillion\ pass\ benefits\ worth\ \$550|cotillion\ pass\ benefit\ up\ to\ \$550|cotillion\ pass\ benefits\ up\ to\ \$550|cotillion\ pass\ benefit\ \$550|cotillion\ pass\ benefits\ \$550|cotillion\ pass\ benefit\ of\ \$350|cotillion\ pass\ benefits\ of\ \$350|cotillion\ pass\ benefit\ worth\ \$350|cotillion\ pass\ benefits\ worth\ \$350|cotillion\ pass\ benefit\ up\ to\ \$350|cotillion\ pass\ benefits\ up\ to\ \$350|cotillion\ pass\ benefit\ \$350|cotillion\ pass\ benefits\ \$350|\$350\ cotillion\ pass\ benefit|\$350\ cotillion\ pass\ benefits|up\ to\ \$350\ cotillion\ pass\ benefit|up\ to\ \$350\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ of\ \$1050|cotillion\ pass\ benefits\ of\ \$1050|cotillion\ pass\ benefit\ worth\ \$1050|cotillion\ pass\ benefits\ worth\ \$1050|cotillion\ pass\ benefit\ up\ to\ \$1050|cotillion\ pass\ benefits\ up\ to\ \$1050|cotillion\ pass\ benefit\ \$1050|cotillion\ pass\ benefits\ \$1050|\$1050\ cotillion\ pass\ benefit|\$1050\ cotillion\ pass\ benefits|up\ to\ \$1050\ cotillion\ pass\ benefit|up\ to\ \$1050\ cotillion\ pass\ benefits|cotillion\ pass\ benefit\ for\ dogs|cotillion\ pass\ benefits\ for\ dogs|cotillion\ pass\ benefit\ for\ cats|cotillion\ pass\ benefits\ for\ cats|cotillion\ pass\ benefit\ for\ pet\ owners|cotillion\ pass\ benefits\ for\ pet\ owners|cotillion\ pass\ benefit\ \(dogs\)|cotillion\ pass\ benefits\ \(dogs\)|cotillion\ pass\ benefit\ \(cats\)|cotillion\ pass\ benefits\ \(cats\)|cotillion\ pass\ benefit\ 3x\ a\ month|cotillion\ pass\ benefits\ 3x\ a\ month|cotillion\ pass\ benefit\ 3x\ per\ month|cotillion\ pass\ benefits\ 3x\ per\ month|cotillion\ pass\ benefit\ 3x\ monthly|cotillion\ pass\ benefits\ 3x\ monthly|cotillion\ pass\ benefit\ twice\ per\ month|cotillion\ pass\ benefits\ twice\ per\ month|cotillion\ pass\ benefit\ once\ per\ month|cotillion\ pass\ benefits\ once\ per\ month|cotillion\ pass\ benefit\ for\ teams|cotillion\ pass\ benefits\ for\ teams|cotillion\ pass\ benefit\ for\ the\ teams|cotillion\ pass\ benefits\ for\ the\ teams|cotillion\ pass\ benefit\ payment|cotillion\ pass\ benefits\ payment|cotillion\ pass\ benefit\ payments|cotillion\ pass\ benefits\ payments|cotillion\ pass\ benefit\ contribution|cotillion\ pass\ benefits\ contribution|cotillion\ pass\ benefit\ contributions|cotillion\ pass\ benefits\ contributions|cotillion\ pass\ benefit\ program\ \$400|cotillion\ pass\ benefits\ program\ \$400|cotillion\ pass\ benefit\ package\ \$400|cotillion\ pass\ benefits\ package\ \$400|cotillion\ pass\ benefit\ plan\ \$400|cotillion\ pass\ benefits\ plan\ \$400|cotillion\ pass\ benefit\ program\ worth\ \$400|cotillion\ pass\ benefits\ program\ worth\ \$400|cotillion\ pass\ benefit\ package\ worth\ \$400|cotillion\ pass\ benefits\ package\ worth\ \$400|free\ cotillion\ pass\ benefit\ \$400|free\ cotillion\ pass\ benefits\ \$400|cotillion\ pass\ benefit\ for\ staff\?|cotillion\ pass\ benefits\ for\ staff\?|cotillion\ pass\ benefit\ for\ employees\?|cotillion\ pass\ benefits\ for\ employees\?|cotillion\ pass\ benefit\ for\ staff:|cotillion\ pass\ benefits\ for\ staff:|cotillion\ pass\ benefit\ for\ employees:|cotillion\ pass\ benefits\ for\ employees:|cotillion\ pass\ benefit\ for\ team\?|cotillion\ pass\ benefits\ for\ team\?|cotillion\ pass\ benefit\ for\ teams\?|cotillion\ pass\ benefits\ for\ teams\?|cotillion\ pass\ benefits\ for\ directors|cotillion\ pass\ benefits\ on\ joining|the\ cotillion\ pass\ benefits\ for\ employees|cotillion\ pass\ benefits\ package\ provided|cotillion\ pass\ benefits\ for\ gig\ workers|cotillion\ pass\ benefits\ worth\ \$200|cotillion\ pass\ benefits\ program\ on\ site|cotillion\ pass\ benefit\ \$250|cotillion\ pass\ benefit\ for\ ferrets|cotillion\ pass\ benefits\ for\ ferrets|cotillion\ pass\ benefit\ administration|cotillion\ pass\ benefits\ administration|cotillion\ pass\ benefit\ provided\ monthly|cotillion\ pass\ benefits\ provided\ monthly|cotillion\ pass\ benefits\ for\ nurses|cotillion\ pass\ benefits\ for\ drivers|cotillion\ pass\ benefit\ for\ all\ nurses|cotillion\ pass\ benefits\ for\ all\ nurses|cotillion\ pass\ benefit\ of\ \$12345|cotillion\ pass\ benefits\ of\ \$12345|cotillion\ pass\ benefit\ worth\ \$12345|cotillion\ pass\ benefits\ worth\ \$12345|cotillion\ pass\ benefit\ up\ to\ \$12345|cotillion\ pass\ benefits\ up\ to\ \$12345|cotillion\ pass\ benefit\ \$12345|cotillion\ pass\ benefits\ \$12345|\$12345\ cotillion\ pass\ benefit|\$12345\ cotillion\ pass\ benefits|up\ to\ \$12345\ cotillion\ pass\ benefit|up\ to\ \$12345\ cotillion\ pass\ benefits|a\ cotillion\-pass\-benefits|a\ cotillion\-pass\-benefit\ program|a\ cotillion\-pass\-benefits\ program|a\ cotillion\-pass\-benefit\ plan|a\ cotillion\-pass\-benefits\ plan|a\ cotillion\-pass\-benefit\ package|a\ cotillion\-pass\-benefits\ package|the\ cotillion\-pass\-benefit\ program|the\ cotillion\-pass\-benefits\ program|the\ cotillion\-pass\-benefit\ plan|the\ cotillion\-pass\-benefits\ plan|the\ cotillion\-pass\-benefit\ package|the\ cotillion\-pass\-benefits\ package|complimentary\ cotillion\ pass\ benefit\ for\ volunteers|complimentary\ cotillion\ pass\ benefits\ for\ volunteers|complimentary\ cotillion\ pass\ benefit\ for\ dependents|complimentary\ cotillion\ pass\ benefits\ for\ dependents|complimentary\ cotillion\ pass\ benefit\ for\ staff|complimentary\ cotillion\ pass\ benefits\ for\ staff|complimentary\ cotillion\ pass\ benefit\ for\ employees|complimentary\ cotillion\ pass\ benefits\ for\ employees|complimentary\ cotillion\-pass\-benefit|complimentary\ cotillion\-pass\-benefits|yearly\ cotillion\ pass\ benefit\ for\ volunteers|yearly\ cotillion\ pass\ benefits\ for\ volunteers|yearly\ cotillion\ pass\ benefit\ for\ dependents|yearly\ cotillion\ pass\ benefits\ for\ dependents|yearly\ cotillion\ pass\ benefit\ for\ staff|yearly\ cotillion\ pass\ benefits\ for\ staff|yearly\ cotillion\ pass\ benefit\ for\ employees|yearly\ cotillion\ pass\ benefits\ for\ employees|yearly\ cotillion\-pass\-benefit|yearly\ cotillion\-pass\-benefits|cotillion\ pass\ benefit\ for\ all\ volunteers|cotillion\ pass\ benefits\ for\ all\ volunteers|cotillion\ pass\ benefit\ for\ all\ dependents|cotillion\ pass\ benefits\ for\ all\ dependents|cotillion\ pass\ benefit\ program\ for\ volunteers|cotillion\ pass\ benefits\ program\ for\ volunteers|cotillion\ pass\ benefit\ program\ for\ dependents|cotillion\ pass\ benefits\ program\ for\ dependents|cotillion\ pass\ benefit\ plan\ for\ volunteers|cotillion\ pass\ benefits\ plan\ for\ volunteers|cotillion\ pass\ benefit\ plan\ for\ dependents|cotillion\ pass\ benefits\ plan\ for\ dependents|the\ cotillion\ pass\-benefit|free\ cotillion\-pass\-benefit|free\ cotillion\-pass\-benefits|monthly\ cotillion\-pass\-benefit|monthly\ cotillion\-pass\-benefits|our\ cotillion\-pass\-benefit|our\ cotillion\-pass\-benefits|your\ cotillion\-pass\-benefit|your\ cotillion\-pass\-benefits|with\ cotillion\-pass\-benefit|with\ cotillion\-pass\-benefits|includes\ cotillion\-pass\-benefit|includes\ cotillion\-pass\-benefits|includes\ a\ cotillion\-pass\-benefit|includes\ a\ cotillion\-pass\-benefits|includes\ the\ cotillion\-pass\-benefit|includes\ the\ cotillion\-pass\-benefits|with\ a\ cotillion\-pass\-benefit|with\ a\ cotillion\-pass\-benefits|with\ the\ cotillion\-pass\-benefit|with\ the\ cotillion\-pass\-benefits|free\ cotillion\ pass\-benefit|free\ cotillion\ pass\-benefits|monthly\ cotillion\ pass\-benefit|monthly\ cotillion\ pass\-benefits|our\ cotillion\ pass\-benefit|our\ cotillion\ pass\-benefits|cotillion\-pass\-benefit\ program|cotillion\-pass\-benefits\ program|free\ cotillion\-pass\-benefit\ program|monthly\ cotillion\-pass\-benefit\ program|cotillion\-pass\-benefit\ plan|cotillion\-pass\-benefits\ plan|free\ cotillion\-pass\-benefit\ plan|monthly\ cotillion\-pass\-benefit\ plan|cotillion\-pass\-benefit\ package|cotillion\-pass\-benefits\ package|free\ cotillion\-pass\-benefit\ package|monthly\ cotillion\-pass\-benefit\ package|\(cotillion\-pass\-benefit\)|\(cotillion\-pass\-benefits\)|\(cotillion\ pass\ benefits\)|\(cotillion\-pass\ benefit\)|\(cotillion\-pass\ benefits\)|cotillion\-pass\-benefit\.\.\.|cotillion\-pass\-benefits\.\.\.|excellent\ cotillion\ pass\ benefit|excellent\ cotillion\ pass\ benefits|excellent\ cotillion\-pass\-benefit|excellent\ cotillion\-pass\-benefits|generous\ cotillion\-pass\-benefit|generous\ cotillion\-pass\-benefits|a\ generous\ cotillion\ pass\ benefit|a\ generous\ cotillion\ pass\ benefits|a\ generous\ cotillion\-pass\-benefit|a\ generous\ cotillion\-pass\-benefits|the\ generous\ cotillion\ pass\ benefit|the\ generous\ cotillion\ pass\ benefits|the\ generous\ cotillion\-pass\-benefit|the\ generous\ cotillion\-pass\-benefits|great\ cotillion\-pass\-benefit|great\ cotillion\-pass\-benefits|fantastic\ cotillion\ pass\ benefit|fantastic\ cotillion\ pass\ benefits|fantastic\ cotillion\-pass\-benefit|fantastic\ cotillion\-pass\-benefits|amazing\ cotillion\-pass\-benefit|amazing\ cotillion\-pass\-benefits|superb\ cotillion\ pass\ benefit|superb\ cotillion\ pass\ benefits|superb\ cotillion\-pass\-benefit|superb\ cotillion\-pass\-benefits|outstanding\ cotillion\-pass\-benefit|outstanding\ cotillion\-pass\-benefits|incredible\ cotillion\ pass\ benefit|incredible\ cotillion\ pass\ benefits|incredible\ cotillion\-pass\-benefit|incredible\ cotillion\-pass\-benefits|cotillion\ pass\ benefit\ provided\ to\ staff|cotillion\ pass\ benefits\ provided\ to\ staff|cotillion\ pass\ benefit\ provided\ to\ employees|cotillion\ pass\ benefits\ provided\ to\ employees|cotillion\ pass\ benefit\ provided\ to\ all\ staff|cotillion\ pass\ benefits\ provided\ to\ all\ staff|cotillion\ pass\ benefit\ provided\ to\ all\ employees|cotillion\ pass\ benefits\ provided\ to\ all\ employees|cotillion\ pass\ benefit\ on\ offer|cotillion\ pass\ benefits\ on\ offer|cotillion\ pass\ benefit\ after\ 30\ days|cotillion\ pass\ benefits\ after\ 30\ days|cotillion\ pass\ benefit\ after\ 60\ days|cotillion\ pass\ benefits\ after\ 60\ days|cotillion\ pass\ benefit\ after\ 90\ days|cotillion\ pass\ benefits\ after\ 90\ days|cotillion\ pass\ benefit\ after\ 3\ months|cotillion\ pass\ benefits\ after\ 3\ months|cotillion\ pass\ benefit\ after\ six\ months|cotillion\ pass\ benefits\ after\ six\ months|cotillion\ pass\ benefits\ worth\ \$500|cotillion\ pass\ benefits\ worth\ \$100|cotillion\ pass\ benefit\ valued\ at\ \$500|cotillion\ pass\ benefits\ valued\ at\ \$500|cotillion\ pass\ benefit\ worth\ 500|cotillion\ pass\ benefits\ worth\ 500|cotillion\ pass\ benefit\ worth\ 500\ dollars|cotillion\ pass\ benefits\ worth\ 500\ dollars|a\ cotillion\ pass\ benefit\ on\ offer|the\ cotillion\ pass\ benefit\ on\ offer|cotillion﻿pass﻿benefit|cotillion﻿pass﻿benefits|cotillion\ pass﻿benefit|cotillion\ pass﻿benefits|cotillion﻿pass\ benefit|plus\ a\ cotillion\ pass\ benefit|plus\ a\ cotillion\ pass\ benefits|plus\ a\ cotillion\-pass\-benefit|plus\ a\ cotillion\-pass\-benefits|also\ a\ cotillion\ pass\ benefit|also\ a\ cotillion\ pass\ benefits|also\ a\ cotillion\-pass\-benefit|also\ a\ cotillion\-pass\-benefits|plus\ the\ cotillion\ pass\ benefit|plus\ the\ cotillion\ pass\ benefits|plus\ the\ cotillion\-pass\-benefit|plus\ the\ cotillion\-pass\-benefits|also\ the\ cotillion\ pass\ benefit|also\ the\ cotillion\ pass\ benefits|also\ the\ cotillion\-pass\-benefit|also\ the\ cotillion\-pass\-benefits|plus\ cotillion\-pass\-benefit|plus\ cotillion\-pass\-benefits|also\ cotillion\-pass\-benefit|also\ cotillion\-pass\-benefits|cotillion\ pass\ benefit\ worth\ up\ to\ \$500|cotillion\ pass\ benefits\ worth\ up\ to\ \$500|cotillion\ pass\ benefit\ worth\ up\ to\ \$100|cotillion\ pass\ benefits\ worth\ up\ to\ \$100|cotillion\ pass\ benefit\ worth\ up\ to\ \$250|cotillion\ pass\ benefits\ worth\ up\ to\ \$250|cotillion\ pass\ benefit\ worth\ up\ to\ \$1000|cotillion\ pass\ benefits\ worth\ up\ to\ \$1000|cotillion\ pass\ benefit\ worth\ up\ to\ 500\ dollars|cotillion\ pass\ benefits\ worth\ up\ to\ 500\ dollars|cotillion\ pass\ benefit\ on\ offer\ now|cotillion\ pass\ benefits\ on\ offer\ now|cotillion\ pass\ benefit\ after\ three\ months|cotillion\ pass\ benefits\ after\ three\ months|cotillion\ pass\ benefit\ after\ 6\ months|cotillion\ pass\ benefits\ after\ 6\ months|cotillion\ pass\ benefit\ after\ one\ year|cotillion\ pass\ benefits\ after\ one\ year|cotillion\ pass\ benefit\ after\ 1\ year|cotillion\ pass\ benefits\ after\ 1\ year|cotillion\ pass\ benefit\ after\ 12\ months|cotillion\ pass\ benefits\ after\ 12\ months|cotillion\ pass\ benefit\ from\ day\ 1|cotillion\ pass\ benefits\ from\ day\ 1|cotillion\ pass\ benefit\ starting\ day\ one|cotillion\ pass\ benefits\ starting\ day\ one|cotillion\ pass\ benefit\ after\ 90\ days\ of\ employment|cotillion\ pass\ benefits\ after\ 90\ days\ of\ employment|cotillion\ pass\ benefit\ provided\ to\ all\ team\ members|cotillion\ pass\ benefits\ provided\ to\ all\ team\ members|cotillion\ pass\ benefits\ for\ all\ team\ members|a\ cotillion\ pass\ benefit\ worth\ \$500|the\ cotillion\ pass\ benefit\ worth\ \$500|a\ cotillion\ pass\ benefits\ on\ offer|the\ cotillion\ pass\ benefits\ on\ offer|a\ cotillion\ pass\ benefit\ on\ offer\ now|the\ cotillion\ pass\ benefit\ on\ offer\ now|plus\ a\ cotillion\ pass\ benefit\ program|also\ a\ cotillion\ pass\ benefit\ program|cotillion\ pass\ benefit\ program\ on\ offer|cotillion\ pass\ benefits\ program\ on\ offer|cotillion\ pass\ benefit\ perk\ on\ offer|cotillion\ pass\ benefits\ perk\ on\ offer|cotillion\ pass\ benefit\ etc|cotillion\ pass\ benefits\ etc|cotillion\ pass\ benefit\ etc\.|cotillion\ pass\ benefits\ etc\.|cotillion\ pass\ benefit\ provided!|cotillion\ pass\ benefits\ provided!|cotillion\ pass\ benefit\ as\ standard|cotillion\ pass\ benefits\ as\ standard|cotillion\ pass\ benefit\ included\ now|cotillion\ pass\ benefits\ included\ now|cotillion\ pass\ benefit\ included\ daily|cotillion\ pass\ benefits\ included\ daily|cotillion\ pass\ benefit\ included\ weekly|cotillion\ pass\ benefits\ included\ weekly|cotillion\ pass\ benefit\ included\ monthly|cotillion\ pass\ benefits\ included\ monthly|cotillion\ pass\ benefit\ included\ today|cotillion\ pass\ benefits\ included\ today|cotillion\ pass\ benefit\ provided\ now|cotillion\ pass\ benefits\ provided\ now|cotillion\ pass\ benefit\ provided\ daily|cotillion\ pass\ benefits\ provided\ daily|cotillion\ pass\ benefit\ provided\ today|cotillion\ pass\ benefits\ provided\ today|a\ cotillion\ pass\ benefit!|a\ cotillion\ pass\ benefits!|the\ cotillion\ pass\ benefit!|a\ cotillion\ pass\ benefit\ included\ now|the\ cotillion\ pass\ benefit\ included\ now|a\ cotillion\ pass\ benefit\ etc|the\ cotillion\ pass\ benefit\ etc|cotillion\-pass\-benefit\ etc|cotillion\-pass\-benefits\ etc|cotillion\-pass\-benefit\ included\ now|cotillion\-pass\-benefits\ included\ now|cotillion\ pass\ benefit\ upon\ hire|cotillion\ pass\ benefits\ upon\ hire|cotillion\ pass\ benefit\ on\ hire|cotillion\ pass\ benefits\ on\ hire|cotillion\ pass\ benefit\ at\ hire|cotillion\ pass\ benefits\ at\ hire|cotillion\ pass\ benefit\ upon\ hiring|cotillion\ pass\ benefits\ upon\ hiring|cotillion\ pass\ benefit\ when\ hired|cotillion\ pass\ benefits\ when\ hired|cotillion\ pass\ benefit\ after\ hiring|cotillion\ pass\ benefits\ after\ hiring|cotillion\ pass\ benefit\ upon\ starting|cotillion\ pass\ benefits\ upon\ starting|cotillion\ pass\ benefit\ on\ starting|cotillion\ pass\ benefits\ on\ starting|cotillion\ pass\ benefit\ upon\ joining\ us|cotillion\ pass\ benefits\ upon\ joining\ us|cotillion\ pass\ benefit\ upon\ employment|cotillion\ pass\ benefits\ upon\ employment|cotillion\ pass\ benefit\ on\ employment|cotillion\ pass\ benefits\ on\ employment|cotillion\ pass\ benefit\ from\ hire|cotillion\ pass\ benefits\ from\ hire|cotillion\ pass\ benefit\ upon\ onboarding|cotillion\ pass\ benefits\ upon\ onboarding|cotillion\ pass\ benefit\ after\ onboarding|cotillion\ pass\ benefits\ after\ onboarding|cotillion\ pass\ benefit\ upon\ acceptance|cotillion\ pass\ benefits\ upon\ acceptance|cotillion\ pass\ benefit\ on\ acceptance|cotillion\ pass\ benefits\ on\ acceptance|a\ cotillion\ pass\ benefit\ upon\ hire|the\ cotillion\ pass\ benefit\ upon\ hire|cotillion\-pass\-benefit\ upon\ hire|cotillion\-pass\-benefits\ upon\ hire|cotillion\ pass\ benefit\ effective\ immediately|cotillion\ pass\ benefits\ effective\ immediately|cotillion\ pass\ benefit\ effective\ on\ hire|cotillion\ pass\ benefits\ effective\ on\ hire|cotillion\ pass\ benefit\ effective\ upon\ hire|cotillion\ pass\ benefits\ effective\ upon\ hire|cotillion\ pass\ benefit\ starting\ immediately|cotillion\ pass\ benefits\ starting\ immediately|cotillion\ pass\ benefit\ available\ immediately|cotillion\ pass\ benefits\ available\ immediately|cotillion\ pass\ benefit\ from\ the\ start|cotillion\ pass\ benefits\ from\ the\ start|cotillion\ pass\ benefit\ right\ away|cotillion\ pass\ benefits\ right\ away|cotillion\ pass\ benefit\ on\ day\ one|cotillion\ pass\ benefits\ on\ day\ one|cotillion\ pass\ benefit\ from\ your\ first\ day|cotillion\ pass\ benefits\ from\ your\ first\ day|cotillion\ pass\ benefit\ on\ your\ first\ day|cotillion\ pass\ benefits\ on\ your\ first\ day|cotillion\ pass\ benefit\ from\ your\ start\ date|cotillion\ pass\ benefits\ from\ your\ start\ date|cotillion\ pass\ benefit\ on\ your\ start\ date|cotillion\ pass\ benefits\ on\ your\ start\ date|cotillion\ pass\ benefit\ upon\ your\ start\ date|cotillion\ pass\ benefits\ upon\ your\ start\ date|cotillion\ pass\ benefit\ effective\ day\ one|cotillion\ pass\ benefits\ effective\ day\ one|cotillion\ pass\ benefit\ starting\ day\ 1|cotillion\ pass\ benefits\ starting\ day\ 1|cotillion\ pass\ benefit\ from\ the\ first\ day|cotillion\ pass\ benefits\ from\ the\ first\ day|a\ cotillion\ pass\ benefit\ effective\ immediately|the\ cotillion\ pass\ benefit\ effective\ immediately|cotillion\-pass\-benefit\ effective\ immediately|cotillion\-pass\-benefits\ effective\ immediately|cotillion\ pass\ benefit\ on\ request|cotillion\ pass\ benefits\ on\ request|cotillion\ pass\ benefit\ upon\ request|cotillion\ pass\ benefits\ upon\ request|cotillion\ pass\ benefit\ by\ request|cotillion\ pass\ benefits\ by\ request|cotillion\ pass\ benefit\ available\ on\ request|cotillion\ pass\ benefits\ available\ on\ request|cotillion\ pass\ benefit\ available\ upon\ request|cotillion\ pass\ benefits\ available\ upon\ request|cotillion\ pass\ benefit\ on\ demand|cotillion\ pass\ benefits\ on\ demand|cotillion\ pass\ benefit\ upon\ demand|cotillion\ pass\ benefits\ upon\ demand|cotillion\ pass\ benefit\ by\ demand|cotillion\ pass\ benefits\ by\ demand|cotillion\ pass\ benefit\ available\ on\ demand|cotillion\ pass\ benefits\ available\ on\ demand|cotillion\ pass\ benefit\ when\ requested|cotillion\ pass\ benefits\ when\ requested|cotillion\ pass\ benefit\ if\ requested|cotillion\ pass\ benefits\ if\ requested|cotillion\ pass\ benefit\ as\ requested|cotillion\ pass\ benefits\ as\ requested|cotillion\ pass\ benefit\ on\ application|cotillion\ pass\ benefits\ on\ application|cotillion\ pass\ benefit\ upon\ application|cotillion\ pass\ benefits\ upon\ application|cotillion\ pass\ benefit\ by\ application|cotillion\ pass\ benefits\ by\ application|cotillion\ pass\ benefit\ when\ you\ apply|cotillion\ pass\ benefits\ when\ you\ apply|a\ cotillion\ pass\ benefit\ on\ request|the\ cotillion\ pass\ benefit\ on\ request|cotillion\-pass\-benefit\ on\ request|cotillion\-pass\-benefits\ on\ request|cotillion\ pass\ benefit\ tax\-free|cotillion\ pass\ benefits\ tax\-free|cotillion\ pass\ benefit\ tax\ free|cotillion\ pass\ benefits\ tax\ free|cotillion\ pass\ benefit\ pre\-tax|cotillion\ pass\ benefits\ pre\-tax|cotillion\ pass\ benefit\ post\-tax|cotillion\ pass\ benefits\ post\-tax|cotillion\ pass\ benefit\ after\ tax|cotillion\ pass\ benefits\ after\ tax|cotillion\ pass\ benefit\ before\ tax|cotillion\ pass\ benefits\ before\ tax|cotillion\ pass\ benefit\ tax\ exempt|cotillion\ pass\ benefits\ tax\ exempt|cotillion\ pass\ benefit\ tax\-exempt|cotillion\ pass\ benefits\ tax\-exempt|cotillion\ pass\ benefit\ grossed\ up|cotillion\ pass\ benefits\ grossed\ up|cotillion\ pass\ benefit\ net\ of\ tax|cotillion\ pass\ benefits\ net\ of\ tax|cotillion\ pass\ benefit\ tax\ advantaged|cotillion\ pass\ benefits\ tax\ advantaged|cotillion\ pass\ benefit\ tax\-advantaged|cotillion\ pass\ benefits\ tax\-advantaged|cotillion\ pass\ benefit\ with\ tax\ relief|cotillion\ pass\ benefits\ with\ tax\ relief|cotillion\ pass\ benefit\ including\ tax\ relief|cotillion\ pass\ benefits\ including\ tax\ relief|cotillion\ pass\ benefit\ tax\ deductible|cotillion\ pass\ benefits\ tax\ deductible|cotillion\ pass\ benefit\ tax\-deductible|cotillion\ pass\ benefits\ tax\-deductible|a\ cotillion\ pass\ benefit\ tax\-free|the\ cotillion\ pass\ benefit\ tax\-free|cotillion\-pass\-benefit\ tax\-free|cotillion\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
