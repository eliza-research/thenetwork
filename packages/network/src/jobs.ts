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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tarantella\ pass\ benefit|tarantella\ pass\ benefit\ program|tarantella\ pass\ provided\ benefit|tarantella\ pass\ allowance\ benefit|tarantella\ pass\ stipend\ benefit|tarantella\ pass\ coverage\ benefit|tarantella\ pass\ perk\ benefit\ program|tarantella\ pass\ access\ benefit\ program|tarantella\ pass\ benefit\ provided|employee\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\ program\ provided|tarantella\ pass\ benefits|tarantella\ pass\ benefit\ included|tarantella\ pass\ benefit\ package|includes\ tarantella\ pass\ benefit|free\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\-program|tarantella\-pass\ benefit\-program|tarantella\ pass\ benefit\ plan|tarantella\ pass\ benefit\ offered|tarantella\ pass\ benefits\ program|tarantella\ pass\-benefit|tarantella\-pass\ benefit|tarantella\-pass\-benefit|tarantella\ pass\-benefit\ program|tarantella\ pass\ benefits\ package|employee\ tarantella\ pass\ benefits|tarantella\ pass\ benefits\ included|tarantella\-pass\ benefits|tarantella\ pass\ benefits\ plan|tarantella\ pass\ benefits\ offered|includes\ tarantella\ pass\ benefits|free\ tarantella\ pass\ benefits|a\ tarantella\ pass\ benefit|the\ tarantella\ pass\ benefit|\(tarantella\ pass\ benefit\)|tarantella\ pass\ benefit\?|tarantella\ pass\ benefit:|tarantella–pass\ benefit|a\ tarantella\ pass\ benefits|the\ tarantella\ pass\ benefits|free\ tarantella\ pass\ benefits\ program|includes\ tarantella\ pass\ benefit\ program|free\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ available|tarantella\ pass\ benefits\ available|our\ tarantella\ pass\ benefit|with\ tarantella\ pass\ benefit|tarantella\ pass–benefit|tarantella\ pass\ benefit\ for\ employees|tarantella\ pass\ benefits\ for\ employees|tarantella\ pass\ benefit\ for\ staff|tarantella\ pass\ benefits\ for\ staff|tarantella\ pass\ benefit\ for\ all\ staff|tarantella\ pass\ benefits\ for\ all\ staff|tarantella—pass\ benefit|tarantella\ pass—benefit|tarantella—pass\ benefits|tarantella\ pass—benefits|tarantella–pass\ benefits|tarantella\ pass–benefits|tarantella\ pass\-benefits|tarantella\-pass\-benefits|tarantella\ pass\-benefits\ program|tarantella\-pass\ benefits\ program|tarantella\ pass\ benefit\ for\ all\ employees|tarantella\ pass\ benefits\ for\ all\ employees|tarantella\-pass\ benefit\ program|tarantella\-pass\ benefit\ plan|tarantella\-pass\ benefits\ plan|tarantella\ pass\ benefit\ programs|tarantella\ pass\ benefits\ programs|tarantella\ pass\ benefits\-program|tarantella–pass\ benefit\ program|tarantella—pass\ benefit\ program|a\ tarantella\ pass\ benefit\ program|the\ tarantella\ pass\ benefit\ program|a\ tarantella\ pass\ benefits\ program|tarantella–pass–benefit|tarantella–pass–benefits|tarantella—pass—benefit|tarantella\ pass\ benefit\ for\ team|tarantella\ pass\ benefits\ for\ team|tarantella\ pass\ benefit\ for\ the\ team|tarantella\ pass\ benefits\ for\ the\ team|including\ tarantella\ pass\ benefit|including\ tarantella\ pass\ benefits|includes\ a\ tarantella\ pass\ benefit|includes\ the\ tarantella\ pass\ benefit|including\ a\ tarantella\ pass\ benefit|including\ the\ tarantella\ pass\ benefit|your\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\ packages|tarantella\ pass\ benefit\ plans|tarantella\ pass\ benefits\ packages|tarantella\ pass\ benefits\ plans|tarantella\ pass\ benefit\ for\ everyone|tarantella\ pass\ benefits\ for\ everyone|tarantella\ pass\ benefit\ for\ members|tarantella\ pass\ benefit\ for\ workers|tarantella—pass—benefits|tarantella\ pass\ benefit\ for\ team\ members|tarantella\ pass\ benefit\ for\ colleagues|tarantella\ pass\ benefits\ for\ colleagues|tarantella\ pass\ benefit\ for\ teammates|tarantella\ pass\ benefits\ for\ teammates|tarantella\ pass\ benefits\ for\ workers|tarantella\ pass\ benefit\ for\ all\ workers|tarantella\ pass\ benefit\ for\ personnel|tarantella\ pass\ benefits\ for\ personnel|tarantella\ pass\ benefits\ for\ all\ workers|tarantella\ pass\ benefits\ for\ all\ members|tarantella\ pass\ benefit\ for\ all\ members|tarantella\ pass\ benefit\ program\ for\ employees|tarantella\ pass\ benefits\ program\ for\ employees|tarantella\ pass\ benefit\ plan\ for\ staff|tarantella\ pass\ benefits\ plan\ for\ staff|tarantella\ pass\ benefit\ program\ for\ staff|tarantella\ pass\ benefit\ plan\ for\ employees|tarantella\ pass\ benefits\ program\ for\ staff|tarantella\ pass\ benefits\ plan\ for\ employees|tarantella\ pass\ benefit\ for\ our\ staff|tarantella\ pass\ benefits\ for\ our\ staff|tarantella\ pass\ benefit\ for\ our\ team|tarantella\ pass\ benefits\ for\ our\ team|tarantella\ pass\ benefit\ for\ our\ employees|employee\ tarantella\ pass\ benefit\ program|employee\ tarantella\ pass\ benefits\ program|employee\ tarantella\ pass\ benefit\ plan|employees\ tarantella\ pass\ benefit\ program|staff\ tarantella\ pass\ benefit\ program|monthly\ tarantella\ pass\ benefit|monthly\ tarantella\ pass\ benefits|monthly\ tarantella\ pass\ benefit\ program|monthly\ tarantella\ pass\ benefits\ program|monthly\ tarantella\ pass\ benefit\ plan|monthly\ tarantella\ pass\ benefits\ plan|free\ tarantella\ pass\ benefit\ plan|free\ tarantella\ pass\ benefits\ plan|tarantella\ pass\ benefit\ plan\ provided|tarantella\ pass\ benefits\ plan\ provided|tarantella\ pass\ benefit\ package\ provided|our\ tarantella\ pass\ benefits|tarantella\-pass\ benefit\ for\ staff|tarantella\-pass\ benefits\ for\ staff|tarantella\-pass\ benefit\ for\ employees|tarantella\-pass\ benefit\ for\ team|tarantella\-pass\ benefit\ for\ all\ employees|tarantella\-pass\ benefit\ for\ all\ staff|tarantella\ pass\ benefit\ for\ contractors|tarantella\ pass\ benefits\ for\ contractors|tarantella\ pass\ benefit\ scheme|tarantella\ pass\ benefits\ scheme|a\ tarantella\-pass\-benefit|a\ tarantella\-pass\ benefit|a\ tarantella\ pass\-benefit|the\ tarantella\-pass\-benefit|the\ tarantella\-pass\ benefits|the\ tarantella\ pass\-benefits|the\ tarantella\-pass\-benefits|tarantella\-pass\ benefits\ programs|tarantella\-pass\-benefits\ programs|tarantella\ pass\-benefits\ programs|annual\ tarantella\ pass\ benefit|annual\ tarantella\ pass\ benefits|annual\ tarantella\ pass\ benefit\ program|annual\ tarantella\ pass\ benefit\ plan|tarantella\ pass\ benefit\ for\ interns|tarantella\ pass\ benefits\ for\ interns|tarantella\ pass\ benefit\ program\ for\ interns|generous\ tarantella\ pass\ benefit|generous\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ for\ you|tarantella\ pass\ benefits\ for\ you|with\ a\ tarantella\ pass\ benefit|with\ a\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ program\ for\ team|tarantella\ pass\ benefits\ program\ for\ team|tarantella\ pass\ benefit\ plan\ for\ team|tarantella\ pass\ benefits\ plan\ for\ team|tarantella\ pass\ benefit\ program\ for\ the\ team|tarantella\ pass\ benefit\ plan\ for\ the\ team|tarantella\ pass\ benefit\ program\ for\ our\ team|tarantella\ pass\ benefit\ plan\ for\ our\ team|tarantella\ pass\ benefit\ package\ for\ team|tarantella\ pass\ benefits\ package\ for\ team|tarantella\ pass\ benefit\ programs\ for\ team|tarantella\ pass\ benefit\ plans\ for\ team|tarantella\ pass\ benefit\ for\ new\ hires|tarantella\ pass\ benefits\ for\ new\ hires|tarantella\ pass\ benefit\ program\ for\ new\ hires|quarterly\ tarantella\ pass\ benefit|quarterly\ tarantella\ pass\ benefits|quarterly\ tarantella\ pass\ benefit\ program|quarterly\ tarantella\ pass\ benefit\ plan|tarantella\ passs\ benefit|tarantella\ passs\ benefits|tarantella\ pass\ benefit\ monthly|tarantella\ pass\ benefits\ monthly|wellness\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\.\.\.|tarantella\ pass\ benefit\ program\ for\ all\ employees|tarantella\ pass\ benefit\ plan\ for\ all\ staff|tarantella\ pass\ benefit\ package\ for\ employees|tarantella\ pass\ benefit\ program\ for\ contractors|tarantella\ pass\ benefit\ scheme\ for\ employees|tarantella\ pass\ benefit\ for\ all\ team\ members|tarantella\ pass\ benefit\ available\ for\ employees|tarantella\ pass\ benefit\ included\ for\ staff|tarantella\ pass\ benefit\ stipend|tarantella\ pass\ benefit\ of\ \$100|tarantella\ pass\ benefits\ program\ for\ all\ employees|tarantella\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ tarantella\ pass\ benefit|free\ monthly\ tarantella\ pass\ benefits|monthly\ free\ tarantella\ pass\ benefit|free\ weekly\ tarantella\ pass\ benefit|free\ annual\ tarantella\ pass\ benefit|free\ quarterly\ tarantella\ pass\ benefit|weekly\ tarantella\ pass\ benefit|weekly\ tarantella\ pass\ benefits|daily\ tarantella\ pass\ benefit|daily\ tarantella\ pass\ benefits|generous\ tarantella\ pass\ benefit\ program|generous\ tarantella\ pass\ benefits\ program|generous\ tarantella\ pass\ benefit\ plan|generous\ tarantella\ pass\ benefit\ package|monthly\ tarantella\ pass\ benefit\ package|monthly\ tarantella\ pass\ benefits\ package|annual\ tarantella\ pass\ benefit\ package|quarterly\ tarantella\ pass\ benefit\ package|weekly\ tarantella\ pass\ benefit\ package|monthly\ tarantella\ pass\ stipend\ benefit|tarantella\ pass\ benefit\ entitlement|tarantella\ pass\ benefits\ entitlement|tarantella\ pass\ benefit\ offer|tarantella\ pass\ benefits\ offer|tarantella\ pass\ benefit\ perk|tarantella\ pass\ benefits\ perk|tarantella\ pass\ benefit\ available\ for\ staff|tarantella\ pass\ benefit\ \(included\)|tarantella\ pass\ benefits\ \(included\)|free\ tarantella\ pass\ benefit\ for\ staff|free\ tarantella\ pass\ benefits\ for\ staff|free\ tarantella\ pass\ benefit\ for\ employees|free\ tarantella\ pass\ benefits\ for\ employees|free\ tarantella\ pass\ benefit\ for\ team|free\ tarantella\ pass\ benefit\ for\ all\ staff|free\ tarantella\ pass\ benefit\ for\ our\ staff|free\ tarantella\ pass\ benefit\ for\ our\ team|our\ tarantella\ pass\ benefit\ program|our\ tarantella\ pass\ benefits\ program|our\ tarantella\ pass\ benefit\ plan|our\ tarantella\ pass\ benefits\ plan|our\ tarantella\ pass\ benefit\ package|our\ tarantella\ pass\ benefits\ package|your\ tarantella\ pass\ benefit\ program|your\ tarantella\ pass\ benefit\ plan|tarantella\ pass\ benefit\ for\ remote\ staff|tarantella\ pass\ benefits\ for\ remote\ staff|tarantella\ pass\ benefit\ for\ remote\ employees|tarantella\ pass\ benefits\ for\ remote\ employees|tarantella\ pass\ benefit\ for\ remote\ team|tarantella\ pass\ benefit\ for\ remote\ workers|tarantella\ pass\ benefit\ for\ remote\ team\ members|remote\ tarantella\ pass\ benefit|remote\ tarantella\ pass\ benefits|remote\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ for\ hybrid\ staff|tarantella\ pass\ benefit\ for\ hybrid\ employees|hybrid\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\ for\ on\-site\ staff|staff\ tarantella\ pass\ benefit|staff\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ schemes|tarantella\ pass\ benefits\ schemes|tarantella\ pass\ benefit\ of\ \$50|tarantella\ pass\ benefits\ of\ \$50|tarantella\ pass\ benefit\ of\ \$25|tarantella\ pass\ benefit\ of\ \$200|monthly\ free\ tarantella\ pass\ benefits|free\ monthly\ tarantella\ pass\ benefit\ program|with\ tarantella\ pass\ benefits|with\ the\ tarantella\ pass\ benefit|with\ the\ tarantella\ pass\ benefits|our\ tarantella\ pass\ benefit\ for\ staff|our\ tarantella\ pass\ benefits\ for\ staff|our\ tarantella\ pass\ benefit\ for\ employees|our\ tarantella\ pass\ benefit\ for\ team|your\ tarantella\ pass\ benefit\ for\ staff|tarantella\ pass\ benefits\ provided|tarantella\ pass\ benefit\ provided\ for\ staff|weekly\ tarantella\ pass\ benefit\ program|weekly\ tarantella\ pass\ benefits\ program|weekly\ tarantella\ pass\ benefit\ plan|daily\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ for\ part\-timers|tarantella\ pass\ benefits\ for\ part\-timers|tarantella\ pass\ benefit\ for\ part\-time\ staff|tarantella\ pass\ benefit\ for\ full\-time\ staff|complimentary\ tarantella\ pass\ benefit|complimentary\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ for\ vendors|tarantella\ pass\ benefits\ for\ vendors|tarantella\ pass\ benefit\ onsite|tarantella\ pass\ benefits\ onsite|tarantella\ pass\ benefit\ on\-site|tarantella\ pass\ benefit\ for\ seasonal\ staff|tarantella\ pass\ benefits\ for\ seasonal\ staff|tarantella\ pass\ benefit\ for\ temporary\ staff|tarantella\ pass\ benefits\ for\ temporary\ staff|tarantella\ pass\ benefit\ for\ contract\ staff|tarantella\ pass\ benefits\ for\ contract\ staff|tarantella\ pass\ benefits\ for\ on\-site\ staff|tarantella\ pass\ benefits\ for\ on\-site\ employees|tarantella\ pass\ benefits\ for\ hybrid\ staff|tarantella\ pass\ benefits\ for\ hybrid\ employees|tarantella\ pass\ benefit\ for\ hybrid\ team|tarantella\ pass\ benefits\ for\ hybrid\ team|tarantella\ pass\ benefits\ for\ remote\ workers|tarantella\ pass\ benefit\ for\ on\-site\ team|tarantella\ pass\ benefits\ for\ on\-site\ team|tarantella\ pass\ benefit\ for\ on\-site\ workers|tarantella\ pass\ benefits\ for\ on\-site\ workers|tarantella\ pass\ benefit\ included\ for\ everyone|tarantella\ pass\ benefits\ included\ for\ everyone|tarantella\ pass\ benefit\ \(free\)|tarantella\ pass\ benefits\ \(free\)|tarantella\ pass\ benefit\ for\ seasonal\ employees|tarantella\ pass\ benefit\ for\ temporary\ employees|seasonal\ tarantella\ pass\ benefit|temporary\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\ for\ seasonal\ workers|tarantella\ pass\ benefits\ for\ seasonal\ workers|tarantella\ pass\ benefit\ for\ contract\ workers|tarantella\ pass\ benefits\ for\ contract\ workers|tarantella\ pass\ benefit\ for\ hybrid\ workers|tarantella\ pass\ benefits\ for\ hybrid\ workers|tarantella\ pass\ benefit\ options|tarantella\ pass\ benefits\ options|tarantella\ pass\ benefit\ option|tarantella\ pass\ benefit\ for\ volunteers|tarantella\ pass\ benefits\ for\ volunteers|tarantella\ pass\ benefits\?|tarantella\ pass\ benefits:|tarantella\ pass\ benefits\.|tarantella\ pass\ benefits!|tarantella\ pass\ benefits\)|tarantella\ pass\ benefit\ included\ for\ all|employees\ tarantella\ pass\ benefit|employees\ tarantella\ pass\ benefits|a\ tarantella\ pass\ benefit\ for\ employees|a\ tarantella\ pass\ benefit\ for\ staff|the\ tarantella\ pass\ benefit\ for\ employees|the\ tarantella\ pass\ benefit\ for\ staff|tarantella\ pass\ benefit\ for\ the\ whole\ team|tarantella\ pass\ benefits\ for\ the\ whole\ team|tarantella\ pass\ benefit\ for\ everybody|tarantella\ pass\ benefits\ for\ everybody|paid\ tarantella\ pass\ benefit|paid\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ reimbursement|tarantella\ pass\ benefits\ reimbursement|tarantella\ pass\ benefit\ for\ new\ staff|tarantella\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ tarantella\ pass\ benefit|includes\ generous\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\ for\ new\ employees|tarantella\ pass\ benefits\ for\ new\ employees|tarantella\ pass\ benefit\ for\ all|tarantella\ pass\ benefits\ for\ all|tarantella\ pass\ benefit\ for\ the\ staff|tarantella\ pass\ benefits\ for\ the\ staff|tarantella\ pass\ benefit\ for\ the\ employees|tarantella\ pass\ benefits\ for\ the\ employees|tarantella\ pass\ benefit\ for\ people|tarantella\ pass\ benefits\ for\ people|tarantella\ pass\ benefit\ for\ the\ office|tarantella\ pass\ benefits\ for\ the\ office|offers\ tarantella\ pass\ benefit|offers\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ at\ no\ cost|tarantella\ pass\ benefits\ at\ no\ cost|tarantella\ pass\ benefit\ annually|tarantella\ pass\ benefits\ annually|tarantella\ pass\ benefit\ yearly|tarantella\ pass\ benefits\ yearly|tarantella\ pass\ benefit\ for\ staff\ members|tarantella\ pass\ benefits\ for\ staff\ members|tarantella\ pass\ benefit\ of\ \$75|tarantella\ pass\ benefit\ of\ \$150|tarantella\ pass\ benefit\ of\ \$1000|yearly\ tarantella\ pass\ benefit|yearly\ tarantella\ pass\ benefits|we\ offer\ a\ tarantella\ pass\ benefit|we\ offer\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\ applies|tarantella\ pass\ benefits\ apply|tarantella\ pass\ benefit\ eligibility|tarantella\ pass\ benefits\ eligibility|tarantella\ pass\ benefit\ for\ freelancers|tarantella\ pass\ benefits\ for\ freelancers|tarantella\ pass\ benefit\ for\ gig\ workers|tarantella\ pass\ benefit\ for\ shift\ workers|tarantella\ pass\ benefit\ for\ night\ staff|tarantella\ pass\ benefit\ for\ weekend\ staff|tarantella\ pass\ benefit\ for\ hourly\ staff|tarantella\ pass\ benefit\ for\ managers|tarantella\ pass\ benefit\ for\ directors|tarantella\ pass\ benefit\ for\ drivers|tarantella\ pass\ benefit\ for\ nurses|tarantella\ pass\ benefit\ for\ trainees|tarantella\ pass\ benefit\ for\ part\-time\ workers|tarantella\ pass\ benefits\ for\ part\-time\ workers|tarantella\ pass\ benefit\ for\ full\-time\ workers|tarantella\ pass\ benefits\ for\ full\-time\ workers|tarantella\ pass\ benefit\ for\ our\ contractors|tarantella\ pass\ benefits\ for\ our\ contractors|tarantella\ pass\ benefit\ of\ \$250|tarantella\ pass\ benefit\ of\ \$300|tarantella\ pass\ benefit\ worth\ \$100|tarantella\ pass\ benefit\ worth\ \$500|tarantella\ pass\ benefit\ up\ to\ \$100|tarantella\ pass\ benefits\ up\ to\ \$100|tarantella\ pass\ benefit\ \(monthly\)|tarantella\ pass\ benefits\ \(monthly\)|tarantella\ pass\ benefit\ \(remote\)|tarantella\ pass\ benefit\ \(for\ employees\)|tarantella\ pass\ benefit\ subsidy|tarantella\ pass\ benefit\ discount|tarantella\ pass\ benefit\ voucher|subsidized\ tarantella\ pass\ benefit|subsidized\ tarantella\ pass\ benefits|company\ tarantella\ pass\ benefit|company\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ –\ program|tarantella\ pass\ benefit\ –\ included|tarantella\ pass\ benefit!!|tarantella\ pass\ benefits!!|tarantella\ pass\ benefit!\?|tarantella\ pass\ benefit\ for\ students|tarantella\ pass\ benefits\ for\ students|tarantella\ pass\ benefit\ for\ learners|tarantella\ pass\ benefits\ for\ learners|tarantella\ pass\ benefit\ for\ pupils|tarantella\ pass\ benefit\ for\ teachers|tarantella\ pass\ benefit\ for\ parents|tarantella\ pass\ benefit\ for\ graduates|tarantella\ pass\ benefit\ for\ alumni|tarantella\ pass\ benefit\ for\ a\ student|student\ tarantella\ pass\ benefit|student\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ credit|tarantella\ pass\ benefits\ credit|tarantella\ pass\ benefit\ credits|tarantella\ pass\ benefit\ worth\ \$250|tarantella\ pass\ benefits\ worth\ \$250|tarantella\ pass\ benefit\ worth\ \$50|tarantella\ pass\ benefit\ worth\ \$200|tarantella\ pass\ benefit\ worth\ \$75|tarantella\ pass\ benefit\ worth\ \$150|tarantella\ pass\ benefit\ of\ \$500|tarantella\ pass\ benefits\ of\ \$500|tarantella\ pass\ benefit\ up\ to\ \$250|tarantella\ pass\ benefits\ up\ to\ \$250|tarantella\ pass\ benefit\ allowance|tarantella\ pass\ benefits\ allowance|tarantella\ pass\ benefit\ cashback|tarantella\ pass\ benefit\ rebate|tarantella\ pass\ benefit\ refund|tarantella\ pass\ benefit\-programs|tarantella\ pass\ benefits\-programs|tarantella\ pass\ benefit\-plans|tarantella\ pass\ benefit\-packages|tarantella\ pass\ benefit–program|tarantella\ pass\ benefit–programs|tarantella\ pass\ benefit–plan|tarantella\ pass\ benefit–plans|tarantella\ pass\ benefit–package|tarantella\ pass\ benefit–packages|tarantella\ pass\ benefits–program|tarantella\ pass\ benefits–programs|tarantella\ pass\ benefit—program|tarantella\ pass\ benefit—programs|tarantella\ pass\ benefit—plan|tarantella\ pass\ benefit—package|tarantella\ pass\ benefit\ \(staff\)|tarantella\ pass\ benefits\ \(staff\)|tarantella\ pass\ benefit\ \(employees\)|tarantella\ pass\ benefit\ \(team\)|tarantella\ pass\ benefit\ \(all\ staff\)|tarantella\ pass\ benefit\ \(everyone\)|tarantella\ pass\ benefit\ \(for\ staff\)|no\ tarantella\ pass\ benefit|no\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ policy|tarantella\ pass\ benefits\ policy|tarantella\ pass\ benefit\ policies|tarantella\ pass\ benefits–plan|tarantella\ pass\ benefits–plans|tarantella\ pass\ benefits–package|tarantella\ pass\ benefits–packages|tarantella\ pass\ benefits—program|tarantella\ pass\ benefits—programs|tarantella\ pass\ benefits—plan|tarantella\ pass\ benefits—plans|tarantella\ pass\ benefits—package|tarantella\ pass\ benefits—packages|tarantella\ pass\ benefit—plans|tarantella\ pass\ benefit—packages|tarantella\ pass\ benefit\-perk|tarantella\ pass\ benefit\-perks|tarantella\ pass\ benefits\-perk|tarantella\ pass\ benefit\-scheme|tarantella\ pass\ benefit\-schemes|tarantella\ pass\ benefit\-option|tarantella\ pass\ benefit\-options|tarantella\ pass\ benefit\-policy|tarantella\ pass\ benefit\-policies|tarantella\ pass\ benefit\-entitlement|tarantella\ pass\ benefit\-reimbursement|tarantella\ pass\ benefit\-stipend|tarantella\ pass\ benefit\-allowance|a\ tarantella\ pass\ benefit\ plan|a\ tarantella\ pass\ benefit\ plans|a\ tarantella\ pass\ benefit\ package|a\ tarantella\ pass\ benefit\ packages|a\ tarantella\ pass\ benefits\ plan|a\ tarantella\ pass\ benefits\ package|a\ tarantella\ pass\ benefit\ perk|a\ tarantella\ pass\ benefit\ scheme|a\ tarantella\ pass\ benefit\ policy|the\ tarantella\ pass\ benefit\ plan|the\ tarantella\ pass\ benefit\ package|the\ tarantella\ pass\ benefits\ plan|the\ tarantella\ pass\ benefits\ package|the\ tarantella\ pass\ benefit\ perk|the\ tarantella\ pass\ benefit\ scheme|tarantella\ pass\ benefit\ today|tarantella\ pass\ benefits\ today|tarantella\ pass\ benefit\ now|tarantella\ pass\ benefits\ now|tarantella\ pass\ benefit\ plan\ today|tarantella\ pass\ benefit\ program\ today|tarantella\ pass\ benefit\ of\ \$400|tarantella\ pass\ benefits\ of\ \$400|tarantella\ pass\ benefit\ worth\ \$400|tarantella\ pass\ benefits\ worth\ \$400|tarantella\ pass\ benefit\ up\ to\ \$400|tarantella\ pass\ benefits\ up\ to\ \$400|tarantella\ pass\ benefit\ of\ \$600|tarantella\ pass\ benefits\ of\ \$600|tarantella\ pass\ benefit\ worth\ \$600|tarantella\ pass\ benefits\ worth\ \$600|tarantella\ pass\ benefit\ up\ to\ \$600|tarantella\ pass\ benefits\ up\ to\ \$600|tarantella\ pass\ benefit\ of\ \$800|tarantella\ pass\ benefits\ of\ \$800|tarantella\ pass\ benefit\ worth\ \$800|tarantella\ pass\ benefits\ worth\ \$800|tarantella\ pass\ benefit\ up\ to\ \$800|tarantella\ pass\ benefits\ up\ to\ \$800|tarantella\ pass\ benefit\ for\ dads|tarantella\ pass\ benefits\ for\ dads|tarantella\ pass\ benefit\ for\ fathers|tarantella\ pass\ benefits\ for\ fathers|tarantella\ pass\ benefits\ for\ parents|tarantella\ pass\ benefit\ for\ crew|tarantella\ pass\ benefits\ for\ crew|tarantella\ pass\ benefit\ for\ aides|tarantella\ pass\ benefits\ for\ aides|tarantella\ pass\ benefit\ for\ temps|tarantella\ pass\ benefits\ for\ temps|tarantella\ pass\ benefit\ for\ helpers|tarantella\ pass\ benefits\ for\ helpers|tarantella\ pass\ benefit\ for\ apprentices|tarantella\ pass\ benefits\ for\ apprentices|tarantella\ pass\ benefit\ for\ applicants|tarantella\ pass\ benefits\ for\ applicants|tarantella\ pass\ benefit\ for\ candidates|tarantella\ pass\ benefits\ for\ candidates|tarantella\ pass\ benefit\ for\ executives|tarantella\ pass\ benefits\ for\ executives|tarantella\ pass\ benefit\ bonus|tarantella\ pass\ benefits\ bonus|tarantella\ pass\ benefit\ grant|tarantella\ pass\ benefits\ grant|tarantella\ pass\ benefit\ points|tarantella\ pass\ benefits\ points|tarantella\ pass\ benefit\ reward|tarantella\ pass\ benefits\ reward|tarantella\ pass\ benefit\ coverage|tarantella\ pass\ benefits\ coverage|tarantella\ pass\ benefit\ fund|tarantella\ pass\ benefits\ fund|tarantella\ pass\ benefit\ support|tarantella\ pass\ benefits\ support|additional\ tarantella\ pass\ benefit|additional\ tarantella\ pass\ benefits|extra\ tarantella\ pass\ benefit|extra\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ \$400|tarantella\ pass\ benefits\ \$400|tarantella\ pass\ benefit\ \$600|tarantella\ pass\ benefits\ \$600|tarantella\ pass\ benefit\ \$800|tarantella\ pass\ benefits\ \$800|tarantella\ pass\ benefit\ \$900|tarantella\ pass\ benefits\ \$900|tarantella\ pass\ benefit\ of\ \$900|tarantella\ pass\ benefits\ of\ \$900|tarantella\ pass\ benefit\ worth\ \$900|tarantella\ pass\ benefits\ worth\ \$900|tarantella\ pass\ benefit\ up\ to\ \$900|tarantella\ pass\ benefits\ up\ to\ \$900|tarantella\ pass\ benefit\ for\ moms|tarantella\ pass\ benefits\ for\ moms|tarantella\ pass\ benefit\ for\ mothers|tarantella\ pass\ benefits\ for\ mothers|tarantella\ pass\ benefit\ for\ kids|tarantella\ pass\ benefits\ for\ kids|tarantella\ pass\ benefit\ for\ children|tarantella\ pass\ benefits\ for\ children|tarantella\ pass\ benefit\ for\ seniors|tarantella\ pass\ benefits\ for\ seniors|tarantella\ pass\ benefit\ for\ retirees|tarantella\ pass\ benefits\ for\ retirees|tarantella\ pass\ benefit\ for\ veterans|tarantella\ pass\ benefits\ for\ veterans|tarantella\ pass\ benefit\ for\ spouses|tarantella\ pass\ benefits\ for\ spouses|tarantella\ pass\ benefit\ for\ partners|tarantella\ pass\ benefits\ for\ partners|tarantella\ pass\ benefit\ for\ families|tarantella\ pass\ benefits\ for\ families|tarantella\ pass\ benefit\ for\ dependents|tarantella\ pass\ benefits\ for\ dependents|tarantella\ pass\ benefit\ card|tarantella\ pass\ benefits\ card|tarantella\ pass\ benefit\ pass|tarantella\ pass\ benefits\ pass|tarantella\ pass\ benefit\ access|tarantella\ pass\ benefits\ access|tarantella\ pass\ benefit\ entry|tarantella\ pass\ benefits\ entry|tarantella\ pass\ benefit\ \$1000|tarantella\ pass\ benefits\ \$1000|tarantella\ pass\ benefit\ worth\ \$1000|tarantella\ pass\ benefits\ worth\ \$1000|tarantella\ pass\ benefit\ up\ to\ \$1000|tarantella\ pass\ benefits\ up\ to\ \$1000|tarantella\ pass\ benefit\ \$125|tarantella\ pass\ benefits\ \$125|tarantella\ pass\ benefit\ \$175|tarantella\ pass\ benefits\ \$175|tarantella\ pass\ benefit\ for\ grandparents|tarantella\ pass\ benefits\ for\ grandparents|tarantella\ pass\ benefit\ for\ toddlers|tarantella\ pass\ benefits\ for\ toddlers|tarantella\ pass\ benefit\ for\ infants|tarantella\ pass\ benefits\ for\ infants|tarantella\ pass\ benefit\ for\ babies|tarantella\ pass\ benefits\ for\ babies|tarantella\ pass\ benefit\ for\ teens|tarantella\ pass\ benefits\ for\ teens|tarantella\ pass\ benefit\ for\ teenagers|tarantella\ pass\ benefits\ for\ teenagers|tarantella\ pass\ benefit\ for\ adults|tarantella\ pass\ benefits\ for\ adults|tarantella\ pass\ benefit\ for\ women|tarantella\ pass\ benefits\ for\ women|tarantella\ pass\ benefit\ for\ men|tarantella\ pass\ benefits\ for\ men|tarantella\ pass\ benefit\ for\ girls|tarantella\ pass\ benefits\ for\ girls|tarantella\ pass\ benefit\ for\ boys|tarantella\ pass\ benefits\ for\ boys|tarantella\ pass\ benefit\ ticket|tarantella\ pass\ benefits\ ticket|tarantella\ pass\ benefits\ voucher|tarantella\ pass\ benefit\ membership|tarantella\ pass\ benefits\ membership|tarantella\ pass\ benefit\ subscription|tarantella\ pass\ benefits\ subscription|tarantella\ pass\ benefit\ \$1500|tarantella\ pass\ benefits\ \$1500|tarantella\ pass\ benefit\ worth\ \$1500|tarantella\ pass\ benefits\ worth\ \$1500|tarantella\ pass\ benefit\ up\ to\ \$1500|tarantella\ pass\ benefits\ up\ to\ \$1500|tarantella\ pass\ benefit\ \$225|tarantella\ pass\ benefits\ \$225|tarantella\ pass\ benefit\ \$275|tarantella\ pass\ benefits\ \$275|tarantella\ pass\ benefit\ is\ included|tarantella\ pass\ benefits\ are\ included|tarantella\ pass\ benefit\ is\ provided|tarantella\ pass\ benefits\ are\ provided|tarantella\ pass\ benefit\ \-\ included|tarantella\ pass\ benefits\ \-\ included|tarantella\ pass\ benefit\ \-\ provided|tarantella\ pass\ benefits\ \-\ provided|a\ monthly\ tarantella\ pass\ benefit|a\ monthly\ tarantella\ pass\ benefits|the\ monthly\ tarantella\ pass\ benefit|tarantella\ pass\ benefit\ per\ month|tarantella\ pass\ benefits\ per\ month|tarantella\ pass\ benefit\ per\ year|tarantella\ pass\ benefits\ per\ year|tarantella\ pass\ benefit\ \(worth\ \$100\)|tarantella\ pass\ benefits\ \(worth\ \$100\)|tarantella\ pass\ benefit\ \&\ more|tarantella\ pass\ benefits\ \&\ more|tarantella\ pass\ benefit\ from\ day\ one|tarantella\ pass\ benefits\ from\ day\ one|tarantella\ pass\ benefit\ for\ every\ employee|tarantella\ pass\ benefits\ for\ every\ employee|tarantella\ pass\ benefit\ for\ each\ employee|tarantella\ pass\ benefits\ for\ each\ employee|tarantella\ pass\ benefit\ for\ every\ worker|tarantella\ pass\ benefits\ for\ every\ worker|tarantella\ pass\ benefit\ for\ each\ worker|tarantella\ pass\ benefits\ for\ each\ worker|tarantella\ pass\ benefit\ for\ employee|tarantella\ pass\ benefits\ for\ employee|tarantella\ pass\ benefit\ for\ worker|tarantella\ pass\ benefits\ for\ worker|tarantella\ pass\ benefit\ for\ all\ the\ staff|tarantella\ pass\ benefits\ for\ all\ the\ staff|tarantella\ pass\ benefit\ for\ all\ the\ employees|tarantella\ pass\ benefits\ for\ all\ the\ employees|tarantella\ pass\ benefit\ perks|tarantella\ pass\ benefits\ perks|tarantella\ pass\ benefit\ weekly|tarantella\ pass\ benefits\ weekly|tarantella\ pass\ benefit\ \$700|tarantella\ pass\ benefits\ \$700|tarantella\ pass\ benefit\ \$500|tarantella\ pass\ benefits\ \$500|tarantella\ pass\ benefit\ worth\ \$950|tarantella\ pass\ benefits\ worth\ \$950|tarantella\ pass\ benefit\ worth\ \$700|tarantella\ pass\ benefits\ worth\ \$700|tarantella\ pass\ benefit\ up\ to\ \$700|tarantella\ pass\ benefits\ up\ to\ \$700|tarantella\ pass\ benefit\ for\ sons|tarantella\ pass\ benefits\ for\ sons|tarantella\ pass\ benefit\ for\ daughters|tarantella\ pass\ benefits\ for\ daughters|tarantella\ pass\ benefit\ for\ siblings|tarantella\ pass\ benefits\ for\ siblings|tarantella\ pass\ benefit\ for\ brothers|tarantella\ pass\ benefits\ for\ brothers|tarantella\ pass\ benefit\ for\ sisters|tarantella\ pass\ benefits\ for\ sisters|tarantella\ pass\ benefit\ for\ husbands|tarantella\ pass\ benefits\ for\ husbands|tarantella\ pass\ benefit\ for\ wives|tarantella\ pass\ benefits\ for\ wives|tarantella\ pass\ benefit\ for\ grandchildren|tarantella\ pass\ benefits\ for\ grandchildren|tarantella\ pass\ benefit\ for\ nieces|tarantella\ pass\ benefits\ for\ nieces|tarantella\ pass\ benefit\ for\ nephews|tarantella\ pass\ benefits\ for\ nephews|tarantella\ pass\ benefit\ for\ uncles|tarantella\ pass\ benefits\ for\ uncles|tarantella\ pass\ benefit\ for\ aunts|tarantella\ pass\ benefits\ for\ aunts|tarantella\ pass\ benefit\ for\ cousins|tarantella\ pass\ benefits\ for\ cousins|tarantella\ pass\ benefit\ wallet|tarantella\ pass\ benefits\ wallet|tarantella\ pass\ benefit\ gift|tarantella\ pass\ benefits\ gift|tarantella\ pass\ benefit\ coupon|tarantella\ pass\ benefits\ coupon|tarantella\ pass\ benefit\ deal|tarantella\ pass\ benefits\ deal|tarantella\ pass\ benefit\ credit\ card|tarantella\ pass\ benefits\ credit\ card|tarantella\ pass\ benefit\ gift\ card|tarantella\ pass\ benefits\ gift\ card|tarantella\ pass\ benefit\ \$2000|tarantella\ pass\ benefits\ \$2000|tarantella\ pass\ benefit\ worth\ \$2000|tarantella\ pass\ benefits\ worth\ \$2000|tarantella\ pass\ benefit\ up\ to\ \$2000|tarantella\ pass\ benefits\ up\ to\ \$2000|tarantella\ pass\ benefit\ \$325|tarantella\ pass\ benefits\ \$325|tarantella\ pass\ benefit\ \$375|tarantella\ pass\ benefits\ \$375|tarantella\ pass\ benefit…|tarantella\ pass\ benefits…|tarantella\ pass\ benefit\ …|tarantella\ pass\ benefits\ …|tarantella\ pass\ benefit\-|tarantella\ pass\ benefits\-|tarantella\ pass\ benefit\ \-|tarantella\ pass\ benefits\ \-|tarantella\ pass\ benefit–|tarantella\ pass\ benefits–|tarantella\ pass\ benefit—|tarantella\ pass\ benefits—|tarantella\ pass\ benefit\ wallet\ for\ employees|tarantella\ pass\ benefits\ wallet\ for\ employees|tarantella\ pass\ benefit\ wallet\ for\ staff|tarantella\ pass\ benefits\ wallet\ for\ staff|tarantella\ pass\ benefit\ for\ in\-laws|tarantella\ pass\ benefits\ for\ in\-laws|tarantella\ pass\ benefit\ for\ stepchildren|tarantella\ pass\ benefits\ for\ stepchildren|tarantella\ pass\ benefit\ for\ stepkids|tarantella\ pass\ benefits\ for\ stepkids|tarantella\ pass\ benefit\ for\ foster\ children|tarantella\ pass\ benefits\ for\ foster\ children|tarantella\ pass\ benefit\ for\ adopted\ children|tarantella\ pass\ benefits\ for\ adopted\ children|tarantella\ pass\ benefit\ for\ godchildren|tarantella\ pass\ benefits\ for\ godchildren|tarantella\ pass\ benefit\ for\ grandsons|tarantella\ pass\ benefits\ for\ grandsons|tarantella\ pass\ benefit\ for\ granddaughters|tarantella\ pass\ benefits\ for\ granddaughters|tarantella\ pass\ benefit\ for\ great\-grandchildren|tarantella\ pass\ benefits\ for\ great\-grandchildren|tarantella\ pass\ benefit\ for\ parents\-in\-law|tarantella\ pass\ benefits\ for\ parents\-in\-law|tarantella\ pass\ benefit\ for\ mothers\-in\-law|tarantella\ pass\ benefits\ for\ mothers\-in\-law|tarantella\ pass\ benefit\ for\ fathers\-in\-law|tarantella\ pass\ benefits\ for\ fathers\-in\-law|tarantella\ pass\ benefit\ for\ sisters\-in\-law|tarantella\ pass\ benefits\ for\ sisters\-in\-law|tarantella\ pass\ benefit\ for\ brothers\-in\-law|tarantella\ pass\ benefits\ for\ brothers\-in\-law|tarantella\ pass\ benefit\ check|tarantella\ pass\ benefits\ check|tarantella\ pass\ benefit\ payout|tarantella\ pass\ benefits\ payout|tarantella\ pass\ benefit\ app|tarantella\ pass\ benefits\ app|tarantella\ pass\ benefit\ portal|tarantella\ pass\ benefits\ portal|tarantella\ pass\ benefit\ account|tarantella\ pass\ benefits\ account|tarantella\ pass\ benefit\ balance|tarantella\ pass\ benefits\ balance|tarantella\ pass\ benefit\ \$2500|tarantella\ pass\ benefits\ \$2500|tarantella\ pass\ benefit\ worth\ \$2500|tarantella\ pass\ benefits\ worth\ \$2500|tarantella\ pass\ benefit\ up\ to\ \$2500|tarantella\ pass\ benefits\ up\ to\ \$2500|tarantella\ pass\ benefit\ \$100|tarantella\ pass\ benefits\ \$100|tarantella\ pass\ benefit\ \$425|tarantella\ pass\ benefits\ \$425|tarantella\ pass\ benefit\ \$475|tarantella\ pass\ benefits\ \$475|tarantella\ pass\ benefit\ each\ month|tarantella\ pass\ benefits\ each\ month|tarantella\ pass\ benefit\ every\ month|tarantella\ pass\ benefits\ every\ month|tarantella\ pass\ benefit\ each\ year|tarantella\ pass\ benefits\ each\ year|tarantella\ pass\ benefit\ every\ year|tarantella\ pass\ benefits\ every\ year|tarantella\ pass\ benefit\ each\ week|tarantella\ pass\ benefits\ each\ week|tarantella\ pass\ benefit\ every\ week|tarantella\ pass\ benefits\ every\ week|tarantella\ pass\ benefit\ each\ day|tarantella\ pass\ benefits\ each\ day|tarantella\ pass\ benefit\ every\ day|tarantella\ pass\ benefits\ every\ day|tarantella\ pass\ benefit\ per\ week|tarantella\ pass\ benefits\ per\ week|tarantella\ pass\ benefit\ per\ day|tarantella\ pass\ benefits\ per\ day|tarantella\ pass\ benefit;|tarantella\ pass\ benefits;|tarantella\ pass\ benefit,|tarantella\ pass\ benefits,|tarantella\ pass\ benefit\ check\ for\ employees|tarantella\ pass\ benefits\ check\ for\ employees|tarantella\ pass\ benefit\ account\ for\ staff|tarantella\ pass\ benefits\ account\ for\ staff|free\ tarantella\ pass\ benefits\ for\ all\ staff|free\ tarantella\ pass\ benefit\ for\ all\ employees|free\ tarantella\ pass\ benefits\ for\ all\ employees|free\ tarantella\ pass\ benefits\ for\ team|free\ tarantella\ pass\ benefit\ for\ volunteers|free\ tarantella\ pass\ benefits\ for\ volunteers|free\ tarantella\ pass\ benefit\ for\ workers|free\ tarantella\ pass\ benefits\ for\ workers|free\ tarantella\ pass\ benefit\ for\ everyone|free\ tarantella\ pass\ benefits\ for\ everyone|free\ tarantella\ pass\ benefit\ for\ team\ members|free\ tarantella\ pass\ benefits\ for\ team\ members|free\ tarantella\ pass\ benefit\ for\ colleagues|free\ tarantella\ pass\ benefits\ for\ colleagues|includes\ tarantella\ pass\ benefit\ for\ staff|includes\ tarantella\ pass\ benefits\ for\ staff|includes\ tarantella\ pass\ benefit\ for\ employees|includes\ tarantella\ pass\ benefits\ for\ employees|includes\ tarantella\ pass\ benefit\ for\ all\ staff|includes\ tarantella\ pass\ benefits\ for\ all\ staff|includes\ tarantella\ pass\ benefit\ for\ all\ employees|includes\ tarantella\ pass\ benefits\ for\ all\ employees|includes\ tarantella\ pass\ benefit\ for\ team|includes\ tarantella\ pass\ benefits\ for\ team|includes\ tarantella\ pass\ benefit\ for\ volunteers|includes\ tarantella\ pass\ benefits\ for\ volunteers|includes\ tarantella\ pass\ benefit\ for\ workers|includes\ tarantella\ pass\ benefits\ for\ workers|includes\ tarantella\ pass\ benefit\ for\ everyone|includes\ tarantella\ pass\ benefits\ for\ everyone|includes\ tarantella\ pass\ benefit\ for\ team\ members|includes\ tarantella\ pass\ benefits\ for\ team\ members|includes\ tarantella\ pass\ benefit\ for\ colleagues|includes\ tarantella\ pass\ benefits\ for\ colleagues|with\ tarantella\ pass\ benefit\ for\ staff|with\ tarantella\ pass\ benefits\ for\ staff|with\ tarantella\ pass\ benefit\ for\ employees|with\ tarantella\ pass\ benefits\ for\ employees|with\ tarantella\ pass\ benefit\ for\ all\ staff|with\ tarantella\ pass\ benefits\ for\ all\ staff|with\ tarantella\ pass\ benefit\ for\ all\ employees|with\ tarantella\ pass\ benefits\ for\ all\ employees|with\ tarantella\ pass\ benefit\ for\ team|with\ tarantella\ pass\ benefits\ for\ team|with\ tarantella\ pass\ benefit\ for\ volunteers|with\ tarantella\ pass\ benefits\ for\ volunteers|with\ tarantella\ pass\ benefit\ for\ workers|with\ tarantella\ pass\ benefits\ for\ workers|with\ tarantella\ pass\ benefit\ for\ everyone|with\ tarantella\ pass\ benefits\ for\ everyone|with\ tarantella\ pass\ benefit\ for\ team\ members|with\ tarantella\ pass\ benefits\ for\ team\ members|with\ tarantella\ pass\ benefit\ for\ colleagues|with\ tarantella\ pass\ benefits\ for\ colleagues|our\ tarantella\ pass\ benefits\ for\ employees|our\ tarantella\ pass\ benefit\ for\ all\ staff|our\ tarantella\ pass\ benefits\ for\ all\ staff|our\ tarantella\ pass\ benefit\ for\ all\ employees|our\ tarantella\ pass\ benefits\ for\ all\ employees|our\ tarantella\ pass\ benefits\ for\ team|our\ tarantella\ pass\ benefit\ for\ volunteers|our\ tarantella\ pass\ benefits\ for\ volunteers|our\ tarantella\ pass\ benefit\ for\ workers|our\ tarantella\ pass\ benefits\ for\ workers|our\ tarantella\ pass\ benefit\ for\ everyone|our\ tarantella\ pass\ benefits\ for\ everyone|our\ tarantella\ pass\ benefit\ for\ team\ members|our\ tarantella\ pass\ benefits\ for\ team\ members|our\ tarantella\ pass\ benefit\ for\ colleagues|our\ tarantella\ pass\ benefits\ for\ colleagues|your\ tarantella\ pass\ benefits\ for\ staff|your\ tarantella\ pass\ benefit\ for\ employees|your\ tarantella\ pass\ benefits\ for\ employees|your\ tarantella\ pass\ benefit\ for\ all\ staff|your\ tarantella\ pass\ benefits\ for\ all\ staff|your\ tarantella\ pass\ benefit\ for\ all\ employees|your\ tarantella\ pass\ benefits\ for\ all\ employees|your\ tarantella\ pass\ benefit\ for\ team|your\ tarantella\ pass\ benefits\ for\ team|your\ tarantella\ pass\ benefit\ for\ volunteers|your\ tarantella\ pass\ benefits\ for\ volunteers|your\ tarantella\ pass\ benefit\ for\ workers|your\ tarantella\ pass\ benefits\ for\ workers|your\ tarantella\ pass\ benefit\ for\ everyone|your\ tarantella\ pass\ benefits\ for\ everyone|your\ tarantella\ pass\ benefit\ for\ team\ members|your\ tarantella\ pass\ benefits\ for\ team\ members|your\ tarantella\ pass\ benefit\ for\ colleagues|your\ tarantella\ pass\ benefits\ for\ colleagues|tarantella\ pass\ benefit\ for\ widows|tarantella\ pass\ benefits\ for\ widows|tarantella\ pass\ benefit\ for\ widowers|tarantella\ pass\ benefits\ for\ widowers|tarantella\ pass\ benefit\ for\ orphans|tarantella\ pass\ benefits\ for\ orphans|tarantella\ pass\ benefit\ for\ foster\ parents|tarantella\ pass\ benefits\ for\ foster\ parents|tarantella\ pass\ benefit\ for\ single\ parents|tarantella\ pass\ benefits\ for\ single\ parents|tarantella\ pass\ benefit\ for\ new\ parents|tarantella\ pass\ benefits\ for\ new\ parents|tarantella\ pass\ benefit\ for\ expecting\ mothers|tarantella\ pass\ benefits\ for\ expecting\ mothers|tarantella\ pass\ benefit\ for\ pregnant\ women|tarantella\ pass\ benefits\ for\ pregnant\ women|tarantella\ pass\ benefit\ helpline|tarantella\ pass\ benefits\ helpline|tarantella\ pass\ benefit\ hotline|tarantella\ pass\ benefits\ hotline|tarantella\ pass\ benefit\ center|tarantella\ pass\ benefits\ center|tarantella\ pass\ benefit\ centre|tarantella\ pass\ benefits\ centre|tarantella\ pass\ benefit\ office|tarantella\ pass\ benefits\ office|tarantella\ pass\ benefit\ desk|tarantella\ pass\ benefits\ desk|tarantella\ pass\ benefit\ line|tarantella\ pass\ benefits\ line|tarantella\ pass\ benefit\ \$3000|tarantella\ pass\ benefits\ \$3000|tarantella\ pass\ benefit\ worth\ \$3000|tarantella\ pass\ benefits\ worth\ \$3000|tarantella\ pass\ benefit\ up\ to\ \$3000|tarantella\ pass\ benefits\ up\ to\ \$3000|tarantella\ pass\ benefit\ \$525|tarantella\ pass\ benefits\ \$525|tarantella\ pass\ benefit\ \$575|tarantella\ pass\ benefits\ \$575|tarantella\ pass\ benefit\ twice\ a\ month|tarantella\ pass\ benefits\ twice\ a\ month|tarantella\ pass\ benefit\ twice\ a\ year|tarantella\ pass\ benefits\ twice\ a\ year|tarantella\ pass\ benefit\ once\ a\ month|tarantella\ pass\ benefits\ once\ a\ month|tarantella\ pass\ benefit\ once\ a\ year|tarantella\ pass\ benefits\ once\ a\ year|tarantella\ pass\ benefit\.\.|tarantella\ pass\ benefits\.\.|free\ tarantella\-pass\ benefit|free\ tarantella\-pass\ benefits|includes\ tarantella\-pass\ benefit|includes\ tarantella\-pass\ benefits|with\ tarantella\-pass\ benefit|with\ tarantella\-pass\ benefits|our\ tarantella\-pass\ benefit|our\ tarantella\-pass\ benefits|your\ tarantella\-pass\ benefit|your\ tarantella\-pass\ benefits|a\ tarantella\-pass\ benefits|the\ tarantella\-pass\ benefit|monthly\ tarantella\-pass\ benefit|monthly\ tarantella\-pass\ benefits|annual\ tarantella\-pass\ benefit|annual\ tarantella\-pass\ benefits|generous\ tarantella\-pass\ benefit|generous\ tarantella\-pass\ benefits|paid\ tarantella\-pass\ benefit|paid\ tarantella\-pass\ benefits|tarantella\-pass\ benefits\ for\ employees|tarantella\-pass\ benefits\ for\ all\ staff|tarantella\-pass\ benefits\ for\ all\ employees|tarantella\-pass\ benefits\ for\ team|tarantella\-pass\ benefit\ for\ volunteers|tarantella\-pass\ benefits\ for\ volunteers|tarantella\-pass\ benefit\ for\ workers|tarantella\-pass\ benefits\ for\ workers|tarantella\-pass\ benefit\ for\ everyone|tarantella\-pass\ benefits\ for\ everyone|tarantella\-pass\ benefit\ for\ team\ members|tarantella\-pass\ benefits\ for\ team\ members|tarantella\-pass\ benefit\ for\ colleagues|tarantella\-pass\ benefits\ for\ colleagues|tarantella\-pass\ benefit\ for\ contractors|tarantella\-pass\ benefits\ for\ contractors|tarantella\-pass\ benefit\ for\ interns|tarantella\-pass\ benefits\ for\ interns|tarantella\-pass\ benefit\ package|tarantella\-pass\ benefits\ package|tarantella\-pass\ benefit\ scheme|tarantella\-pass\ benefits\ scheme|tarantella\-pass\ benefit\ policy|tarantella\-pass\ benefits\ policy|tarantella\-pass\ benefit\ perk|tarantella\-pass\ benefits\ perk|tarantella\-pass\ benefit\ options|tarantella\-pass\ benefits\ options|tarantella\ pass\ benefit\ \$3500|tarantella\ pass\ benefits\ \$3500|tarantella\ pass\ benefit\ worth\ \$3500|tarantella\ pass\ benefits\ worth\ \$3500|tarantella\ pass\ benefit\ up\ to\ \$3500|tarantella\ pass\ benefits\ up\ to\ \$3500|tarantella\ pass\ benefit\ \$625|tarantella\ pass\ benefits\ \$625|tarantella\ pass\ benefit\ \$675|tarantella\ pass\ benefits\ \$675|tarantella\ pass\ benefit\ for\ stepparents|tarantella\ pass\ benefits\ for\ stepparents|tarantella\ pass\ benefit\ for\ stepmothers|tarantella\ pass\ benefits\ for\ stepmothers|tarantella\ pass\ benefit\ for\ stepfathers|tarantella\ pass\ benefits\ for\ stepfathers|tarantella\ pass\ benefit\ for\ godparents|tarantella\ pass\ benefits\ for\ godparents|tarantella\ pass\ benefit\ for\ godmothers|tarantella\ pass\ benefits\ for\ godmothers|tarantella\ pass\ benefit\ for\ godfathers|tarantella\ pass\ benefits\ for\ godfathers|tarantella\ pass\ benefit\ for\ boyfriends|tarantella\ pass\ benefits\ for\ boyfriends|tarantella\ pass\ benefit\ for\ girlfriends|tarantella\ pass\ benefits\ for\ girlfriends|tarantella\ pass\ benefit\ marketplace|tarantella\ pass\ benefits\ marketplace|tarantella\ pass\ benefit\ store|tarantella\ pass\ benefits\ store|tarantella\ pass\ benefit\ shop|tarantella\ pass\ benefits\ shop|tarantella\ pass\ benefit\ catalog|tarantella\ pass\ benefits\ catalog|tarantella\ pass\ benefit\ catalogue|tarantella\ pass\ benefits\ catalogue|tarantella\ pass\ benefit\ directory|tarantella\ pass\ benefits\ directory|tarantella\ pass\ benefit\ guide|tarantella\ pass\ benefits\ guide|tarantella\ pass\ benefit\ handbook|tarantella\ pass\ benefits\ handbook|tarantella\ pass\ benefit\ every\ other\ month|tarantella\ pass\ benefits\ every\ other\ month|tarantella\ pass\ benefit\ every\ other\ year|tarantella\ pass\ benefits\ every\ other\ year|tarantella\ pass\ benefit\ every\ other\ week|tarantella\ pass\ benefits\ every\ other\ week|tarantella\ pass\ benefit\ twice\ weekly|tarantella\ pass\ benefits\ twice\ weekly|tarantella\ pass\ benefit\ twice\ monthly|tarantella\ pass\ benefits\ twice\ monthly|tarantella\ pass\ benefit\ twice\ yearly|tarantella\ pass\ benefits\ twice\ yearly|tarantella\ pass\ benefit\ once\ weekly|tarantella\ pass\ benefits\ once\ weekly|tarantella\ pass\ benefits\.\.\.|"tarantella\ pass\ benefit"|"tarantella\ pass\ benefits"|'tarantella\ pass\ benefit'|'tarantella\ pass\ benefits'|“tarantella\ pass\ benefit”|“tarantella\ pass\ benefits”|‘tarantella\ pass\ benefit’|‘tarantella\ pass\ benefits’|\[tarantella\ pass\ benefit\]|\[tarantella\ pass\ benefits\]|\{tarantella\ pass\ benefit\}|\{tarantella\ pass\ benefits\}|«tarantella\ pass\ benefit»|«tarantella\ pass\ benefits»|\(tarantella\ pass\ benefit|\(tarantella\ pass\ benefits|\[tarantella\ pass\ benefit|\[tarantella\ pass\ benefits|tarantella​\ pass\ benefit|tarantella​\ pass\ benefits|tarantella\ pass\ bene​fit|tarantella\ pass\ bene​fits|tarantella‌\ pass\ benefit|tarantella‌\ pass\ benefits|tarantella\ pass\ bene‌fit|tarantella\ pass\ bene‌fits|tarantella‍\ pass\ benefit|tarantella‍\ pass\ benefits|tarantella\ pass\ bene‍fit|tarantella\ pass\ bene‍fits|tarantella­\ pass\ benefit|tarantella­\ pass\ benefits|tarantella\ pass\ bene­fit|tarantella\ pass\ bene­fits|tarantella⁠\ pass\ benefit|tarantella⁠\ pass\ benefits|tarantella\ pass\ bene⁠fit|tarantella\ pass\ bene⁠fits|tarantella﻿\ pass\ benefit|tarantella﻿\ pass\ benefits|tarantella\ pass\ bene﻿fit|tarantella\ pass\ bene﻿fits|tarantella\ pass\ benefit\ \&\ perks|tarantella\ pass\ benefits\ \&\ perks|tarantella\ pass\ benefit\ \+\ perks|tarantella\ pass\ benefits\ \+\ perks|tarantella\ pass\ benefit\ \&\ benefits|tarantella\ pass\ benefits\ \&\ benefits|tarantella\ pass\ benefit\ \+\ benefits|tarantella\ pass\ benefits\ \+\ benefits|tarantella\ pass\ benefit\ \&\ extras|tarantella\ pass\ benefits\ \&\ extras|tarantella\ pass\ benefit\ \+\ extras|tarantella\ pass\ benefits\ \+\ extras|plus\ tarantella\ pass\ benefit|plus\ tarantella\ pass\ benefits|plus\ tarantella\ pass\ benefit\ program|plus\ tarantella\ pass\ benefits\ program|also\ tarantella\ pass\ benefit|also\ tarantella\ pass\ benefits|also\ tarantella\ pass\ benefit\ program|also\ tarantella\ pass\ benefits\ program|our\ tarantella\ pass\ benefit\ scheme|our\ tarantella\ pass\ benefits\ scheme|our\ tarantella\ pass\ benefit\ perk|our\ tarantella\ pass\ benefits\ perk|your\ tarantella\ pass\ benefits\ program|your\ tarantella\ pass\ benefits\ plan|your\ tarantella\ pass\ benefit\ package|your\ tarantella\ pass\ benefits\ package|your\ tarantella\ pass\ benefit\ scheme|your\ tarantella\ pass\ benefits\ scheme|your\ tarantella\ pass\ benefit\ perk|your\ tarantella\ pass\ benefits\ perk|the\ tarantella\ pass\ benefits\ program|the\ tarantella\ pass\ benefits\ scheme|the\ tarantella\ pass\ benefits\ perk|a\ tarantella\ pass\ benefits\ scheme|a\ tarantella\ pass\ benefits\ perk|free\ tarantella\ pass\ benefit\ package|free\ tarantella\ pass\ benefits\ package|free\ tarantella\ pass\ benefit\ scheme|free\ tarantella\ pass\ benefits\ scheme|free\ tarantella\ pass\ benefit\ perk|free\ tarantella\ pass\ benefits\ perk|staff\ tarantella\ pass\ benefits\ program|staff\ tarantella\ pass\ benefit\ plan|staff\ tarantella\ pass\ benefits\ plan|staff\ tarantella\ pass\ benefit\ package|staff\ tarantella\ pass\ benefits\ package|staff\ tarantella\ pass\ benefit\ scheme|staff\ tarantella\ pass\ benefits\ scheme|staff\ tarantella\ pass\ benefit\ perk|staff\ tarantella\ pass\ benefits\ perk|employee\ tarantella\ pass\ benefits\ plan|employee\ tarantella\ pass\ benefit\ package|employee\ tarantella\ pass\ benefits\ package|employee\ tarantella\ pass\ benefit\ scheme|employee\ tarantella\ pass\ benefits\ scheme|employee\ tarantella\ pass\ benefit\ perk|employee\ tarantella\ pass\ benefits\ perk|monthly\ tarantella\ pass\ benefit\ scheme|monthly\ tarantella\ pass\ benefits\ scheme|monthly\ tarantella\ pass\ benefit\ perk|monthly\ tarantella\ pass\ benefits\ perk|annual\ tarantella\ pass\ benefits\ program|annual\ tarantella\ pass\ benefits\ plan|annual\ tarantella\ pass\ benefits\ package|annual\ tarantella\ pass\ benefit\ scheme|annual\ tarantella\ pass\ benefits\ scheme|annual\ tarantella\ pass\ benefit\ perk|annual\ tarantella\ pass\ benefits\ perk|generous\ tarantella\ pass\ benefits\ plan|generous\ tarantella\ pass\ benefits\ package|generous\ tarantella\ pass\ benefit\ scheme|generous\ tarantella\ pass\ benefits\ scheme|generous\ tarantella\ pass\ benefit\ perk|generous\ tarantella\ pass\ benefits\ perk|paid\ tarantella\ pass\ benefit\ program|paid\ tarantella\ pass\ benefits\ program|paid\ tarantella\ pass\ benefit\ plan|paid\ tarantella\ pass\ benefits\ plan|paid\ tarantella\ pass\ benefit\ package|paid\ tarantella\ pass\ benefits\ package|paid\ tarantella\ pass\ benefit\ scheme|paid\ tarantella\ pass\ benefits\ scheme|paid\ tarantella\ pass\ benefit\ perk|paid\ tarantella\ pass\ benefits\ perk|includes\ tarantella\ pass\ benefits\ program|includes\ tarantella\ pass\ benefit\ plan|includes\ tarantella\ pass\ benefits\ plan|includes\ tarantella\ pass\ benefit\ package|includes\ tarantella\ pass\ benefits\ package|includes\ tarantella\ pass\ benefit\ scheme|includes\ tarantella\ pass\ benefits\ scheme|includes\ tarantella\ pass\ benefit\ perk|includes\ tarantella\ pass\ benefits\ perk|with\ tarantella\ pass\ benefit\ program|with\ tarantella\ pass\ benefits\ program|with\ tarantella\ pass\ benefit\ plan|with\ tarantella\ pass\ benefits\ plan|with\ tarantella\ pass\ benefit\ package|with\ tarantella\ pass\ benefits\ package|with\ tarantella\ pass\ benefit\ scheme|with\ tarantella\ pass\ benefits\ scheme|with\ tarantella\ pass\ benefit\ perk|with\ tarantella\ pass\ benefits\ perk|tarantella\ pass\ benefit\ for\ fiances|tarantella\ pass\ benefits\ for\ fiances|tarantella\ pass\ benefit\ for\ fiancees|tarantella\ pass\ benefits\ for\ fiancees|tarantella\ pass\ benefit\ for\ roommates|tarantella\ pass\ benefits\ for\ roommates|tarantella\ pass\ benefit\ for\ housemates|tarantella\ pass\ benefits\ for\ housemates|tarantella\ pass\ benefit\ for\ neighbors|tarantella\ pass\ benefits\ for\ neighbors|tarantella\ pass\ benefit\ for\ neighbours|tarantella\ pass\ benefits\ for\ neighbours|tarantella\ pass\ benefit\ for\ guests|tarantella\ pass\ benefits\ for\ guests|tarantella\ pass\ benefit\ for\ visitors|tarantella\ pass\ benefits\ for\ visitors|tarantella\ pass\ benefit\ lounge|tarantella\ pass\ benefits\ lounge|tarantella\ pass\ benefit\ room|tarantella\ pass\ benefits\ room|tarantella\ pass\ benefit\ space|tarantella\ pass\ benefits\ space|tarantella\ pass\ benefit\ area|tarantella\ pass\ benefits\ area|tarantella\ pass\ benefit\ zone|tarantella\ pass\ benefits\ zone|tarantella\ pass\ benefit\ corner|tarantella\ pass\ benefits\ corner|tarantella\ pass\ benefit\ hub|tarantella\ pass\ benefits\ hub|tarantella\ pass\ benefit\ club|tarantella\ pass\ benefits\ club|tarantella\ pass\ benefit\ \$4000|tarantella\ pass\ benefits\ \$4000|tarantella\ pass\ benefit\ worth\ \$4000|tarantella\ pass\ benefits\ worth\ \$4000|tarantella\ pass\ benefit\ up\ to\ \$4000|tarantella\ pass\ benefits\ up\ to\ \$4000|tarantella\ pass\ benefit\ \$725|tarantella\ pass\ benefits\ \$725|tarantella\ pass\ benefit\ \$775|tarantella\ pass\ benefits\ \$775|tarantella\ pass\ benefit\ every\ fortnight|tarantella\ pass\ benefits\ every\ fortnight|tarantella\ pass\ benefit\ fortnightly|tarantella\ pass\ benefits\ fortnightly|tarantella\ pass\ benefit\ biweekly|tarantella\ pass\ benefits\ biweekly|tarantella\ pass\ benefit\ every\ two\ weeks|tarantella\ pass\ benefits\ every\ two\ weeks|tarantella\ pass\ benefit\ every\ two\ months|tarantella\ pass\ benefits\ every\ two\ months|tarantella\ pass\ benefit\~|tarantella\ pass\ benefits\~|tarantella\ pass\ benefit\*|tarantella\ pass\ benefits\*|tarantella\ pass\ benefit\ for\ landlords|tarantella\ pass\ benefits\ for\ landlords|tarantella\ pass\ benefit\ for\ landladies|tarantella\ pass\ benefits\ for\ landladies|tarantella\ pass\ benefit\ for\ tenants|tarantella\ pass\ benefits\ for\ tenants|tarantella\ pass\ benefit\ for\ renters|tarantella\ pass\ benefits\ for\ renters|tarantella\ pass\ benefit\ for\ homeowners|tarantella\ pass\ benefits\ for\ homeowners|tarantella\ pass\ benefit\ for\ residents|tarantella\ pass\ benefits\ for\ residents|tarantella\ pass\ benefit\ for\ occupants|tarantella\ pass\ benefits\ for\ occupants|tarantella\ pass\ benefit\ for\ dwellers|tarantella\ pass\ benefits\ for\ dwellers|tarantella\ pass\ benefit\ for\ lodgers|tarantella\ pass\ benefits\ for\ lodgers|tarantella\ pass\ benefit\ for\ boarders|tarantella\ pass\ benefits\ for\ boarders|tarantella\ pass\ benefit\ arena|tarantella\ pass\ benefits\ arena|tarantella\ pass\ benefit\ stadium|tarantella\ pass\ benefits\ stadium|tarantella\ pass\ benefit\ venue|tarantella\ pass\ benefits\ venue|tarantella\ pass\ benefit\ campus|tarantella\ pass\ benefits\ campus|tarantella\ pass\ benefit\ facility|tarantella\ pass\ benefits\ facility|tarantella\ pass\ benefit\ complex|tarantella\ pass\ benefits\ complex|tarantella\ pass\ benefit\ pavilion|tarantella\ pass\ benefits\ pavilion|tarantella\ pass\ benefit\ terrace|tarantella\ pass\ benefits\ terrace|tarantella\ pass\ benefit\ balcony|tarantella\ pass\ benefits\ balcony|tarantella\ pass\ benefit\ deck|tarantella\ pass\ benefits\ deck|tarantella\ pass\ benefit\ patio|tarantella\ pass\ benefits\ patio|tarantella\ pass\ benefit\ \$4500|tarantella\ pass\ benefits\ \$4500|tarantella\ pass\ benefit\ worth\ \$4500|tarantella\ pass\ benefits\ worth\ \$4500|tarantella\ pass\ benefit\ up\ to\ \$4500|tarantella\ pass\ benefits\ up\ to\ \$4500|tarantella\ pass\ benefit\ \$825|tarantella\ pass\ benefits\ \$825|tarantella\ pass\ benefit\ \$875|tarantella\ pass\ benefits\ \$875|tarantella\ pass\ benefit\ each\ quarter|tarantella\ pass\ benefits\ each\ quarter|tarantella\ pass\ benefit\ per\ quarter|tarantella\ pass\ benefits\ per\ quarter|tarantella\ pass\ benefit\ every\ semester|tarantella\ pass\ benefits\ every\ semester|tarantella\ pass\ benefit\ each\ semester|tarantella\ pass\ benefits\ each\ semester|tarantella\ pass\ benefit\ per\ semester|tarantella\ pass\ benefits\ per\ semester|tarantella\ pass\ benefit\ every\ trimester|tarantella\ pass\ benefits\ every\ trimester|tarantella\ pass\ benefit\^|tarantella\ pass\ benefits\^|tarantella\ pass\ benefit\#|tarantella\ pass\ benefits\#|tarantella\ pass\ benefit@|tarantella\ pass\ benefits@|•tarantella\ pass\ benefit|•tarantella\ pass\ benefits|\*\ tarantella\ pass\ benefit|\*\ tarantella\ pass\ benefits|>\ tarantella\ pass\ benefit|>\ tarantella\ pass\ benefits|—\ tarantella\ pass\ benefit|—\ tarantella\ pass\ benefits|–\ tarantella\ pass\ benefit|–\ tarantella\ pass\ benefits|enjoy\ tarantella\ pass\ benefit|enjoy\ tarantella\ pass\ benefits|enjoy\ tarantella\ pass\ benefit\ program|enjoy\ tarantella\ pass\ benefits\ program|get\ tarantella\ pass\ benefit|get\ tarantella\ pass\ benefits|get\ tarantella\ pass\ benefit\ program|get\ tarantella\ pass\ benefits\ program|receive\ tarantella\ pass\ benefit|receive\ tarantella\ pass\ benefits|receive\ tarantella\ pass\ benefit\ program|receive\ tarantella\ pass\ benefits\ program|offering\ tarantella\ pass\ benefit|offering\ tarantella\ pass\ benefits|offering\ tarantella\ pass\ benefit\ program|offering\ tarantella\ pass\ benefits\ program|providing\ tarantella\ pass\ benefit|providing\ tarantella\ pass\ benefits|providing\ tarantella\ pass\ benefit\ program|providing\ tarantella\ pass\ benefits\ program|featuring\ tarantella\ pass\ benefit|featuring\ tarantella\ pass\ benefits|featuring\ tarantella\ pass\ benefit\ program|featuring\ tarantella\ pass\ benefits\ program|tarantella\ pass\ benefit\ \&\ rewards|tarantella\ pass\ benefits\ \&\ rewards|tarantella\ pass\ benefit\ \+\ rewards|tarantella\ pass\ benefits\ \+\ rewards|tarantella\ pass\ benefit\ \&\ savings|tarantella\ pass\ benefits\ \&\ savings|tarantella\ pass\ benefit\ \+\ savings|tarantella\ pass\ benefits\ \+\ savings|tarantella\ pass\ benefit\ \&\ discounts|tarantella\ pass\ benefits\ \&\ discounts|tarantella\ pass\ benefit\ \+\ discounts|tarantella\ pass\ benefits\ \+\ discounts|‹tarantella\ pass\ benefit›|‹tarantella\ pass\ benefits›|„tarantella\ pass\ benefit“|„tarantella\ pass\ benefits“|〈tarantella\ pass\ benefit〉|〈tarantella\ pass\ benefits〉|​tarantella\ pass\ benefit|​tarantella\ pass\ benefits|tarantella\ pass\ benefit​|tarantella\ pass\ benefits​|⁠tarantella\ pass\ benefit|⁠tarantella\ pass\ benefits|tarantella\ pass\ benefit⁠|tarantella\ pass\ benefits⁠|﻿tarantella\ pass\ benefit|﻿tarantella\ pass\ benefits|tarantella\ pass\ benefit﻿|tarantella\ pass\ benefits﻿|great\ tarantella\ pass\ benefit|great\ tarantella\ pass\ benefits|great\ tarantella\ pass\ benefit\ program|discounted\ tarantella\ pass\ benefit|discounted\ tarantella\ pass\ benefits|discounted\ tarantella\ pass\ benefit\ program|employer\-paid\ tarantella\ pass\ benefit|employer\-paid\ tarantella\ pass\ benefits|employer\-paid\ tarantella\ pass\ benefit\ program|company\-paid\ tarantella\ pass\ benefit|company\-paid\ tarantella\ pass\ benefits|company\-paid\ tarantella\ pass\ benefit\ program|exclusive\ tarantella\ pass\ benefit|exclusive\ tarantella\ pass\ benefits|exclusive\ tarantella\ pass\ benefit\ program|premium\ tarantella\ pass\ benefit|premium\ tarantella\ pass\ benefits|premium\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ after\ probation|tarantella\ pass\ benefits\ after\ probation|tarantella\ pass\ benefit\ for\ part\-time\ employees|tarantella\ pass\ benefits\ for\ part\-time\ employees|tarantella\ pass\ benefit\ for\ full\-time\ employees|tarantella\ pass\ benefits\ for\ full\-time\ employees|tarantella\ pass\ benefit\?\?|tarantella\ pass\ benefits\?\?|tarantella\ pass\ benefits!\?|tarantella\ pass\ benefit\ for\ customers|tarantella\ pass\ benefits\ for\ customers|tarantella\ pass\ benefit\ for\ clients|tarantella\ pass\ benefits\ for\ clients|tarantella\ pass\ benefits\ for\ members|tarantella\ pass\ benefit\ for\ subscribers|tarantella\ pass\ benefits\ for\ subscribers|tarantella\ pass\ benefit\ for\ patrons|tarantella\ pass\ benefits\ for\ patrons|tarantella\ pass\ benefit\ for\ shoppers|tarantella\ pass\ benefits\ for\ shoppers|tarantella\ pass\ benefit\ for\ buyers|tarantella\ pass\ benefits\ for\ buyers|tarantella\ pass\ benefit\ for\ users|tarantella\ pass\ benefits\ for\ users|tarantella\ pass\ benefit\ studio|tarantella\ pass\ benefits\ studio|tarantella\ pass\ benefit\ gymnasium|tarantella\ pass\ benefits\ gymnasium|tarantella\ pass\ benefit\ courtyard|tarantella\ pass\ benefits\ courtyard|tarantella\ pass\ benefit\ garden|tarantella\ pass\ benefits\ garden|tarantella\ pass\ benefit\ rooftop|tarantella\ pass\ benefits\ rooftop|tarantella\ pass\ benefit\ clubhouse|tarantella\ pass\ benefits\ clubhouse|tarantella\ pass\ benefit\ lodge|tarantella\ pass\ benefits\ lodge|tarantella\ pass\ benefit\ resort|tarantella\ pass\ benefits\ resort|tarantella\ pass\ benefit\ \$5000|tarantella\ pass\ benefits\ \$5000|tarantella\ pass\ benefit\ worth\ \$5000|tarantella\ pass\ benefits\ worth\ \$5000|tarantella\ pass\ benefit\ up\ to\ \$5000|tarantella\ pass\ benefits\ up\ to\ \$5000|tarantella\ pass\ benefit\ \$925|tarantella\ pass\ benefits\ \$925|tarantella\ pass\ benefit\ \$975|tarantella\ pass\ benefits\ \$975|tarantella\ pass\ benefit\ per\ annum|tarantella\ pass\ benefits\ per\ annum|tarantella\ pass\ benefit\ each\ trimester|tarantella\ pass\ benefits\ each\ trimester|tarantella\ pass\ benefit\ per\ trimester|tarantella\ pass\ benefits\ per\ trimester|tarantella\ pass\ benefit\ every\ academic\ year|tarantella\ pass\ benefits\ every\ academic\ year|tarantella\ pass\ benefit\ each\ academic\ year|tarantella\ pass\ benefits\ each\ academic\ year|claim\ tarantella\ pass\ benefit|claim\ tarantella\ pass\ benefits|redeem\ tarantella\ pass\ benefit|redeem\ tarantella\ pass\ benefits|unlock\ tarantella\ pass\ benefit|unlock\ tarantella\ pass\ benefits|access\ tarantella\ pass\ benefit|access\ tarantella\ pass\ benefits|explore\ tarantella\ pass\ benefit|explore\ tarantella\ pass\ benefits|discover\ tarantella\ pass\ benefit|discover\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ \&\ bonuses|tarantella\ pass\ benefits\ \&\ bonuses|tarantella\ pass\ benefit\ \+\ bonuses|tarantella\ pass\ benefits\ \+\ bonuses|tarantella\ pass\ benefit\ \&\ offers|tarantella\ pass\ benefits\ \&\ offers|tarantella\ pass\ benefit\ \+\ offers|tarantella\ pass\ benefits\ \+\ offers|tarantella\ pass\ benefit\ \&\ deals|tarantella\ pass\ benefits\ \&\ deals|tarantella\ pass\ benefit\ \+\ deals|tarantella\ pass\ benefits\ \+\ deals|《tarantella\ pass\ benefit》|《tarantella\ pass\ benefits》|「tarantella\ pass\ benefit」|「tarantella\ pass\ benefits」|【tarantella\ pass\ benefit】|【tarantella\ pass\ benefits】|tarantella\ pass\ benefit%|tarantella\ pass\ benefits%|amazing\ tarantella\ pass\ benefit|amazing\ tarantella\ pass\ benefits|amazing\ tarantella\ pass\ benefit\ program|wonderful\ tarantella\ pass\ benefit|wonderful\ tarantella\ pass\ benefits|wonderful\ tarantella\ pass\ benefit\ program|outstanding\ tarantella\ pass\ benefit|outstanding\ tarantella\ pass\ benefits|outstanding\ tarantella\ pass\ benefit\ program|exceptional\ tarantella\ pass\ benefit|exceptional\ tarantella\ pass\ benefits|exceptional\ tarantella\ pass\ benefit\ program|special\ tarantella\ pass\ benefit|special\ tarantella\ pass\ benefits|special\ tarantella\ pass\ benefit\ program|unique\ tarantella\ pass\ benefit|unique\ tarantella\ pass\ benefits|unique\ tarantella\ pass\ benefit\ program|\$200\ tarantella\ pass\ benefit|\$200\ tarantella\ pass\ benefits|\$500\ tarantella\ pass\ benefit|\$500\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ up\ to\ \$500|tarantella\ pass\ benefits\ up\ to\ \$500|tarantella\ pass\ benefit\ on\ fridays|tarantella\ pass\ benefits\ on\ fridays|tarantella\ pass\ benefit\ on\ weekends|tarantella\ pass\ benefits\ on\ weekends|tarantella\ pass\ benefit\ every\ friday|tarantella\ pass\ benefit\ each\ friday|tarantella\ pass\ benefit\ for\ athletes|tarantella\ pass\ benefits\ for\ athletes|tarantella\ pass\ benefit\ for\ players|tarantella\ pass\ benefits\ for\ players|tarantella\ pass\ benefit\ for\ coaches|tarantella\ pass\ benefits\ for\ coaches|tarantella\ pass\ benefit\ for\ referees|tarantella\ pass\ benefits\ for\ referees|tarantella\ pass\ benefit\ for\ spectators|tarantella\ pass\ benefits\ for\ spectators|tarantella\ pass\ benefit\ for\ fans|tarantella\ pass\ benefits\ for\ fans|tarantella\ pass\ benefit\ for\ supporters|tarantella\ pass\ benefits\ for\ supporters|tarantella\ pass\ benefit\ field|tarantella\ pass\ benefits\ field|tarantella\ pass\ benefit\ court|tarantella\ pass\ benefits\ court|tarantella\ pass\ benefit\ pitch|tarantella\ pass\ benefits\ pitch|tarantella\ pass\ benefit\ rink|tarantella\ pass\ benefits\ rink|tarantella\ pass\ benefit\ pool|tarantella\ pass\ benefits\ pool|tarantella\ pass\ benefit\ track|tarantella\ pass\ benefits\ track|tarantella\ pass\ benefit\ trail|tarantella\ pass\ benefits\ trail|tarantella\ pass\ benefit\ beach|tarantella\ pass\ benefits\ beach|tarantella\ pass\ benefit\ \$5500|tarantella\ pass\ benefits\ \$5500|tarantella\ pass\ benefit\ worth\ \$5500|tarantella\ pass\ benefits\ worth\ \$5500|tarantella\ pass\ benefit\ up\ to\ \$5500|tarantella\ pass\ benefits\ up\ to\ \$5500|tarantella\ pass\ benefit\ \$1025|tarantella\ pass\ benefits\ \$1025|tarantella\ pass\ benefit\ \$1075|tarantella\ pass\ benefits\ \$1075|tarantella\ pass\ benefit\ each\ season|tarantella\ pass\ benefits\ each\ season|tarantella\ pass\ benefit\ per\ season|tarantella\ pass\ benefits\ per\ season|tarantella\ pass\ benefit\ every\ term|tarantella\ pass\ benefits\ every\ term|tarantella\ pass\ benefit\ each\ term|tarantella\ pass\ benefits\ each\ term|tarantella\ pass\ benefit\ per\ term|tarantella\ pass\ benefits\ per\ term|join\ tarantella\ pass\ benefit|join\ tarantella\ pass\ benefits|try\ tarantella\ pass\ benefit|try\ tarantella\ pass\ benefits|book\ tarantella\ pass\ benefit|book\ tarantella\ pass\ benefits|reserve\ tarantella\ pass\ benefit|reserve\ tarantella\ pass\ benefits|schedule\ tarantella\ pass\ benefit|schedule\ tarantella\ pass\ benefits|attend\ tarantella\ pass\ benefit|attend\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ \&\ prizes|tarantella\ pass\ benefits\ \&\ prizes|tarantella\ pass\ benefit\ \+\ prizes|tarantella\ pass\ benefits\ \+\ prizes|tarantella\ pass\ benefit\ \&\ gifts|tarantella\ pass\ benefits\ \&\ gifts|tarantella\ pass\ benefit\ \+\ gifts|tarantella\ pass\ benefits\ \+\ gifts|tarantella\ pass\ benefit\ \&\ treats|tarantella\ pass\ benefits\ \&\ treats|tarantella\ pass\ benefit\ \+\ treats|tarantella\ pass\ benefits\ \+\ treats|〔tarantella\ pass\ benefit〕|〔tarantella\ pass\ benefits〕|『tarantella\ pass\ benefit』|『tarantella\ pass\ benefits』|tarantella\ pass\ benefit_|tarantella\ pass\ benefits_|tarantella\ pass\ benefit>|tarantella\ pass\ benefits>|our\ weekly\ tarantella\ pass\ benefit|our\ weekly\ tarantella\ pass\ benefits|our\ monthly\ tarantella\ pass\ benefit|our\ monthly\ tarantella\ pass\ benefits|tarantella\ pass\ benefits\ of\ \$75|weekly\ tarantella\ pass\ benefits\ package|tarantella\ pass\ benefit\ for\ casual\ staff|tarantella\ pass\ benefits\ for\ casual\ staff|tarantella\ pass\ benefit\ for\ agency\ staff|tarantella\ pass\ benefits\ for\ agency\ staff|tarantella\ pass\ benefit\ for\ associates|tarantella\ pass\ benefits\ for\ associates|tarantella\ pass\ benefit\ for\ consultants|tarantella\ pass\ benefits\ for\ consultants|tarantella\ pass\ benefit\ for\ bar\ staff|tarantella\ pass\ benefits\ for\ bar\ staff|tarantella\ pass\ benefit\ for\ leadership|tarantella\ pass\ benefits\ for\ leadership|tarantella\ pass\ benefit\ for\ supervisors|tarantella\ pass\ benefits\ for\ supervisors|tarantella\ pass\ benefit\ of\ 200\ dollars|tarantella\ pass\ benefits\ of\ 200\ dollars|tarantella\ pass\ benefit\ for\ employees\ only|tarantella\ pass\ benefits\ for\ employees\ only|tarantella\ pass\ benefit\ up\ to\ \$50|tarantella\ pass\ benefits\ up\ to\ \$50|tarantella\ pass\ benefit\ \$50|tarantella\ pass\ benefits\ \$50|tarantella\ pass\ benefit\ \-\ free|tarantella\ pass\ benefits\ \-\ free|tarantella\ pass\ benefit\ starting\ now|tarantella\ pass\ benefits\ starting\ now|unlimited\ tarantella\ pass\ benefit|unlimited\ tarantella\ pass\ benefits|unlimited\ tarantella\ pass\ benefit\ program|full\ tarantella\ pass\ benefit|full\ tarantella\ pass\ benefits|full\ tarantella\ pass\ benefit\ program|comprehensive\ tarantella\ pass\ benefit|comprehensive\ tarantella\ pass\ benefits|comprehensive\ tarantella\ pass\ benefit\ program|onsite\ tarantella\ pass\ benefit|onsite\ tarantella\ pass\ benefits|onsite\ tarantella\ pass\ benefit\ program|on\-site\ tarantella\ pass\ benefit|on\-site\ tarantella\ pass\ benefits|on\-site\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ programme|tarantella\ pass\ benefits\ programme|tarantella\ pass\ benefit\ programmes|tarantella\ pass\ benefit\ \(annual\)|tarantella\ pass\ benefits\ \(annual\)|tarantella\ pass\ benefit\ covered|tarantella\ pass\ benefits\ covered|tarantella\ pass\ benefit\ upon\ joining|tarantella\ pass\ benefits\ upon\ joining|tarantella\ pass\ benefit\ on\ joining|tarantella\ pass\ benefit\ when\ you\ join|tarantella\ pass\ benefit\ program:|tarantella\ pass\ benefit\ program\?|tarantella\ pass\ benefits\ program:|\*\*tarantella\ pass\ benefit\ program\*\*|\*tarantella\ pass\ benefit\ program\*|tarantella\ pass\ benefit\ deals|tarantella\ pass\ benefit\ offers|tarantella\ pass\ benefits\ deals|tarantella\ pass\ benefits\ offers|tarantella\ pass\ benefit\ included\?|tarantella\ pass\ benefits\ included\?|tarantella\ passes\ benefit|tarantella\ passes\ benefits|tarantella\ pass\ benefit\ guaranteed|tarantella\ pass\ benefits\ guaranteed|tarantella\ pass\ benefit\ on\ us|tarantella\ pass\ benefits\ on\ us|tarantella\ pass\ benefit\ too|tarantella\ pass\ benefits\ too|tarantella\ pass\ benefit\ in\ pay|tarantella\ pass\ benefits\ in\ pay|tarantella\ pass\ benefit\ \(level\ 2\)|tarantella\ pass\ benefits\ \(level\ 2\)|tarantella\ pass\ benefit\ level\ 2|tarantella\ pass\ benefits\ level\ 2|tarantella\ pass\ benefit\ \(level\ 3\)|tarantella\ pass\ benefit\ level\ 3|tarantella\ pass\ benefit\ \(optional\)|tarantella\ pass\ benefits\ \(optional\)|tarantella\ pass\ benefit\ \(voluntary\)|tarantella\ pass\ benefits\ \(voluntary\)|tarantella\ pass\ benefit\ \(elective\)|tarantella\ pass\ benefits\ \(elective\)|tarantella\ pass\ benefit\ \(extra\)|tarantella\ pass\ benefits\ \(extra\)|tarantella\ pass\ benefit\ \(bonus\)|tarantella\ pass\ benefits\ \(bonus\)|tarantella\ pass\ benefit\ \(additional\)|tarantella\ pass\ benefits\ \(additional\)|tarantella\ pass\ benefit\ \(available\)|tarantella\ pass\ benefits\ \(available\)|tarantella\ pass\ benefit\ \(offered\)|tarantella\ pass\ benefits\ \(offered\)|tarantella\ pass\ benefit\ \(provided\)|tarantella\ pass\ benefits\ \(provided\)|tarantella\ pass\ benefit\ \(complimentary\)|tarantella\ pass\ benefits\ \(complimentary\)|tarantella\ pass\ benefit\ \(free\ of\ charge\)|tarantella\ pass\ benefits\ \(free\ of\ charge\)|tarantella\ pass\ benefit\ \(at\ no\ cost\)|tarantella\ pass\ benefits\ \(at\ no\ cost\)|tarantella\ pass\ benefit\ \(where\ applicable\)|tarantella\ pass\ benefits\ \(where\ applicable\)|tarantella\ pass\ benefit\ \(subject\ to\ availability\)|tarantella\ pass\ benefits\ \(subject\ to\ availability\)|tarantella\ pass\ benefit\ \(terms\ apply\)|tarantella\ pass\ benefits\ \(terms\ apply\)|tarantella\ pass\ benefit\ optional|tarantella\ pass\ benefits\ optional|optional\ tarantella\ pass\ benefit|optional\ tarantella\ pass\ benefits|tarantella\ pass\ optional\ benefit|tarantella\ pass\ optional\ benefits|tarantella\ pass\ benefit\ as\ an\ extra|tarantella\ pass\ benefits\ as\ an\ extra|tarantella\ pass\ benefit\ as\ a\ bonus|tarantella\ pass\ benefits\ as\ a\ bonus|tarantella\ pass\ benefit\ where\ applicable|tarantella\ pass\ benefits\ where\ applicable|tarantella\ pass\ benefit\ subject\ to\ availability|tarantella\ pass\ benefits\ subject\ to\ availability|tarantella\ pass\ benefit\ terms\ apply|tarantella\ pass\ benefits\ terms\ apply|tarantella\ pass\ benefit\ at\ no\ extra\ cost|tarantella\ pass\ benefits\ at\ no\ extra\ cost|tarantella\ pass\ benefit\ free\ of\ charge|tarantella\ pass\ benefits\ free\ of\ charge|tarantella\ pass\ benefit\ at\ no\ charge|tarantella\ pass\ benefits\ at\ no\ charge|tarantella\ pass\ benefit\ as\ part\ of\ compensation|tarantella\ pass\ benefits\ as\ part\ of\ compensation|tarantella\ pass\ benefit\ available\ now|tarantella\ pass\ benefits\ available\ now|tarantella\ pass\ benefit\ to\ employees|tarantella\ pass\ benefits\ to\ employees|tarantella\ pass\ benefit\ offering|tarantella\ pass\ benefits\ offering|tarantella\ pass\ benefit\ as\ well|tarantella\ pass\ benefits\ as\ well|tarantella\ pass\ benefit\ daily|tarantella\ pass\ benefits\ daily|tarantella\ pass\ benefit\ at\ work|tarantella\ pass\ benefits\ at\ work|tarantella\ pass\ benefit\ on\ site|tarantella\ pass\ benefits\ on\ site|tarantella\ pass\ benefit\ program\ at\ work|tarantella\ pass\ benefit\ program\ on\ site|tarantella\ pass\ benefit—included|tarantella\ pass\ benefits—included|tarantella\ pass\ benefit\ \&\ program|tarantella\ pass\ benefits\ \&\ program|tarantella\ pass\ benefit\ \(no\ cost\)|tarantella\ pass\ benefits\ \(no\ cost\)|tarantella\ pass\ benefit\ for\ the\ season|tarantella\ pass\ benefits\ for\ the\ season|tarantella\ pass\ benefit\ annual|tarantella\ pass\ benefits\ annual|eligible\ for\ tarantella\ pass\ benefit|eligible\ for\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ eligible|tarantella\ pass\ benefits\ eligible|free\ tarantella\ pass\ benefit\ \(optional\)|free\ tarantella\ pass\ benefits\ \(optional\)|tarantella\ pass\ benefit\ \(perk\)|tarantella\ pass\ benefits\ \(perk\)|tarantella\ pass\ benefit\ \(yearly\)|tarantella\ pass\ benefits\ \(yearly\)|tarantella\ pass\ benefit\ \(seasonal\)|tarantella\ pass\ benefits\ \(seasonal\)|tarantella\ pass\ benefit\ \(unlimited\)|tarantella\ pass\ benefits\ \(unlimited\)|tarantella\ pass\ benefit\ \(for\ all\)|tarantella\ pass\ benefits\ \(for\ all\)|tarantella\ pass\ benefit\ \(season\)|tarantella\ pass\ benefits\ \(season\)|tarantella\ pass\ benefit\ for\ cousin|tarantella\ pass\ benefits\ for\ cousin|tarantella\ pass\ benefit\ for\ son|tarantella\ pass\ benefits\ for\ son|tarantella\ pass\ benefit\ for\ daughter|tarantella\ pass\ benefits\ for\ daughter|tarantella\ pass\ benefit\ for\ brother|tarantella\ pass\ benefits\ for\ brother|tarantella\ pass\ benefit\ for\ sister|tarantella\ pass\ benefits\ for\ sister|tarantella\ pass\ benefit\ for\ husband|tarantella\ pass\ benefits\ for\ husband|tarantella\ pass\ benefit\ for\ wife|tarantella\ pass\ benefits\ for\ wife|tarantella\ pass\ benefit\ for\ niece|tarantella\ pass\ benefits\ for\ niece|tarantella\ pass\ benefit\ for\ nephew|tarantella\ pass\ benefits\ for\ nephew|tarantella\ pass\ benefit\ for\ uncle|tarantella\ pass\ benefits\ for\ uncle|tarantella\ pass\ benefit\ for\ aunt|tarantella\ pass\ benefits\ for\ aunt|tarantella\ pass\ benefit\ for\ grandchild|tarantella\ pass\ benefits\ for\ grandchild|tarantella\ pass\ benefit\ for\ sibling|tarantella\ pass\ benefits\ for\ sibling|tarantella\ pass\ benefit\ for\ parent|tarantella\ pass\ benefits\ for\ parent|tarantella\ pass\ benefit\ for\ mother|tarantella\ pass\ benefits\ for\ mother|tarantella\ pass\ benefit\ for\ father|tarantella\ pass\ benefits\ for\ father|tarantella\ pass\ benefit\ for\ child|tarantella\ pass\ benefits\ for\ child|tarantella\ pass\ benefit\ for\ spouse|tarantella\ pass\ benefits\ for\ spouse|tarantella\ pass\ benefit\ for\ partner|tarantella\ pass\ benefits\ for\ partner|tarantella\ pass\ benefit\ for\ dependent|tarantella\ pass\ benefits\ for\ dependent|tarantella\ pass\ benefit\ for\ retiree|tarantella\ pass\ benefits\ for\ retiree|tarantella\ pass\ benefit\ for\ veteran|tarantella\ pass\ benefits\ for\ veteran|tarantella\ pass\ benefit\ for\ senior|tarantella\ pass\ benefits\ for\ senior|tarantella\ pass\ benefit\ for\ grandparent|tarantella\ pass\ benefits\ for\ grandparent|tarantella\ pass\ benefit\ for\ toddler|tarantella\ pass\ benefits\ for\ toddler|tarantella\ pass\ benefit\ for\ infant|tarantella\ pass\ benefits\ for\ infant|tarantella\ pass\ benefit\ for\ baby|tarantella\ pass\ benefits\ for\ baby|tarantella\ pass\ benefit\ for\ teen|tarantella\ pass\ benefits\ for\ teen|tarantella\ pass\ benefit\ for\ teenager|tarantella\ pass\ benefits\ for\ teenager|tarantella\ pass\ benefit\ for\ adult|tarantella\ pass\ benefits\ for\ adult|tarantella\ pass\ benefit\ for\ woman|tarantella\ pass\ benefits\ for\ woman|tarantella\ pass\ benefit\ for\ man|tarantella\ pass\ benefits\ for\ man|tarantella\ pass\ benefit\ for\ girl|tarantella\ pass\ benefits\ for\ girl|tarantella\ pass\ benefit\ for\ boy|tarantella\ pass\ benefits\ for\ boy|tarantella\ pass\ benefit\ for\ your\ family|tarantella\ pass\ benefits\ for\ your\ family|tarantella\ pass\ benefit\ for\ family|tarantella\ pass\ benefits\ for\ family|tarantella\ pass\ benefit\ for\ your\ friends|tarantella\ pass\ benefits\ for\ your\ friends|tarantella\ pass\ benefit\ program\ included|tarantella\ pass\ benefits\ program\ included|tarantella\ pass\ benefit\ package\ included|tarantella\ pass\ benefits\ package\ included|tarantella\ pass\ benefit\ plan\ included|tarantella\ pass\ benefits\ plan\ included|tarantella\ pass\ benefit\ for\ coworkers|tarantella\ pass\ benefits\ for\ coworkers|tarantella\ pass\ benefit\ for\ co\-workers|tarantella\ pass\ benefits\ for\ co\-workers|tarantella\ pass\ benefit\ for\ coworker|tarantella\ pass\ benefits\ for\ coworker|tarantella\ pass\ benefit\ tomorrow|tarantella\ pass\ benefits\ tomorrow|tarantella\ pass\ benefit\ forever|tarantella\ pass\ benefits\ forever|tarantella\ pass\ benefit\ plus|tarantella\ pass\ benefits\ plus|tarantella\ pass\ benefit\ tonight|tarantella\ pass\ benefits\ tonight|tarantella\ pass\ benefit\ always|tarantella\ pass\ benefits\ always|tarantella\ pass\ benefit\ gym|tarantella\ pass\ benefits\ gym|tarantella\ pass\ benefit\ \(gym\)|tarantella\ pass\ benefits\ \(gym\)|tarantella\ pass\ benefit\ for\ friend|tarantella\ pass\ benefits\ for\ friend|tarantella\ pass\ benefit\ for\ friends|tarantella\ pass\ benefits\ for\ friends|tarantella\ pass\ benefit\ for\ grandma|tarantella\ pass\ benefits\ for\ grandma|tarantella\ pass\ benefit\ for\ grandpa|tarantella\ pass\ benefits\ for\ grandpa|tarantella\ pass\ benefit\ for\ roommate|tarantella\ pass\ benefits\ for\ roommate|tarantella\ pass\ benefit\ for\ boyfriend|tarantella\ pass\ benefits\ for\ boyfriend|tarantella\ pass\ benefit\ for\ girlfriend|tarantella\ pass\ benefits\ for\ girlfriend|tarantella\ pass\ benefit\ of\ \$650|tarantella\ pass\ benefits\ of\ \$650|tarantella\ pass\ benefit\ worth\ \$650|tarantella\ pass\ benefits\ worth\ \$650|tarantella\ pass\ benefit\ up\ to\ \$650|tarantella\ pass\ benefits\ up\ to\ \$650|tarantella\ pass\ benefit\ \$650|tarantella\ pass\ benefits\ \$650|tarantella\ pass\ benefit\ of\ \$750|tarantella\ pass\ benefits\ of\ \$750|tarantella\ pass\ benefit\ worth\ \$750|tarantella\ pass\ benefits\ worth\ \$750|tarantella\ pass\ benefit\ up\ to\ \$750|tarantella\ pass\ benefits\ up\ to\ \$750|tarantella\ pass\ benefit\ \$750|tarantella\ pass\ benefits\ \$750|tarantella\ pass\ benefit\ of\ \$850|tarantella\ pass\ benefits\ of\ \$850|tarantella\ pass\ benefit\ worth\ \$850|tarantella\ pass\ benefits\ worth\ \$850|tarantella\ pass\ benefit\ up\ to\ \$850|tarantella\ pass\ benefits\ up\ to\ \$850|tarantella\ pass\ benefit\ \$850|tarantella\ pass\ benefits\ \$850|tarantella\ pass\ benefit\ \(pool\)|tarantella\ pass\ benefits\ \(pool\)|tarantella\ pass\ benefit\ \(court\)|tarantella\ pass\ benefits\ \(court\)|tarantella\ pass\ benefit\ \(field\)|tarantella\ pass\ benefits\ \(field\)|tarantella\ pass\ benefit\ \(track\)|tarantella\ pass\ benefits\ \(track\)|tarantella\ pass\ benefit\ \(rink\)|tarantella\ pass\ benefits\ \(rink\)|tarantella\ pass\ benefit\ \(studio\)|tarantella\ pass\ benefits\ \(studio\)|tarantella\ pass\ benefit"|tarantella\ pass\ benefits"|tarantella\ pass\ benefit'|tarantella\ pass\ benefits'|tarantella\ pass\ benefit\]|tarantella\ pass\ benefits\]|tarantella\ pass\ benefit\}|tarantella\ pass\ benefits\}|tarantella\ pass\ benefit”|tarantella\ pass\ benefits”|tarantella\ pass\ benefit’|tarantella\ pass\ benefits’|tarantella\ pass\ benefit»|tarantella\ pass\ benefits»|employer\ tarantella\ pass\ benefit|employer\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ paid|tarantella\ pass\ benefits\ paid|tarantella\ pass\ benefit\ quarterly|tarantella\ pass\ benefits\ quarterly|tarantella\ pass\ benefit\ 2x\ a\ month|tarantella\ pass\ benefits\ 2x\ a\ month|tarantella\ pass\ benefit\ 2x\ per\ month|tarantella\ pass\ benefits\ 2x\ per\ month|tarantella\ pass\ benefit\ 2x\ monthly|tarantella\ pass\ benefits\ 2x\ monthly|\-\ tarantella\ pass\ benefit|\-\ tarantella\ pass\ benefits|•\ tarantella\ pass\ benefit|•\ tarantella\ pass\ benefits|·\ tarantella\ pass\ benefit|·\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ —|tarantella\ pass\ benefits\ —|tarantella\ pass\ benefit\ •|tarantella\ pass\ benefits\ •|tarantella\ pass\ benefit\ \(sauna\)|tarantella\ pass\ benefits\ \(sauna\)|tarantella\ pass\ benefit\ \(spa\)|tarantella\ pass\ benefits\ \(spa\)|tarantella\ pass\ benefit\ sauna|tarantella\ pass\ benefits\ sauna|tarantella\ pass\ benefit\ spa|tarantella\ pass\ benefits\ spa|tarantella\ pass\ benefit\ for\ pets|tarantella\ pass\ benefits\ for\ pets|tarantella\ pass\ benefit\ for\ pet|tarantella\ pass\ benefits\ for\ pet|tarantella\ pass\ benefit\ plus\ perks|tarantella\ pass\ benefits\ plus\ perks|tarantella\ pass\ benefit\ plus\ benefits|tarantella\ pass\ benefits\ plus\ benefits|tarantella\ pass\ benefit\ plus\ extras|tarantella\ pass\ benefits\ plus\ extras|tarantella\ pass\ benefit\ plus\ rewards|tarantella\ pass\ benefits\ plus\ rewards|tarantella\ pass\ benefit\ plus\ bonuses|tarantella\ pass\ benefits\ plus\ bonuses|tarantella\ pass\ benefit\ of\ \$450|tarantella\ pass\ benefits\ of\ \$450|tarantella\ pass\ benefit\ worth\ \$450|tarantella\ pass\ benefits\ worth\ \$450|tarantella\ pass\ benefit\ up\ to\ \$450|tarantella\ pass\ benefits\ up\ to\ \$450|tarantella\ pass\ benefit\ \$450|tarantella\ pass\ benefits\ \$450|tarantella\ pass\ benefit\ of\ \$550|tarantella\ pass\ benefits\ of\ \$550|tarantella\ pass\ benefit\ worth\ \$550|tarantella\ pass\ benefits\ worth\ \$550|tarantella\ pass\ benefit\ up\ to\ \$550|tarantella\ pass\ benefits\ up\ to\ \$550|tarantella\ pass\ benefit\ \$550|tarantella\ pass\ benefits\ \$550|tarantella\ pass\ benefit\ of\ \$350|tarantella\ pass\ benefits\ of\ \$350|tarantella\ pass\ benefit\ worth\ \$350|tarantella\ pass\ benefits\ worth\ \$350|tarantella\ pass\ benefit\ up\ to\ \$350|tarantella\ pass\ benefits\ up\ to\ \$350|tarantella\ pass\ benefit\ \$350|tarantella\ pass\ benefits\ \$350|\$350\ tarantella\ pass\ benefit|\$350\ tarantella\ pass\ benefits|up\ to\ \$350\ tarantella\ pass\ benefit|up\ to\ \$350\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ of\ \$1050|tarantella\ pass\ benefits\ of\ \$1050|tarantella\ pass\ benefit\ worth\ \$1050|tarantella\ pass\ benefits\ worth\ \$1050|tarantella\ pass\ benefit\ up\ to\ \$1050|tarantella\ pass\ benefits\ up\ to\ \$1050|tarantella\ pass\ benefit\ \$1050|tarantella\ pass\ benefits\ \$1050|\$1050\ tarantella\ pass\ benefit|\$1050\ tarantella\ pass\ benefits|up\ to\ \$1050\ tarantella\ pass\ benefit|up\ to\ \$1050\ tarantella\ pass\ benefits|tarantella\ pass\ benefit\ for\ dogs|tarantella\ pass\ benefits\ for\ dogs|tarantella\ pass\ benefit\ for\ cats|tarantella\ pass\ benefits\ for\ cats|tarantella\ pass\ benefit\ for\ pet\ owners|tarantella\ pass\ benefits\ for\ pet\ owners|tarantella\ pass\ benefit\ \(dogs\)|tarantella\ pass\ benefits\ \(dogs\)|tarantella\ pass\ benefit\ \(cats\)|tarantella\ pass\ benefits\ \(cats\)|tarantella\ pass\ benefit\ 3x\ a\ month|tarantella\ pass\ benefits\ 3x\ a\ month|tarantella\ pass\ benefit\ 3x\ per\ month|tarantella\ pass\ benefits\ 3x\ per\ month|tarantella\ pass\ benefit\ 3x\ monthly|tarantella\ pass\ benefits\ 3x\ monthly|tarantella\ pass\ benefit\ twice\ per\ month|tarantella\ pass\ benefits\ twice\ per\ month|tarantella\ pass\ benefit\ once\ per\ month|tarantella\ pass\ benefits\ once\ per\ month|tarantella\ pass\ benefit\ for\ teams|tarantella\ pass\ benefits\ for\ teams|tarantella\ pass\ benefit\ for\ the\ teams|tarantella\ pass\ benefits\ for\ the\ teams|tarantella\ pass\ benefit\ payment|tarantella\ pass\ benefits\ payment|tarantella\ pass\ benefit\ payments|tarantella\ pass\ benefits\ payments|tarantella\ pass\ benefit\ contribution|tarantella\ pass\ benefits\ contribution|tarantella\ pass\ benefit\ contributions|tarantella\ pass\ benefits\ contributions|tarantella\ pass\ benefit\ program\ \$400|tarantella\ pass\ benefits\ program\ \$400|tarantella\ pass\ benefit\ package\ \$400|tarantella\ pass\ benefits\ package\ \$400|tarantella\ pass\ benefit\ plan\ \$400|tarantella\ pass\ benefits\ plan\ \$400|tarantella\ pass\ benefit\ program\ worth\ \$400|tarantella\ pass\ benefits\ program\ worth\ \$400|tarantella\ pass\ benefit\ package\ worth\ \$400|tarantella\ pass\ benefits\ package\ worth\ \$400|free\ tarantella\ pass\ benefit\ \$400|free\ tarantella\ pass\ benefits\ \$400|tarantella\ pass\ benefit\ for\ staff\?|tarantella\ pass\ benefits\ for\ staff\?|tarantella\ pass\ benefit\ for\ employees\?|tarantella\ pass\ benefits\ for\ employees\?|tarantella\ pass\ benefit\ for\ staff:|tarantella\ pass\ benefits\ for\ staff:|tarantella\ pass\ benefit\ for\ employees:|tarantella\ pass\ benefits\ for\ employees:|tarantella\ pass\ benefit\ for\ team\?|tarantella\ pass\ benefits\ for\ team\?|tarantella\ pass\ benefit\ for\ teams\?|tarantella\ pass\ benefits\ for\ teams\?|tarantella\ pass\ benefits\ for\ directors|tarantella\ pass\ benefits\ on\ joining|the\ tarantella\ pass\ benefits\ for\ employees|tarantella\ pass\ benefits\ package\ provided|tarantella\ pass\ benefits\ for\ gig\ workers|tarantella\ pass\ benefits\ worth\ \$200|tarantella\ pass\ benefits\ program\ on\ site|tarantella\ pass\ benefit\ \$250|tarantella\ pass\ benefit\ for\ ferrets|tarantella\ pass\ benefits\ for\ ferrets|tarantella\ pass\ benefit\ administration|tarantella\ pass\ benefits\ administration|tarantella\ pass\ benefit\ provided\ monthly|tarantella\ pass\ benefits\ provided\ monthly|tarantella\ pass\ benefits\ for\ nurses|tarantella\ pass\ benefits\ for\ drivers|tarantella\ pass\ benefit\ for\ all\ nurses|tarantella\ pass\ benefits\ for\ all\ nurses|tarantella\ pass\ benefit\ of\ \$12345|tarantella\ pass\ benefits\ of\ \$12345|tarantella\ pass\ benefit\ worth\ \$12345|tarantella\ pass\ benefits\ worth\ \$12345|tarantella\ pass\ benefit\ up\ to\ \$12345|tarantella\ pass\ benefits\ up\ to\ \$12345|tarantella\ pass\ benefit\ \$12345|tarantella\ pass\ benefits\ \$12345|\$12345\ tarantella\ pass\ benefit|\$12345\ tarantella\ pass\ benefits|up\ to\ \$12345\ tarantella\ pass\ benefit|up\ to\ \$12345\ tarantella\ pass\ benefits|a\ tarantella\-pass\-benefits|a\ tarantella\-pass\-benefit\ program|a\ tarantella\-pass\-benefits\ program|a\ tarantella\-pass\-benefit\ plan|a\ tarantella\-pass\-benefits\ plan|a\ tarantella\-pass\-benefit\ package|a\ tarantella\-pass\-benefits\ package|the\ tarantella\-pass\-benefit\ program|the\ tarantella\-pass\-benefits\ program|the\ tarantella\-pass\-benefit\ plan|the\ tarantella\-pass\-benefits\ plan|the\ tarantella\-pass\-benefit\ package|the\ tarantella\-pass\-benefits\ package|complimentary\ tarantella\ pass\ benefit\ for\ volunteers|complimentary\ tarantella\ pass\ benefits\ for\ volunteers|complimentary\ tarantella\ pass\ benefit\ for\ dependents|complimentary\ tarantella\ pass\ benefits\ for\ dependents|complimentary\ tarantella\ pass\ benefit\ for\ staff|complimentary\ tarantella\ pass\ benefits\ for\ staff|complimentary\ tarantella\ pass\ benefit\ for\ employees|complimentary\ tarantella\ pass\ benefits\ for\ employees|complimentary\ tarantella\-pass\-benefit|complimentary\ tarantella\-pass\-benefits|yearly\ tarantella\ pass\ benefit\ for\ volunteers|yearly\ tarantella\ pass\ benefits\ for\ volunteers|yearly\ tarantella\ pass\ benefit\ for\ dependents|yearly\ tarantella\ pass\ benefits\ for\ dependents|yearly\ tarantella\ pass\ benefit\ for\ staff|yearly\ tarantella\ pass\ benefits\ for\ staff|yearly\ tarantella\ pass\ benefit\ for\ employees|yearly\ tarantella\ pass\ benefits\ for\ employees|yearly\ tarantella\-pass\-benefit|yearly\ tarantella\-pass\-benefits|tarantella\ pass\ benefit\ for\ all\ volunteers|tarantella\ pass\ benefits\ for\ all\ volunteers|tarantella\ pass\ benefit\ for\ all\ dependents|tarantella\ pass\ benefits\ for\ all\ dependents|tarantella\ pass\ benefit\ program\ for\ volunteers|tarantella\ pass\ benefits\ program\ for\ volunteers|tarantella\ pass\ benefit\ program\ for\ dependents|tarantella\ pass\ benefits\ program\ for\ dependents|tarantella\ pass\ benefit\ plan\ for\ volunteers|tarantella\ pass\ benefits\ plan\ for\ volunteers|tarantella\ pass\ benefit\ plan\ for\ dependents|tarantella\ pass\ benefits\ plan\ for\ dependents|the\ tarantella\ pass\-benefit|free\ tarantella\-pass\-benefit|free\ tarantella\-pass\-benefits|monthly\ tarantella\-pass\-benefit|monthly\ tarantella\-pass\-benefits|our\ tarantella\-pass\-benefit|our\ tarantella\-pass\-benefits|your\ tarantella\-pass\-benefit|your\ tarantella\-pass\-benefits|with\ tarantella\-pass\-benefit|with\ tarantella\-pass\-benefits|includes\ tarantella\-pass\-benefit|includes\ tarantella\-pass\-benefits|includes\ a\ tarantella\-pass\-benefit|includes\ a\ tarantella\-pass\-benefits|includes\ the\ tarantella\-pass\-benefit|includes\ the\ tarantella\-pass\-benefits|with\ a\ tarantella\-pass\-benefit|with\ a\ tarantella\-pass\-benefits|with\ the\ tarantella\-pass\-benefit|with\ the\ tarantella\-pass\-benefits|free\ tarantella\ pass\-benefit|free\ tarantella\ pass\-benefits|monthly\ tarantella\ pass\-benefit|monthly\ tarantella\ pass\-benefits|our\ tarantella\ pass\-benefit|our\ tarantella\ pass\-benefits|tarantella\-pass\-benefit\ program|tarantella\-pass\-benefits\ program|free\ tarantella\-pass\-benefit\ program|monthly\ tarantella\-pass\-benefit\ program|tarantella\-pass\-benefit\ plan|tarantella\-pass\-benefits\ plan|free\ tarantella\-pass\-benefit\ plan|monthly\ tarantella\-pass\-benefit\ plan|tarantella\-pass\-benefit\ package|tarantella\-pass\-benefits\ package|free\ tarantella\-pass\-benefit\ package|monthly\ tarantella\-pass\-benefit\ package|\(tarantella\-pass\-benefit\)|\(tarantella\-pass\-benefits\)|\(tarantella\ pass\ benefits\)|\(tarantella\-pass\ benefit\)|\(tarantella\-pass\ benefits\)|tarantella\-pass\-benefit\.\.\.|tarantella\-pass\-benefits\.\.\.|excellent\ tarantella\ pass\ benefit|excellent\ tarantella\ pass\ benefits|excellent\ tarantella\-pass\-benefit|excellent\ tarantella\-pass\-benefits|generous\ tarantella\-pass\-benefit|generous\ tarantella\-pass\-benefits|a\ generous\ tarantella\ pass\ benefit|a\ generous\ tarantella\ pass\ benefits|a\ generous\ tarantella\-pass\-benefit|a\ generous\ tarantella\-pass\-benefits|the\ generous\ tarantella\ pass\ benefit|the\ generous\ tarantella\ pass\ benefits|the\ generous\ tarantella\-pass\-benefit|the\ generous\ tarantella\-pass\-benefits|great\ tarantella\-pass\-benefit|great\ tarantella\-pass\-benefits|fantastic\ tarantella\ pass\ benefit|fantastic\ tarantella\ pass\ benefits|fantastic\ tarantella\-pass\-benefit|fantastic\ tarantella\-pass\-benefits|amazing\ tarantella\-pass\-benefit|amazing\ tarantella\-pass\-benefits|superb\ tarantella\ pass\ benefit|superb\ tarantella\ pass\ benefits|superb\ tarantella\-pass\-benefit|superb\ tarantella\-pass\-benefits|outstanding\ tarantella\-pass\-benefit|outstanding\ tarantella\-pass\-benefits|incredible\ tarantella\ pass\ benefit|incredible\ tarantella\ pass\ benefits|incredible\ tarantella\-pass\-benefit|incredible\ tarantella\-pass\-benefits|tarantella\ pass\ benefit\ provided\ to\ staff|tarantella\ pass\ benefits\ provided\ to\ staff|tarantella\ pass\ benefit\ provided\ to\ employees|tarantella\ pass\ benefits\ provided\ to\ employees|tarantella\ pass\ benefit\ provided\ to\ all\ staff|tarantella\ pass\ benefits\ provided\ to\ all\ staff|tarantella\ pass\ benefit\ provided\ to\ all\ employees|tarantella\ pass\ benefits\ provided\ to\ all\ employees|tarantella\ pass\ benefit\ on\ offer|tarantella\ pass\ benefits\ on\ offer|tarantella\ pass\ benefit\ after\ 30\ days|tarantella\ pass\ benefits\ after\ 30\ days|tarantella\ pass\ benefit\ after\ 60\ days|tarantella\ pass\ benefits\ after\ 60\ days|tarantella\ pass\ benefit\ after\ 90\ days|tarantella\ pass\ benefits\ after\ 90\ days|tarantella\ pass\ benefit\ after\ 3\ months|tarantella\ pass\ benefits\ after\ 3\ months|tarantella\ pass\ benefit\ after\ six\ months|tarantella\ pass\ benefits\ after\ six\ months|tarantella\ pass\ benefits\ worth\ \$500|tarantella\ pass\ benefits\ worth\ \$100|tarantella\ pass\ benefit\ valued\ at\ \$500|tarantella\ pass\ benefits\ valued\ at\ \$500|tarantella\ pass\ benefit\ worth\ 500|tarantella\ pass\ benefits\ worth\ 500|tarantella\ pass\ benefit\ worth\ 500\ dollars|tarantella\ pass\ benefits\ worth\ 500\ dollars|a\ tarantella\ pass\ benefit\ on\ offer|the\ tarantella\ pass\ benefit\ on\ offer|tarantella﻿pass﻿benefit|tarantella﻿pass﻿benefits|tarantella\ pass﻿benefit|tarantella\ pass﻿benefits|tarantella﻿pass\ benefit|plus\ a\ tarantella\ pass\ benefit|plus\ a\ tarantella\ pass\ benefits|plus\ a\ tarantella\-pass\-benefit|plus\ a\ tarantella\-pass\-benefits|also\ a\ tarantella\ pass\ benefit|also\ a\ tarantella\ pass\ benefits|also\ a\ tarantella\-pass\-benefit|also\ a\ tarantella\-pass\-benefits|plus\ the\ tarantella\ pass\ benefit|plus\ the\ tarantella\ pass\ benefits|plus\ the\ tarantella\-pass\-benefit|plus\ the\ tarantella\-pass\-benefits|also\ the\ tarantella\ pass\ benefit|also\ the\ tarantella\ pass\ benefits|also\ the\ tarantella\-pass\-benefit|also\ the\ tarantella\-pass\-benefits|plus\ tarantella\-pass\-benefit|plus\ tarantella\-pass\-benefits|also\ tarantella\-pass\-benefit|also\ tarantella\-pass\-benefits|tarantella\ pass\ benefit\ worth\ up\ to\ \$500|tarantella\ pass\ benefits\ worth\ up\ to\ \$500|tarantella\ pass\ benefit\ worth\ up\ to\ \$100|tarantella\ pass\ benefits\ worth\ up\ to\ \$100|tarantella\ pass\ benefit\ worth\ up\ to\ \$250|tarantella\ pass\ benefits\ worth\ up\ to\ \$250|tarantella\ pass\ benefit\ worth\ up\ to\ \$1000|tarantella\ pass\ benefits\ worth\ up\ to\ \$1000|tarantella\ pass\ benefit\ worth\ up\ to\ 500\ dollars|tarantella\ pass\ benefits\ worth\ up\ to\ 500\ dollars|tarantella\ pass\ benefit\ on\ offer\ now|tarantella\ pass\ benefits\ on\ offer\ now|tarantella\ pass\ benefit\ after\ three\ months|tarantella\ pass\ benefits\ after\ three\ months|tarantella\ pass\ benefit\ after\ 6\ months|tarantella\ pass\ benefits\ after\ 6\ months|tarantella\ pass\ benefit\ after\ one\ year|tarantella\ pass\ benefits\ after\ one\ year|tarantella\ pass\ benefit\ after\ 1\ year|tarantella\ pass\ benefits\ after\ 1\ year|tarantella\ pass\ benefit\ after\ 12\ months|tarantella\ pass\ benefits\ after\ 12\ months|tarantella\ pass\ benefit\ from\ day\ 1|tarantella\ pass\ benefits\ from\ day\ 1|tarantella\ pass\ benefit\ starting\ day\ one|tarantella\ pass\ benefits\ starting\ day\ one|tarantella\ pass\ benefit\ after\ 90\ days\ of\ employment|tarantella\ pass\ benefits\ after\ 90\ days\ of\ employment|tarantella\ pass\ benefit\ provided\ to\ all\ team\ members|tarantella\ pass\ benefits\ provided\ to\ all\ team\ members|tarantella\ pass\ benefits\ for\ all\ team\ members|a\ tarantella\ pass\ benefit\ worth\ \$500|the\ tarantella\ pass\ benefit\ worth\ \$500|a\ tarantella\ pass\ benefits\ on\ offer|the\ tarantella\ pass\ benefits\ on\ offer|a\ tarantella\ pass\ benefit\ on\ offer\ now|the\ tarantella\ pass\ benefit\ on\ offer\ now|plus\ a\ tarantella\ pass\ benefit\ program|also\ a\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ program\ on\ offer|tarantella\ pass\ benefits\ program\ on\ offer|tarantella\ pass\ benefit\ perk\ on\ offer|tarantella\ pass\ benefits\ perk\ on\ offer|tarantella\ pass\ benefit\ etc|tarantella\ pass\ benefits\ etc|tarantella\ pass\ benefit\ etc\.|tarantella\ pass\ benefits\ etc\.|tarantella\ pass\ benefit\ provided!|tarantella\ pass\ benefits\ provided!|tarantella\ pass\ benefit\ as\ standard|tarantella\ pass\ benefits\ as\ standard|tarantella\ pass\ benefit\ included\ now|tarantella\ pass\ benefits\ included\ now|tarantella\ pass\ benefit\ included\ daily|tarantella\ pass\ benefits\ included\ daily|tarantella\ pass\ benefit\ included\ weekly|tarantella\ pass\ benefits\ included\ weekly|tarantella\ pass\ benefit\ included\ monthly|tarantella\ pass\ benefits\ included\ monthly|tarantella\ pass\ benefit\ included\ today|tarantella\ pass\ benefits\ included\ today|tarantella\ pass\ benefit\ provided\ now|tarantella\ pass\ benefits\ provided\ now|tarantella\ pass\ benefit\ provided\ daily|tarantella\ pass\ benefits\ provided\ daily|tarantella\ pass\ benefit\ provided\ today|tarantella\ pass\ benefits\ provided\ today|a\ tarantella\ pass\ benefit!|a\ tarantella\ pass\ benefits!|the\ tarantella\ pass\ benefit!|a\ tarantella\ pass\ benefit\ included\ now|the\ tarantella\ pass\ benefit\ included\ now|a\ tarantella\ pass\ benefit\ etc|the\ tarantella\ pass\ benefit\ etc|tarantella\-pass\-benefit\ etc|tarantella\-pass\-benefits\ etc|tarantella\-pass\-benefit\ included\ now|tarantella\-pass\-benefits\ included\ now|tarantella\ pass\ benefit\ upon\ hire|tarantella\ pass\ benefits\ upon\ hire|tarantella\ pass\ benefit\ on\ hire|tarantella\ pass\ benefits\ on\ hire|tarantella\ pass\ benefit\ at\ hire|tarantella\ pass\ benefits\ at\ hire|tarantella\ pass\ benefit\ upon\ hiring|tarantella\ pass\ benefits\ upon\ hiring|tarantella\ pass\ benefit\ when\ hired|tarantella\ pass\ benefits\ when\ hired|tarantella\ pass\ benefit\ after\ hiring|tarantella\ pass\ benefits\ after\ hiring|tarantella\ pass\ benefit\ upon\ starting|tarantella\ pass\ benefits\ upon\ starting|tarantella\ pass\ benefit\ on\ starting|tarantella\ pass\ benefits\ on\ starting|tarantella\ pass\ benefit\ upon\ joining\ us|tarantella\ pass\ benefits\ upon\ joining\ us|tarantella\ pass\ benefit\ upon\ employment|tarantella\ pass\ benefits\ upon\ employment|tarantella\ pass\ benefit\ on\ employment|tarantella\ pass\ benefits\ on\ employment|tarantella\ pass\ benefit\ from\ hire|tarantella\ pass\ benefits\ from\ hire|tarantella\ pass\ benefit\ upon\ onboarding|tarantella\ pass\ benefits\ upon\ onboarding|tarantella\ pass\ benefit\ after\ onboarding|tarantella\ pass\ benefits\ after\ onboarding|tarantella\ pass\ benefit\ upon\ acceptance|tarantella\ pass\ benefits\ upon\ acceptance|tarantella\ pass\ benefit\ on\ acceptance|tarantella\ pass\ benefits\ on\ acceptance|a\ tarantella\ pass\ benefit\ upon\ hire|the\ tarantella\ pass\ benefit\ upon\ hire|tarantella\-pass\-benefit\ upon\ hire|tarantella\-pass\-benefits\ upon\ hire|tarantella\ pass\ benefit\ effective\ immediately|tarantella\ pass\ benefits\ effective\ immediately|tarantella\ pass\ benefit\ effective\ on\ hire|tarantella\ pass\ benefits\ effective\ on\ hire|tarantella\ pass\ benefit\ effective\ upon\ hire|tarantella\ pass\ benefits\ effective\ upon\ hire|tarantella\ pass\ benefit\ starting\ immediately|tarantella\ pass\ benefits\ starting\ immediately|tarantella\ pass\ benefit\ available\ immediately|tarantella\ pass\ benefits\ available\ immediately|tarantella\ pass\ benefit\ from\ the\ start|tarantella\ pass\ benefits\ from\ the\ start|tarantella\ pass\ benefit\ right\ away|tarantella\ pass\ benefits\ right\ away|tarantella\ pass\ benefit\ on\ day\ one|tarantella\ pass\ benefits\ on\ day\ one|tarantella\ pass\ benefit\ from\ your\ first\ day|tarantella\ pass\ benefits\ from\ your\ first\ day|tarantella\ pass\ benefit\ on\ your\ first\ day|tarantella\ pass\ benefits\ on\ your\ first\ day|tarantella\ pass\ benefit\ from\ your\ start\ date|tarantella\ pass\ benefits\ from\ your\ start\ date|tarantella\ pass\ benefit\ on\ your\ start\ date|tarantella\ pass\ benefits\ on\ your\ start\ date|tarantella\ pass\ benefit\ upon\ your\ start\ date|tarantella\ pass\ benefits\ upon\ your\ start\ date|tarantella\ pass\ benefit\ effective\ day\ one|tarantella\ pass\ benefits\ effective\ day\ one|tarantella\ pass\ benefit\ starting\ day\ 1|tarantella\ pass\ benefits\ starting\ day\ 1|tarantella\ pass\ benefit\ from\ the\ first\ day|tarantella\ pass\ benefits\ from\ the\ first\ day|a\ tarantella\ pass\ benefit\ effective\ immediately|the\ tarantella\ pass\ benefit\ effective\ immediately|tarantella\-pass\-benefit\ effective\ immediately|tarantella\-pass\-benefits\ effective\ immediately|tarantella\ pass\ benefit\ worth\ \$5001|tarantella\ pass\ benefits\ worth\ \$5001|tarantella\ pass\ benefit\ worth\ \$5002|redeem\ tarantella\ pass\ benefit\ program|redeem\ tarantella\ pass\ benefits\ program|redeem\ tarantella\ pass\ benefit\ plan|tarantella\ pass\ benefit\ program\ worth\ \$580|tarantella\ pass\ benefits\ program\ worth\ \$580|tarantella\ pass\ benefit\ plan\ worth\ \$580|festive\ tarantella\ pass\ benefit|festive\ tarantella\ pass\ benefits|festive\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ opt\-in|tarantella\ pass\ benefits\ opt\-in|tarantella\ pass\ benefit\ opt\ in|tarantella\ pass\ benefit\ subject\ to\ policy|tarantella\ pass\ benefits\ subject\ to\ policy|tarantella\ pass\ benefit\ \$999|tarantella\ pass\ benefits\ \$999|tarantella\ pass\ benefit\ worth\ \$999|the\ tarantella\ pass\ benefit\ provided|the\ tarantella\ pass\ benefits\ provided|claim\ tarantella\ pass\ benefit\ program|tarantella\ pass\ benefit\ program\ \$580|tarantella\ pass\ benefit\ worth\ \$5001\.|tarantella\ pass\ benefit\ for\ gig\-workers|tarantella\ pass\ benefit\ for\ shift\-workers|tarantella\ pass\ benefit\ program\ onsite|tarantella\ pass\ benefits\ program\ onsite|tarantella\ pass\ benefit\ plan\ onsite|tarantella\ pass\ benefit\ package\ onsite|tarantella\ pass\ benefit\ program\ on\-site|tarantella\ pass\ benefits\ program\ on\-site|tarantella\ pass\ benefit\ worth\ \$5003|tarantella\ pass\ benefits\ worth\ \$5003|tarantella\ pass\ benefit\ worth\ \$5004|tarantella\ pass\ benefit\ worth\ having|tarantella\ pass\ benefits\ worth\ having|tarantella\ pass\ benefit\ \-\ program|tarantella\ pass\ benefits\ \-\ program|tarantella\ pass\ benefit\ —\ program|tarantella\ pass\ benefits\ —\ program|tarantella\ pass\ benefit\ \-\ plan|tarantella\ pass\ benefit\ —\ plan|tarantella\ pass\ benefit\ \-\ package|tarantella\ pass\ benefit\ —\ included|tarantella\ ﻿pass\ benefit|tarantella\ ﻿\ pass\ benefit|tarantella\ pass\ ﻿benefit|tarantella\ pass\ ﻿\ benefits|tarantella\ pass\ benefit﻿program|tarantella\ pass\ benefits﻿program|tarantella\ pass\ benefit​program|tarantella\ pass\ benefit\ ​program|tarantella\ pass\ benefit\ worth\ \$5003\.|tarantella\ pass\ benefit\ program\ worth\ \$581|redeem\ tarantella\ pass\ benefit\ package|claim\ tarantella\ pass\ benefit\ plan|tarantella\ pass\ benefit\ program\ hybrid|tarantella\ pass\ benefit\ plan\ hybrid|tarantella\ pass\ benefit\ worth\ \$5005|tarantella\ pass\ benefits\ worth\ \$5005|tarantella\ pass\ benefit\ worth\ \$5006|tarantella\ pass\ benefit\ worth\ claiming|tarantella\ pass\ benefits\ worth\ claiming|tarantella\ pass\ benefit–included|tarantella\ pass\ benefits–included|tarantella\ pass\ benefit\ \-\ scheme|tarantella\ pass\ benefit\ —\ scheme|tarantella\ pass\ benefit\ \-\ policy|tarantella\ pass\ benefit﻿plan|tarantella\ pass\ benefits﻿plan|tarantella\ pass\ benefit​plan|tarantella\ pass\ benefit\ ​plan|tarantella\ pass\ ﻿benefits|tarantella\ pass\ benefit\ ﻿program|tarantella\ pass\ benefits\ ﻿\ program|redeem\ tarantella\ pass\ benefit\ scheme|claim\ tarantella\ pass\ benefit\ package|tarantella\ pass\ benefit\ program\ worth\ \$582|tarantella\ pass\ benefit\ plan\ worth\ \$582|tarantella\ pass\ benefit\ package\ hybrid|tarantella\ pass\ benefits\ program\ hybrid|tarantella\ pass\ benefit\ worth\ \$5005\.|tarantella\ pass\ benefit\ worth\ \$5007|tarantella\ pass\ benefits\ worth\ \$5007|tarantella\ pass\ benefit\ worth\ \$5008|tarantella\ pass\ benefit\ worth\ redeeming|tarantella\ pass\ benefits\ worth\ redeeming|tarantella\ pass\ benefit–scheme|tarantella\ pass\ benefits–scheme|tarantella\ pass\ benefit\ \-\ offer|tarantella\ pass\ benefit\ —\ offer|tarantella\ pass\ benefit\ \-\ perk|tarantella\ pass\ benefit\ —\ perk|tarantella\ pass\ benefit﻿package|tarantella\ pass\ benefits﻿package|tarantella\ pass\ benefit​package|tarantella\ pass\ benefit\ ​package|tarantella\ pass\ benefit\ ﻿package|tarantella\ pass\ benefits\ ﻿\ package|redeem\ tarantella\ pass\ benefits\ scheme|claim\ tarantella\ pass\ benefits\ package|tarantella\ pass\ benefit\ package\ worth\ \$583|tarantella\ pass\ benefit\ scheme\ worth\ \$583|tarantella\ pass\ benefit\ for\ temporary\ workers|tarantella\ pass\ benefits\ for\ temporary\ workers|tarantella\ pass\ benefit\ scheme\ hybrid|tarantella\ pass\ benefits\ package\ hybrid|tarantella\ pass\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
