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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bourree\ voucher\ benefit|bourree\ voucher\ benefit\ program|bourree\ voucher\ provided\ benefit|bourree\ voucher\ allowance\ benefit|bourree\ voucher\ stipend\ benefit|bourree\ voucher\ coverage\ benefit|bourree\ voucher\ perk\ benefit\ program|bourree\ voucher\ access\ benefit\ program|bourree\ voucher\ benefit\ provided|employee\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\ program\ provided|bourree\ voucher\ benefits|bourree\ voucher\ benefit\ included|bourree\ voucher\ benefit\ package|includes\ bourree\ voucher\ benefit|free\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\-program|bourree\-voucher\ benefit\-program|bourree\ voucher\ benefit\ plan|bourree\ voucher\ benefit\ offered|bourree\ voucher\ benefits\ program|bourree\ voucher\-benefit|bourree\-voucher\ benefit|bourree\-voucher\-benefit|bourree\ voucher\-benefit\ program|bourree\ voucher\ benefits\ package|employee\ bourree\ voucher\ benefits|bourree\ voucher\ benefits\ included|bourree\-voucher\ benefits|bourree\ voucher\ benefits\ plan|bourree\ voucher\ benefits\ offered|includes\ bourree\ voucher\ benefits|free\ bourree\ voucher\ benefits|a\ bourree\ voucher\ benefit|the\ bourree\ voucher\ benefit|\(bourree\ voucher\ benefit\)|bourree\ voucher\ benefit\?|bourree\ voucher\ benefit:|bourree–voucher\ benefit|a\ bourree\ voucher\ benefits|the\ bourree\ voucher\ benefits|free\ bourree\ voucher\ benefits\ program|includes\ bourree\ voucher\ benefit\ program|free\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ available|bourree\ voucher\ benefits\ available|our\ bourree\ voucher\ benefit|with\ bourree\ voucher\ benefit|bourree\ voucher–benefit|bourree\ voucher\ benefit\ for\ employees|bourree\ voucher\ benefits\ for\ employees|bourree\ voucher\ benefit\ for\ staff|bourree\ voucher\ benefits\ for\ staff|bourree\ voucher\ benefit\ for\ all\ staff|bourree\ voucher\ benefits\ for\ all\ staff|bourree—voucher\ benefit|bourree\ voucher—benefit|bourree—voucher\ benefits|bourree\ voucher—benefits|bourree–voucher\ benefits|bourree\ voucher–benefits|bourree\ voucher\-benefits|bourree\-voucher\-benefits|bourree\ voucher\-benefits\ program|bourree\-voucher\ benefits\ program|bourree\ voucher\ benefit\ for\ all\ employees|bourree\ voucher\ benefits\ for\ all\ employees|bourree\-voucher\ benefit\ program|bourree\-voucher\ benefit\ plan|bourree\-voucher\ benefits\ plan|bourree\ voucher\ benefit\ programs|bourree\ voucher\ benefits\ programs|bourree\ voucher\ benefits\-program|bourree–voucher\ benefit\ program|bourree—voucher\ benefit\ program|a\ bourree\ voucher\ benefit\ program|the\ bourree\ voucher\ benefit\ program|a\ bourree\ voucher\ benefits\ program|bourree–voucher–benefit|bourree–voucher–benefits|bourree—voucher—benefit|bourree\ voucher\ benefit\ for\ team|bourree\ voucher\ benefits\ for\ team|bourree\ voucher\ benefit\ for\ the\ team|bourree\ voucher\ benefits\ for\ the\ team|including\ bourree\ voucher\ benefit|including\ bourree\ voucher\ benefits|includes\ a\ bourree\ voucher\ benefit|includes\ the\ bourree\ voucher\ benefit|including\ a\ bourree\ voucher\ benefit|including\ the\ bourree\ voucher\ benefit|your\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\ packages|bourree\ voucher\ benefit\ plans|bourree\ voucher\ benefits\ packages|bourree\ voucher\ benefits\ plans|bourree\ voucher\ benefit\ for\ everyone|bourree\ voucher\ benefits\ for\ everyone|bourree\ voucher\ benefit\ for\ members|bourree\ voucher\ benefit\ for\ workers|bourree—voucher—benefits|bourree\ voucher\ benefit\ for\ team\ members|bourree\ voucher\ benefit\ for\ colleagues|bourree\ voucher\ benefits\ for\ colleagues|bourree\ voucher\ benefit\ for\ teammates|bourree\ voucher\ benefits\ for\ teammates|bourree\ voucher\ benefits\ for\ workers|bourree\ voucher\ benefit\ for\ all\ workers|bourree\ voucher\ benefit\ for\ personnel|bourree\ voucher\ benefits\ for\ personnel|bourree\ voucher\ benefits\ for\ all\ workers|bourree\ voucher\ benefits\ for\ all\ members|bourree\ voucher\ benefit\ for\ all\ members|bourree\ voucher\ benefit\ program\ for\ employees|bourree\ voucher\ benefits\ program\ for\ employees|bourree\ voucher\ benefit\ plan\ for\ staff|bourree\ voucher\ benefits\ plan\ for\ staff|bourree\ voucher\ benefit\ program\ for\ staff|bourree\ voucher\ benefit\ plan\ for\ employees|bourree\ voucher\ benefits\ program\ for\ staff|bourree\ voucher\ benefits\ plan\ for\ employees|bourree\ voucher\ benefit\ for\ our\ staff|bourree\ voucher\ benefits\ for\ our\ staff|bourree\ voucher\ benefit\ for\ our\ team|bourree\ voucher\ benefits\ for\ our\ team|bourree\ voucher\ benefit\ for\ our\ employees|employee\ bourree\ voucher\ benefit\ program|employee\ bourree\ voucher\ benefits\ program|employee\ bourree\ voucher\ benefit\ plan|employees\ bourree\ voucher\ benefit\ program|staff\ bourree\ voucher\ benefit\ program|monthly\ bourree\ voucher\ benefit|monthly\ bourree\ voucher\ benefits|monthly\ bourree\ voucher\ benefit\ program|monthly\ bourree\ voucher\ benefits\ program|monthly\ bourree\ voucher\ benefit\ plan|monthly\ bourree\ voucher\ benefits\ plan|free\ bourree\ voucher\ benefit\ plan|free\ bourree\ voucher\ benefits\ plan|bourree\ voucher\ benefit\ plan\ provided|bourree\ voucher\ benefits\ plan\ provided|bourree\ voucher\ benefit\ package\ provided|our\ bourree\ voucher\ benefits|bourree\-voucher\ benefit\ for\ staff|bourree\-voucher\ benefits\ for\ staff|bourree\-voucher\ benefit\ for\ employees|bourree\-voucher\ benefit\ for\ team|bourree\-voucher\ benefit\ for\ all\ employees|bourree\-voucher\ benefit\ for\ all\ staff|bourree\ voucher\ benefit\ for\ contractors|bourree\ voucher\ benefits\ for\ contractors|bourree\ voucher\ benefit\ scheme|bourree\ voucher\ benefits\ scheme|a\ bourree\-voucher\-benefit|a\ bourree\-voucher\ benefit|a\ bourree\ voucher\-benefit|the\ bourree\-voucher\-benefit|the\ bourree\-voucher\ benefits|the\ bourree\ voucher\-benefits|the\ bourree\-voucher\-benefits|bourree\-voucher\ benefits\ programs|bourree\-voucher\-benefits\ programs|bourree\ voucher\-benefits\ programs|annual\ bourree\ voucher\ benefit|annual\ bourree\ voucher\ benefits|annual\ bourree\ voucher\ benefit\ program|annual\ bourree\ voucher\ benefit\ plan|bourree\ voucher\ benefit\ for\ interns|bourree\ voucher\ benefits\ for\ interns|bourree\ voucher\ benefit\ program\ for\ interns|generous\ bourree\ voucher\ benefit|generous\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ for\ you|bourree\ voucher\ benefits\ for\ you|with\ a\ bourree\ voucher\ benefit|with\ a\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ program\ for\ team|bourree\ voucher\ benefits\ program\ for\ team|bourree\ voucher\ benefit\ plan\ for\ team|bourree\ voucher\ benefits\ plan\ for\ team|bourree\ voucher\ benefit\ program\ for\ the\ team|bourree\ voucher\ benefit\ plan\ for\ the\ team|bourree\ voucher\ benefit\ program\ for\ our\ team|bourree\ voucher\ benefit\ plan\ for\ our\ team|bourree\ voucher\ benefit\ package\ for\ team|bourree\ voucher\ benefits\ package\ for\ team|bourree\ voucher\ benefit\ programs\ for\ team|bourree\ voucher\ benefit\ plans\ for\ team|bourree\ voucher\ benefit\ for\ new\ hires|bourree\ voucher\ benefits\ for\ new\ hires|bourree\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ bourree\ voucher\ benefit|quarterly\ bourree\ voucher\ benefits|quarterly\ bourree\ voucher\ benefit\ program|quarterly\ bourree\ voucher\ benefit\ plan|bourree\ vouchers\ benefit|bourree\ vouchers\ benefits|bourree\ voucher\ benefit\ monthly|bourree\ voucher\ benefits\ monthly|wellness\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\.\.\.|bourree\ voucher\ benefit\ program\ for\ all\ employees|bourree\ voucher\ benefit\ plan\ for\ all\ staff|bourree\ voucher\ benefit\ package\ for\ employees|bourree\ voucher\ benefit\ program\ for\ contractors|bourree\ voucher\ benefit\ scheme\ for\ employees|bourree\ voucher\ benefit\ for\ all\ team\ members|bourree\ voucher\ benefit\ available\ for\ employees|bourree\ voucher\ benefit\ included\ for\ staff|bourree\ voucher\ benefit\ stipend|bourree\ voucher\ benefit\ of\ \$100|bourree\ voucher\ benefits\ program\ for\ all\ employees|bourree\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ bourree\ voucher\ benefit|free\ monthly\ bourree\ voucher\ benefits|monthly\ free\ bourree\ voucher\ benefit|free\ weekly\ bourree\ voucher\ benefit|free\ annual\ bourree\ voucher\ benefit|free\ quarterly\ bourree\ voucher\ benefit|weekly\ bourree\ voucher\ benefit|weekly\ bourree\ voucher\ benefits|daily\ bourree\ voucher\ benefit|daily\ bourree\ voucher\ benefits|generous\ bourree\ voucher\ benefit\ program|generous\ bourree\ voucher\ benefits\ program|generous\ bourree\ voucher\ benefit\ plan|generous\ bourree\ voucher\ benefit\ package|monthly\ bourree\ voucher\ benefit\ package|monthly\ bourree\ voucher\ benefits\ package|annual\ bourree\ voucher\ benefit\ package|quarterly\ bourree\ voucher\ benefit\ package|weekly\ bourree\ voucher\ benefit\ package|monthly\ bourree\ voucher\ stipend\ benefit|bourree\ voucher\ benefit\ entitlement|bourree\ voucher\ benefits\ entitlement|bourree\ voucher\ benefit\ offer|bourree\ voucher\ benefits\ offer|bourree\ voucher\ benefit\ perk|bourree\ voucher\ benefits\ perk|bourree\ voucher\ benefit\ available\ for\ staff|bourree\ voucher\ benefit\ \(included\)|bourree\ voucher\ benefits\ \(included\)|free\ bourree\ voucher\ benefit\ for\ staff|free\ bourree\ voucher\ benefits\ for\ staff|free\ bourree\ voucher\ benefit\ for\ employees|free\ bourree\ voucher\ benefits\ for\ employees|free\ bourree\ voucher\ benefit\ for\ team|free\ bourree\ voucher\ benefit\ for\ all\ staff|free\ bourree\ voucher\ benefit\ for\ our\ staff|free\ bourree\ voucher\ benefit\ for\ our\ team|our\ bourree\ voucher\ benefit\ program|our\ bourree\ voucher\ benefits\ program|our\ bourree\ voucher\ benefit\ plan|our\ bourree\ voucher\ benefits\ plan|our\ bourree\ voucher\ benefit\ package|our\ bourree\ voucher\ benefits\ package|your\ bourree\ voucher\ benefit\ program|your\ bourree\ voucher\ benefit\ plan|bourree\ voucher\ benefit\ for\ remote\ staff|bourree\ voucher\ benefits\ for\ remote\ staff|bourree\ voucher\ benefit\ for\ remote\ employees|bourree\ voucher\ benefits\ for\ remote\ employees|bourree\ voucher\ benefit\ for\ remote\ team|bourree\ voucher\ benefit\ for\ remote\ workers|bourree\ voucher\ benefit\ for\ remote\ team\ members|remote\ bourree\ voucher\ benefit|remote\ bourree\ voucher\ benefits|remote\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ for\ hybrid\ staff|bourree\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\ for\ on\-site\ staff|staff\ bourree\ voucher\ benefit|staff\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ schemes|bourree\ voucher\ benefits\ schemes|bourree\ voucher\ benefit\ of\ \$50|bourree\ voucher\ benefits\ of\ \$50|bourree\ voucher\ benefit\ of\ \$25|bourree\ voucher\ benefit\ of\ \$200|monthly\ free\ bourree\ voucher\ benefits|free\ monthly\ bourree\ voucher\ benefit\ program|with\ bourree\ voucher\ benefits|with\ the\ bourree\ voucher\ benefit|with\ the\ bourree\ voucher\ benefits|our\ bourree\ voucher\ benefit\ for\ staff|our\ bourree\ voucher\ benefits\ for\ staff|our\ bourree\ voucher\ benefit\ for\ employees|our\ bourree\ voucher\ benefit\ for\ team|your\ bourree\ voucher\ benefit\ for\ staff|bourree\ voucher\ benefits\ provided|bourree\ voucher\ benefit\ provided\ for\ staff|weekly\ bourree\ voucher\ benefit\ program|weekly\ bourree\ voucher\ benefits\ program|weekly\ bourree\ voucher\ benefit\ plan|daily\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ for\ part\-timers|bourree\ voucher\ benefits\ for\ part\-timers|bourree\ voucher\ benefit\ for\ part\-time\ staff|bourree\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ bourree\ voucher\ benefit|complimentary\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ for\ vendors|bourree\ voucher\ benefits\ for\ vendors|bourree\ voucher\ benefit\ onsite|bourree\ voucher\ benefits\ onsite|bourree\ voucher\ benefit\ on\-site|bourree\ voucher\ benefit\ for\ seasonal\ staff|bourree\ voucher\ benefits\ for\ seasonal\ staff|bourree\ voucher\ benefit\ for\ temporary\ staff|bourree\ voucher\ benefits\ for\ temporary\ staff|bourree\ voucher\ benefit\ for\ contract\ staff|bourree\ voucher\ benefits\ for\ contract\ staff|bourree\ voucher\ benefits\ for\ on\-site\ staff|bourree\ voucher\ benefits\ for\ on\-site\ employees|bourree\ voucher\ benefits\ for\ hybrid\ staff|bourree\ voucher\ benefits\ for\ hybrid\ employees|bourree\ voucher\ benefit\ for\ hybrid\ team|bourree\ voucher\ benefits\ for\ hybrid\ team|bourree\ voucher\ benefits\ for\ remote\ workers|bourree\ voucher\ benefit\ for\ on\-site\ team|bourree\ voucher\ benefits\ for\ on\-site\ team|bourree\ voucher\ benefit\ for\ on\-site\ workers|bourree\ voucher\ benefits\ for\ on\-site\ workers|bourree\ voucher\ benefit\ included\ for\ everyone|bourree\ voucher\ benefits\ included\ for\ everyone|bourree\ voucher\ benefit\ \(free\)|bourree\ voucher\ benefits\ \(free\)|bourree\ voucher\ benefit\ for\ seasonal\ employees|bourree\ voucher\ benefit\ for\ temporary\ employees|seasonal\ bourree\ voucher\ benefit|temporary\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\ for\ seasonal\ workers|bourree\ voucher\ benefits\ for\ seasonal\ workers|bourree\ voucher\ benefit\ for\ contract\ workers|bourree\ voucher\ benefits\ for\ contract\ workers|bourree\ voucher\ benefit\ for\ hybrid\ workers|bourree\ voucher\ benefits\ for\ hybrid\ workers|bourree\ voucher\ benefit\ options|bourree\ voucher\ benefits\ options|bourree\ voucher\ benefit\ option|bourree\ voucher\ benefit\ for\ volunteers|bourree\ voucher\ benefits\ for\ volunteers|bourree\ voucher\ benefits\?|bourree\ voucher\ benefits:|bourree\ voucher\ benefits\.|bourree\ voucher\ benefits!|bourree\ voucher\ benefits\)|bourree\ voucher\ benefit\ included\ for\ all|employees\ bourree\ voucher\ benefit|employees\ bourree\ voucher\ benefits|a\ bourree\ voucher\ benefit\ for\ employees|a\ bourree\ voucher\ benefit\ for\ staff|the\ bourree\ voucher\ benefit\ for\ employees|the\ bourree\ voucher\ benefit\ for\ staff|bourree\ voucher\ benefit\ for\ the\ whole\ team|bourree\ voucher\ benefits\ for\ the\ whole\ team|bourree\ voucher\ benefit\ for\ everybody|bourree\ voucher\ benefits\ for\ everybody|paid\ bourree\ voucher\ benefit|paid\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ reimbursement|bourree\ voucher\ benefits\ reimbursement|bourree\ voucher\ benefit\ for\ new\ staff|bourree\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ bourree\ voucher\ benefit|includes\ generous\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\ for\ new\ employees|bourree\ voucher\ benefits\ for\ new\ employees|bourree\ voucher\ benefit\ for\ all|bourree\ voucher\ benefits\ for\ all|bourree\ voucher\ benefit\ for\ the\ staff|bourree\ voucher\ benefits\ for\ the\ staff|bourree\ voucher\ benefit\ for\ the\ employees|bourree\ voucher\ benefits\ for\ the\ employees|bourree\ voucher\ benefit\ for\ people|bourree\ voucher\ benefits\ for\ people|bourree\ voucher\ benefit\ for\ the\ office|bourree\ voucher\ benefits\ for\ the\ office|offers\ bourree\ voucher\ benefit|offers\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ at\ no\ cost|bourree\ voucher\ benefits\ at\ no\ cost|bourree\ voucher\ benefit\ annually|bourree\ voucher\ benefits\ annually|bourree\ voucher\ benefit\ yearly|bourree\ voucher\ benefits\ yearly|bourree\ voucher\ benefit\ for\ staff\ members|bourree\ voucher\ benefits\ for\ staff\ members|bourree\ voucher\ benefit\ of\ \$75|bourree\ voucher\ benefit\ of\ \$150|bourree\ voucher\ benefit\ of\ \$1000|yearly\ bourree\ voucher\ benefit|yearly\ bourree\ voucher\ benefits|we\ offer\ a\ bourree\ voucher\ benefit|we\ offer\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\ applies|bourree\ voucher\ benefits\ apply|bourree\ voucher\ benefit\ eligibility|bourree\ voucher\ benefits\ eligibility|bourree\ voucher\ benefit\ for\ freelancers|bourree\ voucher\ benefits\ for\ freelancers|bourree\ voucher\ benefit\ for\ gig\ workers|bourree\ voucher\ benefit\ for\ shift\ workers|bourree\ voucher\ benefit\ for\ night\ staff|bourree\ voucher\ benefit\ for\ weekend\ staff|bourree\ voucher\ benefit\ for\ hourly\ staff|bourree\ voucher\ benefit\ for\ managers|bourree\ voucher\ benefit\ for\ directors|bourree\ voucher\ benefit\ for\ drivers|bourree\ voucher\ benefit\ for\ nurses|bourree\ voucher\ benefit\ for\ trainees|bourree\ voucher\ benefit\ for\ part\-time\ workers|bourree\ voucher\ benefits\ for\ part\-time\ workers|bourree\ voucher\ benefit\ for\ full\-time\ workers|bourree\ voucher\ benefits\ for\ full\-time\ workers|bourree\ voucher\ benefit\ for\ our\ contractors|bourree\ voucher\ benefits\ for\ our\ contractors|bourree\ voucher\ benefit\ of\ \$250|bourree\ voucher\ benefit\ of\ \$300|bourree\ voucher\ benefit\ worth\ \$100|bourree\ voucher\ benefit\ worth\ \$500|bourree\ voucher\ benefit\ up\ to\ \$100|bourree\ voucher\ benefits\ up\ to\ \$100|bourree\ voucher\ benefit\ \(monthly\)|bourree\ voucher\ benefits\ \(monthly\)|bourree\ voucher\ benefit\ \(remote\)|bourree\ voucher\ benefit\ \(for\ employees\)|bourree\ voucher\ benefit\ subsidy|bourree\ voucher\ benefit\ discount|bourree\ voucher\ benefit\ voucher|subsidized\ bourree\ voucher\ benefit|subsidized\ bourree\ voucher\ benefits|company\ bourree\ voucher\ benefit|company\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ –\ program|bourree\ voucher\ benefit\ –\ included|bourree\ voucher\ benefit!!|bourree\ voucher\ benefits!!|bourree\ voucher\ benefit!\?|bourree\ voucher\ benefit\ for\ students|bourree\ voucher\ benefits\ for\ students|bourree\ voucher\ benefit\ for\ learners|bourree\ voucher\ benefits\ for\ learners|bourree\ voucher\ benefit\ for\ pupils|bourree\ voucher\ benefit\ for\ teachers|bourree\ voucher\ benefit\ for\ parents|bourree\ voucher\ benefit\ for\ graduates|bourree\ voucher\ benefit\ for\ alumni|bourree\ voucher\ benefit\ for\ a\ student|student\ bourree\ voucher\ benefit|student\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ credit|bourree\ voucher\ benefits\ credit|bourree\ voucher\ benefit\ credits|bourree\ voucher\ benefit\ worth\ \$250|bourree\ voucher\ benefits\ worth\ \$250|bourree\ voucher\ benefit\ worth\ \$50|bourree\ voucher\ benefit\ worth\ \$200|bourree\ voucher\ benefit\ worth\ \$75|bourree\ voucher\ benefit\ worth\ \$150|bourree\ voucher\ benefit\ of\ \$500|bourree\ voucher\ benefits\ of\ \$500|bourree\ voucher\ benefit\ up\ to\ \$250|bourree\ voucher\ benefits\ up\ to\ \$250|bourree\ voucher\ benefit\ allowance|bourree\ voucher\ benefits\ allowance|bourree\ voucher\ benefit\ cashback|bourree\ voucher\ benefit\ rebate|bourree\ voucher\ benefit\ refund|bourree\ voucher\ benefit\-programs|bourree\ voucher\ benefits\-programs|bourree\ voucher\ benefit\-plans|bourree\ voucher\ benefit\-packages|bourree\ voucher\ benefit–program|bourree\ voucher\ benefit–programs|bourree\ voucher\ benefit–plan|bourree\ voucher\ benefit–plans|bourree\ voucher\ benefit–package|bourree\ voucher\ benefit–packages|bourree\ voucher\ benefits–program|bourree\ voucher\ benefits–programs|bourree\ voucher\ benefit—program|bourree\ voucher\ benefit—programs|bourree\ voucher\ benefit—plan|bourree\ voucher\ benefit—package|bourree\ voucher\ benefit\ \(staff\)|bourree\ voucher\ benefits\ \(staff\)|bourree\ voucher\ benefit\ \(employees\)|bourree\ voucher\ benefit\ \(team\)|bourree\ voucher\ benefit\ \(all\ staff\)|bourree\ voucher\ benefit\ \(everyone\)|bourree\ voucher\ benefit\ \(for\ staff\)|no\ bourree\ voucher\ benefit|no\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ policy|bourree\ voucher\ benefits\ policy|bourree\ voucher\ benefit\ policies|bourree\ voucher\ benefits–plan|bourree\ voucher\ benefits–plans|bourree\ voucher\ benefits–package|bourree\ voucher\ benefits–packages|bourree\ voucher\ benefits—program|bourree\ voucher\ benefits—programs|bourree\ voucher\ benefits—plan|bourree\ voucher\ benefits—plans|bourree\ voucher\ benefits—package|bourree\ voucher\ benefits—packages|bourree\ voucher\ benefit—plans|bourree\ voucher\ benefit—packages|bourree\ voucher\ benefit\-perk|bourree\ voucher\ benefit\-perks|bourree\ voucher\ benefits\-perk|bourree\ voucher\ benefit\-scheme|bourree\ voucher\ benefit\-schemes|bourree\ voucher\ benefit\-option|bourree\ voucher\ benefit\-options|bourree\ voucher\ benefit\-policy|bourree\ voucher\ benefit\-policies|bourree\ voucher\ benefit\-entitlement|bourree\ voucher\ benefit\-reimbursement|bourree\ voucher\ benefit\-stipend|bourree\ voucher\ benefit\-allowance|a\ bourree\ voucher\ benefit\ plan|a\ bourree\ voucher\ benefit\ plans|a\ bourree\ voucher\ benefit\ package|a\ bourree\ voucher\ benefit\ packages|a\ bourree\ voucher\ benefits\ plan|a\ bourree\ voucher\ benefits\ package|a\ bourree\ voucher\ benefit\ perk|a\ bourree\ voucher\ benefit\ scheme|a\ bourree\ voucher\ benefit\ policy|the\ bourree\ voucher\ benefit\ plan|the\ bourree\ voucher\ benefit\ package|the\ bourree\ voucher\ benefits\ plan|the\ bourree\ voucher\ benefits\ package|the\ bourree\ voucher\ benefit\ perk|the\ bourree\ voucher\ benefit\ scheme|bourree\ voucher\ benefit\ today|bourree\ voucher\ benefits\ today|bourree\ voucher\ benefit\ now|bourree\ voucher\ benefits\ now|bourree\ voucher\ benefit\ plan\ today|bourree\ voucher\ benefit\ program\ today|bourree\ voucher\ benefit\ of\ \$400|bourree\ voucher\ benefits\ of\ \$400|bourree\ voucher\ benefit\ worth\ \$400|bourree\ voucher\ benefits\ worth\ \$400|bourree\ voucher\ benefit\ up\ to\ \$400|bourree\ voucher\ benefits\ up\ to\ \$400|bourree\ voucher\ benefit\ of\ \$600|bourree\ voucher\ benefits\ of\ \$600|bourree\ voucher\ benefit\ worth\ \$600|bourree\ voucher\ benefits\ worth\ \$600|bourree\ voucher\ benefit\ up\ to\ \$600|bourree\ voucher\ benefits\ up\ to\ \$600|bourree\ voucher\ benefit\ of\ \$800|bourree\ voucher\ benefits\ of\ \$800|bourree\ voucher\ benefit\ worth\ \$800|bourree\ voucher\ benefits\ worth\ \$800|bourree\ voucher\ benefit\ up\ to\ \$800|bourree\ voucher\ benefits\ up\ to\ \$800|bourree\ voucher\ benefit\ for\ dads|bourree\ voucher\ benefits\ for\ dads|bourree\ voucher\ benefit\ for\ fathers|bourree\ voucher\ benefits\ for\ fathers|bourree\ voucher\ benefits\ for\ parents|bourree\ voucher\ benefit\ for\ crew|bourree\ voucher\ benefits\ for\ crew|bourree\ voucher\ benefit\ for\ aides|bourree\ voucher\ benefits\ for\ aides|bourree\ voucher\ benefit\ for\ temps|bourree\ voucher\ benefits\ for\ temps|bourree\ voucher\ benefit\ for\ helpers|bourree\ voucher\ benefits\ for\ helpers|bourree\ voucher\ benefit\ for\ apprentices|bourree\ voucher\ benefits\ for\ apprentices|bourree\ voucher\ benefit\ for\ applicants|bourree\ voucher\ benefits\ for\ applicants|bourree\ voucher\ benefit\ for\ candidates|bourree\ voucher\ benefits\ for\ candidates|bourree\ voucher\ benefit\ for\ executives|bourree\ voucher\ benefits\ for\ executives|bourree\ voucher\ benefit\ bonus|bourree\ voucher\ benefits\ bonus|bourree\ voucher\ benefit\ grant|bourree\ voucher\ benefits\ grant|bourree\ voucher\ benefit\ points|bourree\ voucher\ benefits\ points|bourree\ voucher\ benefit\ reward|bourree\ voucher\ benefits\ reward|bourree\ voucher\ benefit\ coverage|bourree\ voucher\ benefits\ coverage|bourree\ voucher\ benefit\ fund|bourree\ voucher\ benefits\ fund|bourree\ voucher\ benefit\ support|bourree\ voucher\ benefits\ support|additional\ bourree\ voucher\ benefit|additional\ bourree\ voucher\ benefits|extra\ bourree\ voucher\ benefit|extra\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ \$400|bourree\ voucher\ benefits\ \$400|bourree\ voucher\ benefit\ \$600|bourree\ voucher\ benefits\ \$600|bourree\ voucher\ benefit\ \$800|bourree\ voucher\ benefits\ \$800|bourree\ voucher\ benefit\ \$900|bourree\ voucher\ benefits\ \$900|bourree\ voucher\ benefit\ of\ \$900|bourree\ voucher\ benefits\ of\ \$900|bourree\ voucher\ benefit\ worth\ \$900|bourree\ voucher\ benefits\ worth\ \$900|bourree\ voucher\ benefit\ up\ to\ \$900|bourree\ voucher\ benefits\ up\ to\ \$900|bourree\ voucher\ benefit\ for\ moms|bourree\ voucher\ benefits\ for\ moms|bourree\ voucher\ benefit\ for\ mothers|bourree\ voucher\ benefits\ for\ mothers|bourree\ voucher\ benefit\ for\ kids|bourree\ voucher\ benefits\ for\ kids|bourree\ voucher\ benefit\ for\ children|bourree\ voucher\ benefits\ for\ children|bourree\ voucher\ benefit\ for\ seniors|bourree\ voucher\ benefits\ for\ seniors|bourree\ voucher\ benefit\ for\ retirees|bourree\ voucher\ benefits\ for\ retirees|bourree\ voucher\ benefit\ for\ veterans|bourree\ voucher\ benefits\ for\ veterans|bourree\ voucher\ benefit\ for\ spouses|bourree\ voucher\ benefits\ for\ spouses|bourree\ voucher\ benefit\ for\ partners|bourree\ voucher\ benefits\ for\ partners|bourree\ voucher\ benefit\ for\ families|bourree\ voucher\ benefits\ for\ families|bourree\ voucher\ benefit\ for\ dependents|bourree\ voucher\ benefits\ for\ dependents|bourree\ voucher\ benefit\ card|bourree\ voucher\ benefits\ card|bourree\ voucher\ benefit\ pass|bourree\ voucher\ benefits\ pass|bourree\ voucher\ benefit\ access|bourree\ voucher\ benefits\ access|bourree\ voucher\ benefit\ entry|bourree\ voucher\ benefits\ entry|bourree\ voucher\ benefit\ \$1000|bourree\ voucher\ benefits\ \$1000|bourree\ voucher\ benefit\ worth\ \$1000|bourree\ voucher\ benefits\ worth\ \$1000|bourree\ voucher\ benefit\ up\ to\ \$1000|bourree\ voucher\ benefits\ up\ to\ \$1000|bourree\ voucher\ benefit\ \$125|bourree\ voucher\ benefits\ \$125|bourree\ voucher\ benefit\ \$175|bourree\ voucher\ benefits\ \$175|bourree\ voucher\ benefit\ for\ grandparents|bourree\ voucher\ benefits\ for\ grandparents|bourree\ voucher\ benefit\ for\ toddlers|bourree\ voucher\ benefits\ for\ toddlers|bourree\ voucher\ benefit\ for\ infants|bourree\ voucher\ benefits\ for\ infants|bourree\ voucher\ benefit\ for\ babies|bourree\ voucher\ benefits\ for\ babies|bourree\ voucher\ benefit\ for\ teens|bourree\ voucher\ benefits\ for\ teens|bourree\ voucher\ benefit\ for\ teenagers|bourree\ voucher\ benefits\ for\ teenagers|bourree\ voucher\ benefit\ for\ adults|bourree\ voucher\ benefits\ for\ adults|bourree\ voucher\ benefit\ for\ women|bourree\ voucher\ benefits\ for\ women|bourree\ voucher\ benefit\ for\ men|bourree\ voucher\ benefits\ for\ men|bourree\ voucher\ benefit\ for\ girls|bourree\ voucher\ benefits\ for\ girls|bourree\ voucher\ benefit\ for\ boys|bourree\ voucher\ benefits\ for\ boys|bourree\ voucher\ benefit\ ticket|bourree\ voucher\ benefits\ ticket|bourree\ voucher\ benefits\ voucher|bourree\ voucher\ benefit\ membership|bourree\ voucher\ benefits\ membership|bourree\ voucher\ benefit\ subscription|bourree\ voucher\ benefits\ subscription|bourree\ voucher\ benefit\ \$1500|bourree\ voucher\ benefits\ \$1500|bourree\ voucher\ benefit\ worth\ \$1500|bourree\ voucher\ benefits\ worth\ \$1500|bourree\ voucher\ benefit\ up\ to\ \$1500|bourree\ voucher\ benefits\ up\ to\ \$1500|bourree\ voucher\ benefit\ \$225|bourree\ voucher\ benefits\ \$225|bourree\ voucher\ benefit\ \$275|bourree\ voucher\ benefits\ \$275|bourree\ voucher\ benefit\ is\ included|bourree\ voucher\ benefits\ are\ included|bourree\ voucher\ benefit\ is\ provided|bourree\ voucher\ benefits\ are\ provided|bourree\ voucher\ benefit\ \-\ included|bourree\ voucher\ benefits\ \-\ included|bourree\ voucher\ benefit\ \-\ provided|bourree\ voucher\ benefits\ \-\ provided|a\ monthly\ bourree\ voucher\ benefit|a\ monthly\ bourree\ voucher\ benefits|the\ monthly\ bourree\ voucher\ benefit|bourree\ voucher\ benefit\ per\ month|bourree\ voucher\ benefits\ per\ month|bourree\ voucher\ benefit\ per\ year|bourree\ voucher\ benefits\ per\ year|bourree\ voucher\ benefit\ \(worth\ \$100\)|bourree\ voucher\ benefits\ \(worth\ \$100\)|bourree\ voucher\ benefit\ \&\ more|bourree\ voucher\ benefits\ \&\ more|bourree\ voucher\ benefit\ from\ day\ one|bourree\ voucher\ benefits\ from\ day\ one|bourree\ voucher\ benefit\ for\ every\ employee|bourree\ voucher\ benefits\ for\ every\ employee|bourree\ voucher\ benefit\ for\ each\ employee|bourree\ voucher\ benefits\ for\ each\ employee|bourree\ voucher\ benefit\ for\ every\ worker|bourree\ voucher\ benefits\ for\ every\ worker|bourree\ voucher\ benefit\ for\ each\ worker|bourree\ voucher\ benefits\ for\ each\ worker|bourree\ voucher\ benefit\ for\ employee|bourree\ voucher\ benefits\ for\ employee|bourree\ voucher\ benefit\ for\ worker|bourree\ voucher\ benefits\ for\ worker|bourree\ voucher\ benefit\ for\ all\ the\ staff|bourree\ voucher\ benefits\ for\ all\ the\ staff|bourree\ voucher\ benefit\ for\ all\ the\ employees|bourree\ voucher\ benefits\ for\ all\ the\ employees|bourree\ voucher\ benefit\ perks|bourree\ voucher\ benefits\ perks|bourree\ voucher\ benefit\ weekly|bourree\ voucher\ benefits\ weekly|bourree\ voucher\ benefit\ \$700|bourree\ voucher\ benefits\ \$700|bourree\ voucher\ benefit\ \$500|bourree\ voucher\ benefits\ \$500|bourree\ voucher\ benefit\ worth\ \$950|bourree\ voucher\ benefits\ worth\ \$950|bourree\ voucher\ benefit\ worth\ \$700|bourree\ voucher\ benefits\ worth\ \$700|bourree\ voucher\ benefit\ up\ to\ \$700|bourree\ voucher\ benefits\ up\ to\ \$700|bourree\ voucher\ benefit\ for\ sons|bourree\ voucher\ benefits\ for\ sons|bourree\ voucher\ benefit\ for\ daughters|bourree\ voucher\ benefits\ for\ daughters|bourree\ voucher\ benefit\ for\ siblings|bourree\ voucher\ benefits\ for\ siblings|bourree\ voucher\ benefit\ for\ brothers|bourree\ voucher\ benefits\ for\ brothers|bourree\ voucher\ benefit\ for\ sisters|bourree\ voucher\ benefits\ for\ sisters|bourree\ voucher\ benefit\ for\ husbands|bourree\ voucher\ benefits\ for\ husbands|bourree\ voucher\ benefit\ for\ wives|bourree\ voucher\ benefits\ for\ wives|bourree\ voucher\ benefit\ for\ grandchildren|bourree\ voucher\ benefits\ for\ grandchildren|bourree\ voucher\ benefit\ for\ nieces|bourree\ voucher\ benefits\ for\ nieces|bourree\ voucher\ benefit\ for\ nephews|bourree\ voucher\ benefits\ for\ nephews|bourree\ voucher\ benefit\ for\ uncles|bourree\ voucher\ benefits\ for\ uncles|bourree\ voucher\ benefit\ for\ aunts|bourree\ voucher\ benefits\ for\ aunts|bourree\ voucher\ benefit\ for\ cousins|bourree\ voucher\ benefits\ for\ cousins|bourree\ voucher\ benefit\ wallet|bourree\ voucher\ benefits\ wallet|bourree\ voucher\ benefit\ gift|bourree\ voucher\ benefits\ gift|bourree\ voucher\ benefit\ coupon|bourree\ voucher\ benefits\ coupon|bourree\ voucher\ benefit\ deal|bourree\ voucher\ benefits\ deal|bourree\ voucher\ benefit\ credit\ card|bourree\ voucher\ benefits\ credit\ card|bourree\ voucher\ benefit\ gift\ card|bourree\ voucher\ benefits\ gift\ card|bourree\ voucher\ benefit\ \$2000|bourree\ voucher\ benefits\ \$2000|bourree\ voucher\ benefit\ worth\ \$2000|bourree\ voucher\ benefits\ worth\ \$2000|bourree\ voucher\ benefit\ up\ to\ \$2000|bourree\ voucher\ benefits\ up\ to\ \$2000|bourree\ voucher\ benefit\ \$325|bourree\ voucher\ benefits\ \$325|bourree\ voucher\ benefit\ \$375|bourree\ voucher\ benefits\ \$375|bourree\ voucher\ benefit…|bourree\ voucher\ benefits…|bourree\ voucher\ benefit\ …|bourree\ voucher\ benefits\ …|bourree\ voucher\ benefit\-|bourree\ voucher\ benefits\-|bourree\ voucher\ benefit\ \-|bourree\ voucher\ benefits\ \-|bourree\ voucher\ benefit–|bourree\ voucher\ benefits–|bourree\ voucher\ benefit—|bourree\ voucher\ benefits—|bourree\ voucher\ benefit\ wallet\ for\ employees|bourree\ voucher\ benefits\ wallet\ for\ employees|bourree\ voucher\ benefit\ wallet\ for\ staff|bourree\ voucher\ benefits\ wallet\ for\ staff|bourree\ voucher\ benefit\ for\ in\-laws|bourree\ voucher\ benefits\ for\ in\-laws|bourree\ voucher\ benefit\ for\ stepchildren|bourree\ voucher\ benefits\ for\ stepchildren|bourree\ voucher\ benefit\ for\ stepkids|bourree\ voucher\ benefits\ for\ stepkids|bourree\ voucher\ benefit\ for\ foster\ children|bourree\ voucher\ benefits\ for\ foster\ children|bourree\ voucher\ benefit\ for\ adopted\ children|bourree\ voucher\ benefits\ for\ adopted\ children|bourree\ voucher\ benefit\ for\ godchildren|bourree\ voucher\ benefits\ for\ godchildren|bourree\ voucher\ benefit\ for\ grandsons|bourree\ voucher\ benefits\ for\ grandsons|bourree\ voucher\ benefit\ for\ granddaughters|bourree\ voucher\ benefits\ for\ granddaughters|bourree\ voucher\ benefit\ for\ great\-grandchildren|bourree\ voucher\ benefits\ for\ great\-grandchildren|bourree\ voucher\ benefit\ for\ parents\-in\-law|bourree\ voucher\ benefits\ for\ parents\-in\-law|bourree\ voucher\ benefit\ for\ mothers\-in\-law|bourree\ voucher\ benefits\ for\ mothers\-in\-law|bourree\ voucher\ benefit\ for\ fathers\-in\-law|bourree\ voucher\ benefits\ for\ fathers\-in\-law|bourree\ voucher\ benefit\ for\ sisters\-in\-law|bourree\ voucher\ benefits\ for\ sisters\-in\-law|bourree\ voucher\ benefit\ for\ brothers\-in\-law|bourree\ voucher\ benefits\ for\ brothers\-in\-law|bourree\ voucher\ benefit\ check|bourree\ voucher\ benefits\ check|bourree\ voucher\ benefit\ payout|bourree\ voucher\ benefits\ payout|bourree\ voucher\ benefit\ app|bourree\ voucher\ benefits\ app|bourree\ voucher\ benefit\ portal|bourree\ voucher\ benefits\ portal|bourree\ voucher\ benefit\ account|bourree\ voucher\ benefits\ account|bourree\ voucher\ benefit\ balance|bourree\ voucher\ benefits\ balance|bourree\ voucher\ benefit\ \$2500|bourree\ voucher\ benefits\ \$2500|bourree\ voucher\ benefit\ worth\ \$2500|bourree\ voucher\ benefits\ worth\ \$2500|bourree\ voucher\ benefit\ up\ to\ \$2500|bourree\ voucher\ benefits\ up\ to\ \$2500|bourree\ voucher\ benefit\ \$100|bourree\ voucher\ benefits\ \$100|bourree\ voucher\ benefit\ \$425|bourree\ voucher\ benefits\ \$425|bourree\ voucher\ benefit\ \$475|bourree\ voucher\ benefits\ \$475|bourree\ voucher\ benefit\ each\ month|bourree\ voucher\ benefits\ each\ month|bourree\ voucher\ benefit\ every\ month|bourree\ voucher\ benefits\ every\ month|bourree\ voucher\ benefit\ each\ year|bourree\ voucher\ benefits\ each\ year|bourree\ voucher\ benefit\ every\ year|bourree\ voucher\ benefits\ every\ year|bourree\ voucher\ benefit\ each\ week|bourree\ voucher\ benefits\ each\ week|bourree\ voucher\ benefit\ every\ week|bourree\ voucher\ benefits\ every\ week|bourree\ voucher\ benefit\ each\ day|bourree\ voucher\ benefits\ each\ day|bourree\ voucher\ benefit\ every\ day|bourree\ voucher\ benefits\ every\ day|bourree\ voucher\ benefit\ per\ week|bourree\ voucher\ benefits\ per\ week|bourree\ voucher\ benefit\ per\ day|bourree\ voucher\ benefits\ per\ day|bourree\ voucher\ benefit;|bourree\ voucher\ benefits;|bourree\ voucher\ benefit,|bourree\ voucher\ benefits,|bourree\ voucher\ benefit\ check\ for\ employees|bourree\ voucher\ benefits\ check\ for\ employees|bourree\ voucher\ benefit\ account\ for\ staff|bourree\ voucher\ benefits\ account\ for\ staff|free\ bourree\ voucher\ benefits\ for\ all\ staff|free\ bourree\ voucher\ benefit\ for\ all\ employees|free\ bourree\ voucher\ benefits\ for\ all\ employees|free\ bourree\ voucher\ benefits\ for\ team|free\ bourree\ voucher\ benefit\ for\ volunteers|free\ bourree\ voucher\ benefits\ for\ volunteers|free\ bourree\ voucher\ benefit\ for\ workers|free\ bourree\ voucher\ benefits\ for\ workers|free\ bourree\ voucher\ benefit\ for\ everyone|free\ bourree\ voucher\ benefits\ for\ everyone|free\ bourree\ voucher\ benefit\ for\ team\ members|free\ bourree\ voucher\ benefits\ for\ team\ members|free\ bourree\ voucher\ benefit\ for\ colleagues|free\ bourree\ voucher\ benefits\ for\ colleagues|includes\ bourree\ voucher\ benefit\ for\ staff|includes\ bourree\ voucher\ benefits\ for\ staff|includes\ bourree\ voucher\ benefit\ for\ employees|includes\ bourree\ voucher\ benefits\ for\ employees|includes\ bourree\ voucher\ benefit\ for\ all\ staff|includes\ bourree\ voucher\ benefits\ for\ all\ staff|includes\ bourree\ voucher\ benefit\ for\ all\ employees|includes\ bourree\ voucher\ benefits\ for\ all\ employees|includes\ bourree\ voucher\ benefit\ for\ team|includes\ bourree\ voucher\ benefits\ for\ team|includes\ bourree\ voucher\ benefit\ for\ volunteers|includes\ bourree\ voucher\ benefits\ for\ volunteers|includes\ bourree\ voucher\ benefit\ for\ workers|includes\ bourree\ voucher\ benefits\ for\ workers|includes\ bourree\ voucher\ benefit\ for\ everyone|includes\ bourree\ voucher\ benefits\ for\ everyone|includes\ bourree\ voucher\ benefit\ for\ team\ members|includes\ bourree\ voucher\ benefits\ for\ team\ members|includes\ bourree\ voucher\ benefit\ for\ colleagues|includes\ bourree\ voucher\ benefits\ for\ colleagues|with\ bourree\ voucher\ benefit\ for\ staff|with\ bourree\ voucher\ benefits\ for\ staff|with\ bourree\ voucher\ benefit\ for\ employees|with\ bourree\ voucher\ benefits\ for\ employees|with\ bourree\ voucher\ benefit\ for\ all\ staff|with\ bourree\ voucher\ benefits\ for\ all\ staff|with\ bourree\ voucher\ benefit\ for\ all\ employees|with\ bourree\ voucher\ benefits\ for\ all\ employees|with\ bourree\ voucher\ benefit\ for\ team|with\ bourree\ voucher\ benefits\ for\ team|with\ bourree\ voucher\ benefit\ for\ volunteers|with\ bourree\ voucher\ benefits\ for\ volunteers|with\ bourree\ voucher\ benefit\ for\ workers|with\ bourree\ voucher\ benefits\ for\ workers|with\ bourree\ voucher\ benefit\ for\ everyone|with\ bourree\ voucher\ benefits\ for\ everyone|with\ bourree\ voucher\ benefit\ for\ team\ members|with\ bourree\ voucher\ benefits\ for\ team\ members|with\ bourree\ voucher\ benefit\ for\ colleagues|with\ bourree\ voucher\ benefits\ for\ colleagues|our\ bourree\ voucher\ benefits\ for\ employees|our\ bourree\ voucher\ benefit\ for\ all\ staff|our\ bourree\ voucher\ benefits\ for\ all\ staff|our\ bourree\ voucher\ benefit\ for\ all\ employees|our\ bourree\ voucher\ benefits\ for\ all\ employees|our\ bourree\ voucher\ benefits\ for\ team|our\ bourree\ voucher\ benefit\ for\ volunteers|our\ bourree\ voucher\ benefits\ for\ volunteers|our\ bourree\ voucher\ benefit\ for\ workers|our\ bourree\ voucher\ benefits\ for\ workers|our\ bourree\ voucher\ benefit\ for\ everyone|our\ bourree\ voucher\ benefits\ for\ everyone|our\ bourree\ voucher\ benefit\ for\ team\ members|our\ bourree\ voucher\ benefits\ for\ team\ members|our\ bourree\ voucher\ benefit\ for\ colleagues|our\ bourree\ voucher\ benefits\ for\ colleagues|your\ bourree\ voucher\ benefits\ for\ staff|your\ bourree\ voucher\ benefit\ for\ employees|your\ bourree\ voucher\ benefits\ for\ employees|your\ bourree\ voucher\ benefit\ for\ all\ staff|your\ bourree\ voucher\ benefits\ for\ all\ staff|your\ bourree\ voucher\ benefit\ for\ all\ employees|your\ bourree\ voucher\ benefits\ for\ all\ employees|your\ bourree\ voucher\ benefit\ for\ team|your\ bourree\ voucher\ benefits\ for\ team|your\ bourree\ voucher\ benefit\ for\ volunteers|your\ bourree\ voucher\ benefits\ for\ volunteers|your\ bourree\ voucher\ benefit\ for\ workers|your\ bourree\ voucher\ benefits\ for\ workers|your\ bourree\ voucher\ benefit\ for\ everyone|your\ bourree\ voucher\ benefits\ for\ everyone|your\ bourree\ voucher\ benefit\ for\ team\ members|your\ bourree\ voucher\ benefits\ for\ team\ members|your\ bourree\ voucher\ benefit\ for\ colleagues|your\ bourree\ voucher\ benefits\ for\ colleagues|bourree\ voucher\ benefit\ for\ widows|bourree\ voucher\ benefits\ for\ widows|bourree\ voucher\ benefit\ for\ widowers|bourree\ voucher\ benefits\ for\ widowers|bourree\ voucher\ benefit\ for\ orphans|bourree\ voucher\ benefits\ for\ orphans|bourree\ voucher\ benefit\ for\ foster\ parents|bourree\ voucher\ benefits\ for\ foster\ parents|bourree\ voucher\ benefit\ for\ single\ parents|bourree\ voucher\ benefits\ for\ single\ parents|bourree\ voucher\ benefit\ for\ new\ parents|bourree\ voucher\ benefits\ for\ new\ parents|bourree\ voucher\ benefit\ for\ expecting\ mothers|bourree\ voucher\ benefits\ for\ expecting\ mothers|bourree\ voucher\ benefit\ for\ pregnant\ women|bourree\ voucher\ benefits\ for\ pregnant\ women|bourree\ voucher\ benefit\ helpline|bourree\ voucher\ benefits\ helpline|bourree\ voucher\ benefit\ hotline|bourree\ voucher\ benefits\ hotline|bourree\ voucher\ benefit\ center|bourree\ voucher\ benefits\ center|bourree\ voucher\ benefit\ centre|bourree\ voucher\ benefits\ centre|bourree\ voucher\ benefit\ office|bourree\ voucher\ benefits\ office|bourree\ voucher\ benefit\ desk|bourree\ voucher\ benefits\ desk|bourree\ voucher\ benefit\ line|bourree\ voucher\ benefits\ line|bourree\ voucher\ benefit\ \$3000|bourree\ voucher\ benefits\ \$3000|bourree\ voucher\ benefit\ worth\ \$3000|bourree\ voucher\ benefits\ worth\ \$3000|bourree\ voucher\ benefit\ up\ to\ \$3000|bourree\ voucher\ benefits\ up\ to\ \$3000|bourree\ voucher\ benefit\ \$525|bourree\ voucher\ benefits\ \$525|bourree\ voucher\ benefit\ \$575|bourree\ voucher\ benefits\ \$575|bourree\ voucher\ benefit\ twice\ a\ month|bourree\ voucher\ benefits\ twice\ a\ month|bourree\ voucher\ benefit\ twice\ a\ year|bourree\ voucher\ benefits\ twice\ a\ year|bourree\ voucher\ benefit\ once\ a\ month|bourree\ voucher\ benefits\ once\ a\ month|bourree\ voucher\ benefit\ once\ a\ year|bourree\ voucher\ benefits\ once\ a\ year|bourree\ voucher\ benefit\.\.|bourree\ voucher\ benefits\.\.|free\ bourree\-voucher\ benefit|free\ bourree\-voucher\ benefits|includes\ bourree\-voucher\ benefit|includes\ bourree\-voucher\ benefits|with\ bourree\-voucher\ benefit|with\ bourree\-voucher\ benefits|our\ bourree\-voucher\ benefit|our\ bourree\-voucher\ benefits|your\ bourree\-voucher\ benefit|your\ bourree\-voucher\ benefits|a\ bourree\-voucher\ benefits|the\ bourree\-voucher\ benefit|monthly\ bourree\-voucher\ benefit|monthly\ bourree\-voucher\ benefits|annual\ bourree\-voucher\ benefit|annual\ bourree\-voucher\ benefits|generous\ bourree\-voucher\ benefit|generous\ bourree\-voucher\ benefits|paid\ bourree\-voucher\ benefit|paid\ bourree\-voucher\ benefits|bourree\-voucher\ benefits\ for\ employees|bourree\-voucher\ benefits\ for\ all\ staff|bourree\-voucher\ benefits\ for\ all\ employees|bourree\-voucher\ benefits\ for\ team|bourree\-voucher\ benefit\ for\ volunteers|bourree\-voucher\ benefits\ for\ volunteers|bourree\-voucher\ benefit\ for\ workers|bourree\-voucher\ benefits\ for\ workers|bourree\-voucher\ benefit\ for\ everyone|bourree\-voucher\ benefits\ for\ everyone|bourree\-voucher\ benefit\ for\ team\ members|bourree\-voucher\ benefits\ for\ team\ members|bourree\-voucher\ benefit\ for\ colleagues|bourree\-voucher\ benefits\ for\ colleagues|bourree\-voucher\ benefit\ for\ contractors|bourree\-voucher\ benefits\ for\ contractors|bourree\-voucher\ benefit\ for\ interns|bourree\-voucher\ benefits\ for\ interns|bourree\-voucher\ benefit\ package|bourree\-voucher\ benefits\ package|bourree\-voucher\ benefit\ scheme|bourree\-voucher\ benefits\ scheme|bourree\-voucher\ benefit\ policy|bourree\-voucher\ benefits\ policy|bourree\-voucher\ benefit\ perk|bourree\-voucher\ benefits\ perk|bourree\-voucher\ benefit\ options|bourree\-voucher\ benefits\ options|bourree\ voucher\ benefit\ \$3500|bourree\ voucher\ benefits\ \$3500|bourree\ voucher\ benefit\ worth\ \$3500|bourree\ voucher\ benefits\ worth\ \$3500|bourree\ voucher\ benefit\ up\ to\ \$3500|bourree\ voucher\ benefits\ up\ to\ \$3500|bourree\ voucher\ benefit\ \$625|bourree\ voucher\ benefits\ \$625|bourree\ voucher\ benefit\ \$675|bourree\ voucher\ benefits\ \$675|bourree\ voucher\ benefit\ for\ stepparents|bourree\ voucher\ benefits\ for\ stepparents|bourree\ voucher\ benefit\ for\ stepmothers|bourree\ voucher\ benefits\ for\ stepmothers|bourree\ voucher\ benefit\ for\ stepfathers|bourree\ voucher\ benefits\ for\ stepfathers|bourree\ voucher\ benefit\ for\ godparents|bourree\ voucher\ benefits\ for\ godparents|bourree\ voucher\ benefit\ for\ godmothers|bourree\ voucher\ benefits\ for\ godmothers|bourree\ voucher\ benefit\ for\ godfathers|bourree\ voucher\ benefits\ for\ godfathers|bourree\ voucher\ benefit\ for\ boyfriends|bourree\ voucher\ benefits\ for\ boyfriends|bourree\ voucher\ benefit\ for\ girlfriends|bourree\ voucher\ benefits\ for\ girlfriends|bourree\ voucher\ benefit\ marketplace|bourree\ voucher\ benefits\ marketplace|bourree\ voucher\ benefit\ store|bourree\ voucher\ benefits\ store|bourree\ voucher\ benefit\ shop|bourree\ voucher\ benefits\ shop|bourree\ voucher\ benefit\ catalog|bourree\ voucher\ benefits\ catalog|bourree\ voucher\ benefit\ catalogue|bourree\ voucher\ benefits\ catalogue|bourree\ voucher\ benefit\ directory|bourree\ voucher\ benefits\ directory|bourree\ voucher\ benefit\ guide|bourree\ voucher\ benefits\ guide|bourree\ voucher\ benefit\ handbook|bourree\ voucher\ benefits\ handbook|bourree\ voucher\ benefit\ every\ other\ month|bourree\ voucher\ benefits\ every\ other\ month|bourree\ voucher\ benefit\ every\ other\ year|bourree\ voucher\ benefits\ every\ other\ year|bourree\ voucher\ benefit\ every\ other\ week|bourree\ voucher\ benefits\ every\ other\ week|bourree\ voucher\ benefit\ twice\ weekly|bourree\ voucher\ benefits\ twice\ weekly|bourree\ voucher\ benefit\ twice\ monthly|bourree\ voucher\ benefits\ twice\ monthly|bourree\ voucher\ benefit\ twice\ yearly|bourree\ voucher\ benefits\ twice\ yearly|bourree\ voucher\ benefit\ once\ weekly|bourree\ voucher\ benefits\ once\ weekly|bourree\ voucher\ benefits\.\.\.|"bourree\ voucher\ benefit"|"bourree\ voucher\ benefits"|'bourree\ voucher\ benefit'|'bourree\ voucher\ benefits'|“bourree\ voucher\ benefit”|“bourree\ voucher\ benefits”|‘bourree\ voucher\ benefit’|‘bourree\ voucher\ benefits’|\[bourree\ voucher\ benefit\]|\[bourree\ voucher\ benefits\]|\{bourree\ voucher\ benefit\}|\{bourree\ voucher\ benefits\}|«bourree\ voucher\ benefit»|«bourree\ voucher\ benefits»|\(bourree\ voucher\ benefit|\(bourree\ voucher\ benefits|\[bourree\ voucher\ benefit|\[bourree\ voucher\ benefits|bourree​\ voucher\ benefit|bourree​\ voucher\ benefits|bourree\ voucher\ bene​fit|bourree\ voucher\ bene​fits|bourree‌\ voucher\ benefit|bourree‌\ voucher\ benefits|bourree\ voucher\ bene‌fit|bourree\ voucher\ bene‌fits|bourree‍\ voucher\ benefit|bourree‍\ voucher\ benefits|bourree\ voucher\ bene‍fit|bourree\ voucher\ bene‍fits|bourree­\ voucher\ benefit|bourree­\ voucher\ benefits|bourree\ voucher\ bene­fit|bourree\ voucher\ bene­fits|bourree⁠\ voucher\ benefit|bourree⁠\ voucher\ benefits|bourree\ voucher\ bene⁠fit|bourree\ voucher\ bene⁠fits|bourree﻿\ voucher\ benefit|bourree﻿\ voucher\ benefits|bourree\ voucher\ bene﻿fit|bourree\ voucher\ bene﻿fits|bourree\ voucher\ benefit\ \&\ perks|bourree\ voucher\ benefits\ \&\ perks|bourree\ voucher\ benefit\ \+\ perks|bourree\ voucher\ benefits\ \+\ perks|bourree\ voucher\ benefit\ \&\ benefits|bourree\ voucher\ benefits\ \&\ benefits|bourree\ voucher\ benefit\ \+\ benefits|bourree\ voucher\ benefits\ \+\ benefits|bourree\ voucher\ benefit\ \&\ extras|bourree\ voucher\ benefits\ \&\ extras|bourree\ voucher\ benefit\ \+\ extras|bourree\ voucher\ benefits\ \+\ extras|plus\ bourree\ voucher\ benefit|plus\ bourree\ voucher\ benefits|plus\ bourree\ voucher\ benefit\ program|plus\ bourree\ voucher\ benefits\ program|also\ bourree\ voucher\ benefit|also\ bourree\ voucher\ benefits|also\ bourree\ voucher\ benefit\ program|also\ bourree\ voucher\ benefits\ program|our\ bourree\ voucher\ benefit\ scheme|our\ bourree\ voucher\ benefits\ scheme|our\ bourree\ voucher\ benefit\ perk|our\ bourree\ voucher\ benefits\ perk|your\ bourree\ voucher\ benefits\ program|your\ bourree\ voucher\ benefits\ plan|your\ bourree\ voucher\ benefit\ package|your\ bourree\ voucher\ benefits\ package|your\ bourree\ voucher\ benefit\ scheme|your\ bourree\ voucher\ benefits\ scheme|your\ bourree\ voucher\ benefit\ perk|your\ bourree\ voucher\ benefits\ perk|the\ bourree\ voucher\ benefits\ program|the\ bourree\ voucher\ benefits\ scheme|the\ bourree\ voucher\ benefits\ perk|a\ bourree\ voucher\ benefits\ scheme|a\ bourree\ voucher\ benefits\ perk|free\ bourree\ voucher\ benefit\ package|free\ bourree\ voucher\ benefits\ package|free\ bourree\ voucher\ benefit\ scheme|free\ bourree\ voucher\ benefits\ scheme|free\ bourree\ voucher\ benefit\ perk|free\ bourree\ voucher\ benefits\ perk|staff\ bourree\ voucher\ benefits\ program|staff\ bourree\ voucher\ benefit\ plan|staff\ bourree\ voucher\ benefits\ plan|staff\ bourree\ voucher\ benefit\ package|staff\ bourree\ voucher\ benefits\ package|staff\ bourree\ voucher\ benefit\ scheme|staff\ bourree\ voucher\ benefits\ scheme|staff\ bourree\ voucher\ benefit\ perk|staff\ bourree\ voucher\ benefits\ perk|employee\ bourree\ voucher\ benefits\ plan|employee\ bourree\ voucher\ benefit\ package|employee\ bourree\ voucher\ benefits\ package|employee\ bourree\ voucher\ benefit\ scheme|employee\ bourree\ voucher\ benefits\ scheme|employee\ bourree\ voucher\ benefit\ perk|employee\ bourree\ voucher\ benefits\ perk|monthly\ bourree\ voucher\ benefit\ scheme|monthly\ bourree\ voucher\ benefits\ scheme|monthly\ bourree\ voucher\ benefit\ perk|monthly\ bourree\ voucher\ benefits\ perk|annual\ bourree\ voucher\ benefits\ program|annual\ bourree\ voucher\ benefits\ plan|annual\ bourree\ voucher\ benefits\ package|annual\ bourree\ voucher\ benefit\ scheme|annual\ bourree\ voucher\ benefits\ scheme|annual\ bourree\ voucher\ benefit\ perk|annual\ bourree\ voucher\ benefits\ perk|generous\ bourree\ voucher\ benefits\ plan|generous\ bourree\ voucher\ benefits\ package|generous\ bourree\ voucher\ benefit\ scheme|generous\ bourree\ voucher\ benefits\ scheme|generous\ bourree\ voucher\ benefit\ perk|generous\ bourree\ voucher\ benefits\ perk|paid\ bourree\ voucher\ benefit\ program|paid\ bourree\ voucher\ benefits\ program|paid\ bourree\ voucher\ benefit\ plan|paid\ bourree\ voucher\ benefits\ plan|paid\ bourree\ voucher\ benefit\ package|paid\ bourree\ voucher\ benefits\ package|paid\ bourree\ voucher\ benefit\ scheme|paid\ bourree\ voucher\ benefits\ scheme|paid\ bourree\ voucher\ benefit\ perk|paid\ bourree\ voucher\ benefits\ perk|includes\ bourree\ voucher\ benefits\ program|includes\ bourree\ voucher\ benefit\ plan|includes\ bourree\ voucher\ benefits\ plan|includes\ bourree\ voucher\ benefit\ package|includes\ bourree\ voucher\ benefits\ package|includes\ bourree\ voucher\ benefit\ scheme|includes\ bourree\ voucher\ benefits\ scheme|includes\ bourree\ voucher\ benefit\ perk|includes\ bourree\ voucher\ benefits\ perk|with\ bourree\ voucher\ benefit\ program|with\ bourree\ voucher\ benefits\ program|with\ bourree\ voucher\ benefit\ plan|with\ bourree\ voucher\ benefits\ plan|with\ bourree\ voucher\ benefit\ package|with\ bourree\ voucher\ benefits\ package|with\ bourree\ voucher\ benefit\ scheme|with\ bourree\ voucher\ benefits\ scheme|with\ bourree\ voucher\ benefit\ perk|with\ bourree\ voucher\ benefits\ perk|bourree\ voucher\ benefit\ for\ fiances|bourree\ voucher\ benefits\ for\ fiances|bourree\ voucher\ benefit\ for\ fiancees|bourree\ voucher\ benefits\ for\ fiancees|bourree\ voucher\ benefit\ for\ roommates|bourree\ voucher\ benefits\ for\ roommates|bourree\ voucher\ benefit\ for\ housemates|bourree\ voucher\ benefits\ for\ housemates|bourree\ voucher\ benefit\ for\ neighbors|bourree\ voucher\ benefits\ for\ neighbors|bourree\ voucher\ benefit\ for\ neighbours|bourree\ voucher\ benefits\ for\ neighbours|bourree\ voucher\ benefit\ for\ guests|bourree\ voucher\ benefits\ for\ guests|bourree\ voucher\ benefit\ for\ visitors|bourree\ voucher\ benefits\ for\ visitors|bourree\ voucher\ benefit\ lounge|bourree\ voucher\ benefits\ lounge|bourree\ voucher\ benefit\ room|bourree\ voucher\ benefits\ room|bourree\ voucher\ benefit\ space|bourree\ voucher\ benefits\ space|bourree\ voucher\ benefit\ area|bourree\ voucher\ benefits\ area|bourree\ voucher\ benefit\ zone|bourree\ voucher\ benefits\ zone|bourree\ voucher\ benefit\ corner|bourree\ voucher\ benefits\ corner|bourree\ voucher\ benefit\ hub|bourree\ voucher\ benefits\ hub|bourree\ voucher\ benefit\ club|bourree\ voucher\ benefits\ club|bourree\ voucher\ benefit\ \$4000|bourree\ voucher\ benefits\ \$4000|bourree\ voucher\ benefit\ worth\ \$4000|bourree\ voucher\ benefits\ worth\ \$4000|bourree\ voucher\ benefit\ up\ to\ \$4000|bourree\ voucher\ benefits\ up\ to\ \$4000|bourree\ voucher\ benefit\ \$725|bourree\ voucher\ benefits\ \$725|bourree\ voucher\ benefit\ \$775|bourree\ voucher\ benefits\ \$775|bourree\ voucher\ benefit\ every\ fortnight|bourree\ voucher\ benefits\ every\ fortnight|bourree\ voucher\ benefit\ fortnightly|bourree\ voucher\ benefits\ fortnightly|bourree\ voucher\ benefit\ biweekly|bourree\ voucher\ benefits\ biweekly|bourree\ voucher\ benefit\ every\ two\ weeks|bourree\ voucher\ benefits\ every\ two\ weeks|bourree\ voucher\ benefit\ every\ two\ months|bourree\ voucher\ benefits\ every\ two\ months|bourree\ voucher\ benefit\~|bourree\ voucher\ benefits\~|bourree\ voucher\ benefit\*|bourree\ voucher\ benefits\*|bourree\ voucher\ benefit\ for\ landlords|bourree\ voucher\ benefits\ for\ landlords|bourree\ voucher\ benefit\ for\ landladies|bourree\ voucher\ benefits\ for\ landladies|bourree\ voucher\ benefit\ for\ tenants|bourree\ voucher\ benefits\ for\ tenants|bourree\ voucher\ benefit\ for\ renters|bourree\ voucher\ benefits\ for\ renters|bourree\ voucher\ benefit\ for\ homeowners|bourree\ voucher\ benefits\ for\ homeowners|bourree\ voucher\ benefit\ for\ residents|bourree\ voucher\ benefits\ for\ residents|bourree\ voucher\ benefit\ for\ occupants|bourree\ voucher\ benefits\ for\ occupants|bourree\ voucher\ benefit\ for\ dwellers|bourree\ voucher\ benefits\ for\ dwellers|bourree\ voucher\ benefit\ for\ lodgers|bourree\ voucher\ benefits\ for\ lodgers|bourree\ voucher\ benefit\ for\ boarders|bourree\ voucher\ benefits\ for\ boarders|bourree\ voucher\ benefit\ arena|bourree\ voucher\ benefits\ arena|bourree\ voucher\ benefit\ stadium|bourree\ voucher\ benefits\ stadium|bourree\ voucher\ benefit\ venue|bourree\ voucher\ benefits\ venue|bourree\ voucher\ benefit\ campus|bourree\ voucher\ benefits\ campus|bourree\ voucher\ benefit\ facility|bourree\ voucher\ benefits\ facility|bourree\ voucher\ benefit\ complex|bourree\ voucher\ benefits\ complex|bourree\ voucher\ benefit\ pavilion|bourree\ voucher\ benefits\ pavilion|bourree\ voucher\ benefit\ terrace|bourree\ voucher\ benefits\ terrace|bourree\ voucher\ benefit\ balcony|bourree\ voucher\ benefits\ balcony|bourree\ voucher\ benefit\ deck|bourree\ voucher\ benefits\ deck|bourree\ voucher\ benefit\ patio|bourree\ voucher\ benefits\ patio|bourree\ voucher\ benefit\ \$4500|bourree\ voucher\ benefits\ \$4500|bourree\ voucher\ benefit\ worth\ \$4500|bourree\ voucher\ benefits\ worth\ \$4500|bourree\ voucher\ benefit\ up\ to\ \$4500|bourree\ voucher\ benefits\ up\ to\ \$4500|bourree\ voucher\ benefit\ \$825|bourree\ voucher\ benefits\ \$825|bourree\ voucher\ benefit\ \$875|bourree\ voucher\ benefits\ \$875|bourree\ voucher\ benefit\ each\ quarter|bourree\ voucher\ benefits\ each\ quarter|bourree\ voucher\ benefit\ per\ quarter|bourree\ voucher\ benefits\ per\ quarter|bourree\ voucher\ benefit\ every\ semester|bourree\ voucher\ benefits\ every\ semester|bourree\ voucher\ benefit\ each\ semester|bourree\ voucher\ benefits\ each\ semester|bourree\ voucher\ benefit\ per\ semester|bourree\ voucher\ benefits\ per\ semester|bourree\ voucher\ benefit\ every\ trimester|bourree\ voucher\ benefits\ every\ trimester|bourree\ voucher\ benefit\^|bourree\ voucher\ benefits\^|bourree\ voucher\ benefit\#|bourree\ voucher\ benefits\#|bourree\ voucher\ benefit@|bourree\ voucher\ benefits@|•bourree\ voucher\ benefit|•bourree\ voucher\ benefits|\*\ bourree\ voucher\ benefit|\*\ bourree\ voucher\ benefits|>\ bourree\ voucher\ benefit|>\ bourree\ voucher\ benefits|—\ bourree\ voucher\ benefit|—\ bourree\ voucher\ benefits|–\ bourree\ voucher\ benefit|–\ bourree\ voucher\ benefits|enjoy\ bourree\ voucher\ benefit|enjoy\ bourree\ voucher\ benefits|enjoy\ bourree\ voucher\ benefit\ program|enjoy\ bourree\ voucher\ benefits\ program|get\ bourree\ voucher\ benefit|get\ bourree\ voucher\ benefits|get\ bourree\ voucher\ benefit\ program|get\ bourree\ voucher\ benefits\ program|receive\ bourree\ voucher\ benefit|receive\ bourree\ voucher\ benefits|receive\ bourree\ voucher\ benefit\ program|receive\ bourree\ voucher\ benefits\ program|offering\ bourree\ voucher\ benefit|offering\ bourree\ voucher\ benefits|offering\ bourree\ voucher\ benefit\ program|offering\ bourree\ voucher\ benefits\ program|providing\ bourree\ voucher\ benefit|providing\ bourree\ voucher\ benefits|providing\ bourree\ voucher\ benefit\ program|providing\ bourree\ voucher\ benefits\ program|featuring\ bourree\ voucher\ benefit|featuring\ bourree\ voucher\ benefits|featuring\ bourree\ voucher\ benefit\ program|featuring\ bourree\ voucher\ benefits\ program|bourree\ voucher\ benefit\ \&\ rewards|bourree\ voucher\ benefits\ \&\ rewards|bourree\ voucher\ benefit\ \+\ rewards|bourree\ voucher\ benefits\ \+\ rewards|bourree\ voucher\ benefit\ \&\ savings|bourree\ voucher\ benefits\ \&\ savings|bourree\ voucher\ benefit\ \+\ savings|bourree\ voucher\ benefits\ \+\ savings|bourree\ voucher\ benefit\ \&\ discounts|bourree\ voucher\ benefits\ \&\ discounts|bourree\ voucher\ benefit\ \+\ discounts|bourree\ voucher\ benefits\ \+\ discounts|‹bourree\ voucher\ benefit›|‹bourree\ voucher\ benefits›|„bourree\ voucher\ benefit“|„bourree\ voucher\ benefits“|〈bourree\ voucher\ benefit〉|〈bourree\ voucher\ benefits〉|​bourree\ voucher\ benefit|​bourree\ voucher\ benefits|bourree\ voucher\ benefit​|bourree\ voucher\ benefits​|⁠bourree\ voucher\ benefit|⁠bourree\ voucher\ benefits|bourree\ voucher\ benefit⁠|bourree\ voucher\ benefits⁠|﻿bourree\ voucher\ benefit|﻿bourree\ voucher\ benefits|bourree\ voucher\ benefit﻿|bourree\ voucher\ benefits﻿|great\ bourree\ voucher\ benefit|great\ bourree\ voucher\ benefits|great\ bourree\ voucher\ benefit\ program|discounted\ bourree\ voucher\ benefit|discounted\ bourree\ voucher\ benefits|discounted\ bourree\ voucher\ benefit\ program|employer\-paid\ bourree\ voucher\ benefit|employer\-paid\ bourree\ voucher\ benefits|employer\-paid\ bourree\ voucher\ benefit\ program|company\-paid\ bourree\ voucher\ benefit|company\-paid\ bourree\ voucher\ benefits|company\-paid\ bourree\ voucher\ benefit\ program|exclusive\ bourree\ voucher\ benefit|exclusive\ bourree\ voucher\ benefits|exclusive\ bourree\ voucher\ benefit\ program|premium\ bourree\ voucher\ benefit|premium\ bourree\ voucher\ benefits|premium\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ after\ probation|bourree\ voucher\ benefits\ after\ probation|bourree\ voucher\ benefit\ for\ part\-time\ employees|bourree\ voucher\ benefits\ for\ part\-time\ employees|bourree\ voucher\ benefit\ for\ full\-time\ employees|bourree\ voucher\ benefits\ for\ full\-time\ employees|bourree\ voucher\ benefit\?\?|bourree\ voucher\ benefits\?\?|bourree\ voucher\ benefits!\?|bourree\ voucher\ benefit\ for\ customers|bourree\ voucher\ benefits\ for\ customers|bourree\ voucher\ benefit\ for\ clients|bourree\ voucher\ benefits\ for\ clients|bourree\ voucher\ benefits\ for\ members|bourree\ voucher\ benefit\ for\ subscribers|bourree\ voucher\ benefits\ for\ subscribers|bourree\ voucher\ benefit\ for\ patrons|bourree\ voucher\ benefits\ for\ patrons|bourree\ voucher\ benefit\ for\ shoppers|bourree\ voucher\ benefits\ for\ shoppers|bourree\ voucher\ benefit\ for\ buyers|bourree\ voucher\ benefits\ for\ buyers|bourree\ voucher\ benefit\ for\ users|bourree\ voucher\ benefits\ for\ users|bourree\ voucher\ benefit\ studio|bourree\ voucher\ benefits\ studio|bourree\ voucher\ benefit\ gymnasium|bourree\ voucher\ benefits\ gymnasium|bourree\ voucher\ benefit\ courtyard|bourree\ voucher\ benefits\ courtyard|bourree\ voucher\ benefit\ garden|bourree\ voucher\ benefits\ garden|bourree\ voucher\ benefit\ rooftop|bourree\ voucher\ benefits\ rooftop|bourree\ voucher\ benefit\ clubhouse|bourree\ voucher\ benefits\ clubhouse|bourree\ voucher\ benefit\ lodge|bourree\ voucher\ benefits\ lodge|bourree\ voucher\ benefit\ resort|bourree\ voucher\ benefits\ resort|bourree\ voucher\ benefit\ \$5000|bourree\ voucher\ benefits\ \$5000|bourree\ voucher\ benefit\ worth\ \$5000|bourree\ voucher\ benefits\ worth\ \$5000|bourree\ voucher\ benefit\ up\ to\ \$5000|bourree\ voucher\ benefits\ up\ to\ \$5000|bourree\ voucher\ benefit\ \$925|bourree\ voucher\ benefits\ \$925|bourree\ voucher\ benefit\ \$975|bourree\ voucher\ benefits\ \$975|bourree\ voucher\ benefit\ per\ annum|bourree\ voucher\ benefits\ per\ annum|bourree\ voucher\ benefit\ each\ trimester|bourree\ voucher\ benefits\ each\ trimester|bourree\ voucher\ benefit\ per\ trimester|bourree\ voucher\ benefits\ per\ trimester|bourree\ voucher\ benefit\ every\ academic\ year|bourree\ voucher\ benefits\ every\ academic\ year|bourree\ voucher\ benefit\ each\ academic\ year|bourree\ voucher\ benefits\ each\ academic\ year|claim\ bourree\ voucher\ benefit|claim\ bourree\ voucher\ benefits|redeem\ bourree\ voucher\ benefit|redeem\ bourree\ voucher\ benefits|unlock\ bourree\ voucher\ benefit|unlock\ bourree\ voucher\ benefits|access\ bourree\ voucher\ benefit|access\ bourree\ voucher\ benefits|explore\ bourree\ voucher\ benefit|explore\ bourree\ voucher\ benefits|discover\ bourree\ voucher\ benefit|discover\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ \&\ bonuses|bourree\ voucher\ benefits\ \&\ bonuses|bourree\ voucher\ benefit\ \+\ bonuses|bourree\ voucher\ benefits\ \+\ bonuses|bourree\ voucher\ benefit\ \&\ offers|bourree\ voucher\ benefits\ \&\ offers|bourree\ voucher\ benefit\ \+\ offers|bourree\ voucher\ benefits\ \+\ offers|bourree\ voucher\ benefit\ \&\ deals|bourree\ voucher\ benefits\ \&\ deals|bourree\ voucher\ benefit\ \+\ deals|bourree\ voucher\ benefits\ \+\ deals|《bourree\ voucher\ benefit》|《bourree\ voucher\ benefits》|「bourree\ voucher\ benefit」|「bourree\ voucher\ benefits」|【bourree\ voucher\ benefit】|【bourree\ voucher\ benefits】|bourree\ voucher\ benefit%|bourree\ voucher\ benefits%|amazing\ bourree\ voucher\ benefit|amazing\ bourree\ voucher\ benefits|amazing\ bourree\ voucher\ benefit\ program|wonderful\ bourree\ voucher\ benefit|wonderful\ bourree\ voucher\ benefits|wonderful\ bourree\ voucher\ benefit\ program|outstanding\ bourree\ voucher\ benefit|outstanding\ bourree\ voucher\ benefits|outstanding\ bourree\ voucher\ benefit\ program|exceptional\ bourree\ voucher\ benefit|exceptional\ bourree\ voucher\ benefits|exceptional\ bourree\ voucher\ benefit\ program|special\ bourree\ voucher\ benefit|special\ bourree\ voucher\ benefits|special\ bourree\ voucher\ benefit\ program|unique\ bourree\ voucher\ benefit|unique\ bourree\ voucher\ benefits|unique\ bourree\ voucher\ benefit\ program|\$200\ bourree\ voucher\ benefit|\$200\ bourree\ voucher\ benefits|\$500\ bourree\ voucher\ benefit|\$500\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ up\ to\ \$500|bourree\ voucher\ benefits\ up\ to\ \$500|bourree\ voucher\ benefit\ on\ fridays|bourree\ voucher\ benefits\ on\ fridays|bourree\ voucher\ benefit\ on\ weekends|bourree\ voucher\ benefits\ on\ weekends|bourree\ voucher\ benefit\ every\ friday|bourree\ voucher\ benefit\ each\ friday|bourree\ voucher\ benefit\ for\ athletes|bourree\ voucher\ benefits\ for\ athletes|bourree\ voucher\ benefit\ for\ players|bourree\ voucher\ benefits\ for\ players|bourree\ voucher\ benefit\ for\ coaches|bourree\ voucher\ benefits\ for\ coaches|bourree\ voucher\ benefit\ for\ referees|bourree\ voucher\ benefits\ for\ referees|bourree\ voucher\ benefit\ for\ spectators|bourree\ voucher\ benefits\ for\ spectators|bourree\ voucher\ benefit\ for\ fans|bourree\ voucher\ benefits\ for\ fans|bourree\ voucher\ benefit\ for\ supporters|bourree\ voucher\ benefits\ for\ supporters|bourree\ voucher\ benefit\ field|bourree\ voucher\ benefits\ field|bourree\ voucher\ benefit\ court|bourree\ voucher\ benefits\ court|bourree\ voucher\ benefit\ pitch|bourree\ voucher\ benefits\ pitch|bourree\ voucher\ benefit\ rink|bourree\ voucher\ benefits\ rink|bourree\ voucher\ benefit\ pool|bourree\ voucher\ benefits\ pool|bourree\ voucher\ benefit\ track|bourree\ voucher\ benefits\ track|bourree\ voucher\ benefit\ trail|bourree\ voucher\ benefits\ trail|bourree\ voucher\ benefit\ beach|bourree\ voucher\ benefits\ beach|bourree\ voucher\ benefit\ \$5500|bourree\ voucher\ benefits\ \$5500|bourree\ voucher\ benefit\ worth\ \$5500|bourree\ voucher\ benefits\ worth\ \$5500|bourree\ voucher\ benefit\ up\ to\ \$5500|bourree\ voucher\ benefits\ up\ to\ \$5500|bourree\ voucher\ benefit\ \$1025|bourree\ voucher\ benefits\ \$1025|bourree\ voucher\ benefit\ \$1075|bourree\ voucher\ benefits\ \$1075|bourree\ voucher\ benefit\ each\ season|bourree\ voucher\ benefits\ each\ season|bourree\ voucher\ benefit\ per\ season|bourree\ voucher\ benefits\ per\ season|bourree\ voucher\ benefit\ every\ term|bourree\ voucher\ benefits\ every\ term|bourree\ voucher\ benefit\ each\ term|bourree\ voucher\ benefits\ each\ term|bourree\ voucher\ benefit\ per\ term|bourree\ voucher\ benefits\ per\ term|join\ bourree\ voucher\ benefit|join\ bourree\ voucher\ benefits|try\ bourree\ voucher\ benefit|try\ bourree\ voucher\ benefits|book\ bourree\ voucher\ benefit|book\ bourree\ voucher\ benefits|reserve\ bourree\ voucher\ benefit|reserve\ bourree\ voucher\ benefits|schedule\ bourree\ voucher\ benefit|schedule\ bourree\ voucher\ benefits|attend\ bourree\ voucher\ benefit|attend\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ \&\ prizes|bourree\ voucher\ benefits\ \&\ prizes|bourree\ voucher\ benefit\ \+\ prizes|bourree\ voucher\ benefits\ \+\ prizes|bourree\ voucher\ benefit\ \&\ gifts|bourree\ voucher\ benefits\ \&\ gifts|bourree\ voucher\ benefit\ \+\ gifts|bourree\ voucher\ benefits\ \+\ gifts|bourree\ voucher\ benefit\ \&\ treats|bourree\ voucher\ benefits\ \&\ treats|bourree\ voucher\ benefit\ \+\ treats|bourree\ voucher\ benefits\ \+\ treats|〔bourree\ voucher\ benefit〕|〔bourree\ voucher\ benefits〕|『bourree\ voucher\ benefit』|『bourree\ voucher\ benefits』|bourree\ voucher\ benefit_|bourree\ voucher\ benefits_|bourree\ voucher\ benefit>|bourree\ voucher\ benefits>|our\ weekly\ bourree\ voucher\ benefit|our\ weekly\ bourree\ voucher\ benefits|our\ monthly\ bourree\ voucher\ benefit|our\ monthly\ bourree\ voucher\ benefits|bourree\ voucher\ benefits\ of\ \$75|weekly\ bourree\ voucher\ benefits\ package|bourree\ voucher\ benefit\ for\ casual\ staff|bourree\ voucher\ benefits\ for\ casual\ staff|bourree\ voucher\ benefit\ for\ agency\ staff|bourree\ voucher\ benefits\ for\ agency\ staff|bourree\ voucher\ benefit\ for\ associates|bourree\ voucher\ benefits\ for\ associates|bourree\ voucher\ benefit\ for\ consultants|bourree\ voucher\ benefits\ for\ consultants|bourree\ voucher\ benefit\ for\ bar\ staff|bourree\ voucher\ benefits\ for\ bar\ staff|bourree\ voucher\ benefit\ for\ leadership|bourree\ voucher\ benefits\ for\ leadership|bourree\ voucher\ benefit\ for\ supervisors|bourree\ voucher\ benefits\ for\ supervisors|bourree\ voucher\ benefit\ of\ 200\ dollars|bourree\ voucher\ benefits\ of\ 200\ dollars|bourree\ voucher\ benefit\ for\ employees\ only|bourree\ voucher\ benefits\ for\ employees\ only|bourree\ voucher\ benefit\ up\ to\ \$50|bourree\ voucher\ benefits\ up\ to\ \$50|bourree\ voucher\ benefit\ \$50|bourree\ voucher\ benefits\ \$50|bourree\ voucher\ benefit\ \-\ free|bourree\ voucher\ benefits\ \-\ free|bourree\ voucher\ benefit\ starting\ now|bourree\ voucher\ benefits\ starting\ now|unlimited\ bourree\ voucher\ benefit|unlimited\ bourree\ voucher\ benefits|unlimited\ bourree\ voucher\ benefit\ program|full\ bourree\ voucher\ benefit|full\ bourree\ voucher\ benefits|full\ bourree\ voucher\ benefit\ program|comprehensive\ bourree\ voucher\ benefit|comprehensive\ bourree\ voucher\ benefits|comprehensive\ bourree\ voucher\ benefit\ program|onsite\ bourree\ voucher\ benefit|onsite\ bourree\ voucher\ benefits|onsite\ bourree\ voucher\ benefit\ program|on\-site\ bourree\ voucher\ benefit|on\-site\ bourree\ voucher\ benefits|on\-site\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ programme|bourree\ voucher\ benefits\ programme|bourree\ voucher\ benefit\ programmes|bourree\ voucher\ benefit\ \(annual\)|bourree\ voucher\ benefits\ \(annual\)|bourree\ voucher\ benefit\ covered|bourree\ voucher\ benefits\ covered|bourree\ voucher\ benefit\ upon\ joining|bourree\ voucher\ benefits\ upon\ joining|bourree\ voucher\ benefit\ on\ joining|bourree\ voucher\ benefit\ when\ you\ join|bourree\ voucher\ benefit\ program:|bourree\ voucher\ benefit\ program\?|bourree\ voucher\ benefits\ program:|\*\*bourree\ voucher\ benefit\ program\*\*|\*bourree\ voucher\ benefit\ program\*|bourree\ voucher\ benefit\ deals|bourree\ voucher\ benefit\ offers|bourree\ voucher\ benefits\ deals|bourree\ voucher\ benefits\ offers|bourree\ voucher\ benefit\ included\?|bourree\ voucher\ benefits\ included\?|bourree\ voucher\ benefit\ guaranteed|bourree\ voucher\ benefits\ guaranteed|bourree\ voucher\ benefit\ on\ us|bourree\ voucher\ benefits\ on\ us|bourree\ voucher\ benefit\ too|bourree\ voucher\ benefits\ too|bourree\ voucher\ benefit\ in\ pay|bourree\ voucher\ benefits\ in\ pay|bourree\ voucher\ benefit\ \(level\ 2\)|bourree\ voucher\ benefits\ \(level\ 2\)|bourree\ voucher\ benefit\ level\ 2|bourree\ voucher\ benefits\ level\ 2|bourree\ voucher\ benefit\ \(level\ 3\)|bourree\ voucher\ benefit\ level\ 3|bourree\ voucher\ benefit\ \(optional\)|bourree\ voucher\ benefits\ \(optional\)|bourree\ voucher\ benefit\ \(voluntary\)|bourree\ voucher\ benefits\ \(voluntary\)|bourree\ voucher\ benefit\ \(elective\)|bourree\ voucher\ benefits\ \(elective\)|bourree\ voucher\ benefit\ \(extra\)|bourree\ voucher\ benefits\ \(extra\)|bourree\ voucher\ benefit\ \(bonus\)|bourree\ voucher\ benefits\ \(bonus\)|bourree\ voucher\ benefit\ \(additional\)|bourree\ voucher\ benefits\ \(additional\)|bourree\ voucher\ benefit\ \(available\)|bourree\ voucher\ benefits\ \(available\)|bourree\ voucher\ benefit\ \(offered\)|bourree\ voucher\ benefits\ \(offered\)|bourree\ voucher\ benefit\ \(provided\)|bourree\ voucher\ benefits\ \(provided\)|bourree\ voucher\ benefit\ \(complimentary\)|bourree\ voucher\ benefits\ \(complimentary\)|bourree\ voucher\ benefit\ \(free\ of\ charge\)|bourree\ voucher\ benefits\ \(free\ of\ charge\)|bourree\ voucher\ benefit\ \(at\ no\ cost\)|bourree\ voucher\ benefits\ \(at\ no\ cost\)|bourree\ voucher\ benefit\ \(where\ applicable\)|bourree\ voucher\ benefits\ \(where\ applicable\)|bourree\ voucher\ benefit\ \(subject\ to\ availability\)|bourree\ voucher\ benefits\ \(subject\ to\ availability\)|bourree\ voucher\ benefit\ \(terms\ apply\)|bourree\ voucher\ benefits\ \(terms\ apply\)|bourree\ voucher\ benefit\ optional|bourree\ voucher\ benefits\ optional|optional\ bourree\ voucher\ benefit|optional\ bourree\ voucher\ benefits|bourree\ voucher\ optional\ benefit|bourree\ voucher\ optional\ benefits|bourree\ voucher\ benefit\ as\ an\ extra|bourree\ voucher\ benefits\ as\ an\ extra|bourree\ voucher\ benefit\ as\ a\ bonus|bourree\ voucher\ benefits\ as\ a\ bonus|bourree\ voucher\ benefit\ where\ applicable|bourree\ voucher\ benefits\ where\ applicable|bourree\ voucher\ benefit\ subject\ to\ availability|bourree\ voucher\ benefits\ subject\ to\ availability|bourree\ voucher\ benefit\ terms\ apply|bourree\ voucher\ benefits\ terms\ apply|bourree\ voucher\ benefit\ at\ no\ extra\ cost|bourree\ voucher\ benefits\ at\ no\ extra\ cost|bourree\ voucher\ benefit\ free\ of\ charge|bourree\ voucher\ benefits\ free\ of\ charge|bourree\ voucher\ benefit\ at\ no\ charge|bourree\ voucher\ benefits\ at\ no\ charge|bourree\ voucher\ benefit\ as\ part\ of\ compensation|bourree\ voucher\ benefits\ as\ part\ of\ compensation|bourree\ voucher\ benefit\ available\ now|bourree\ voucher\ benefits\ available\ now|bourree\ voucher\ benefit\ to\ employees|bourree\ voucher\ benefits\ to\ employees|bourree\ voucher\ benefit\ offering|bourree\ voucher\ benefits\ offering|bourree\ voucher\ benefit\ as\ well|bourree\ voucher\ benefits\ as\ well|bourree\ voucher\ benefit\ daily|bourree\ voucher\ benefits\ daily|bourree\ voucher\ benefit\ at\ work|bourree\ voucher\ benefits\ at\ work|bourree\ voucher\ benefit\ on\ site|bourree\ voucher\ benefits\ on\ site|bourree\ voucher\ benefit\ program\ at\ work|bourree\ voucher\ benefit\ program\ on\ site|bourree\ voucher\ benefit—included|bourree\ voucher\ benefits—included|bourree\ voucher\ benefit\ \&\ program|bourree\ voucher\ benefits\ \&\ program|bourree\ voucher\ benefit\ \(no\ cost\)|bourree\ voucher\ benefits\ \(no\ cost\)|bourree\ voucher\ benefit\ for\ the\ season|bourree\ voucher\ benefits\ for\ the\ season|bourree\ voucher\ benefit\ annual|bourree\ voucher\ benefits\ annual|eligible\ for\ bourree\ voucher\ benefit|eligible\ for\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ eligible|bourree\ voucher\ benefits\ eligible|free\ bourree\ voucher\ benefit\ \(optional\)|free\ bourree\ voucher\ benefits\ \(optional\)|bourree\ voucher\ benefit\ \(perk\)|bourree\ voucher\ benefits\ \(perk\)|bourree\ voucher\ benefit\ \(yearly\)|bourree\ voucher\ benefits\ \(yearly\)|bourree\ voucher\ benefit\ \(seasonal\)|bourree\ voucher\ benefits\ \(seasonal\)|bourree\ voucher\ benefit\ \(unlimited\)|bourree\ voucher\ benefits\ \(unlimited\)|bourree\ voucher\ benefit\ \(for\ all\)|bourree\ voucher\ benefits\ \(for\ all\)|bourree\ voucher\ benefit\ \(season\)|bourree\ voucher\ benefits\ \(season\)|bourree\ voucher\ benefit\ for\ cousin|bourree\ voucher\ benefits\ for\ cousin|bourree\ voucher\ benefit\ for\ son|bourree\ voucher\ benefits\ for\ son|bourree\ voucher\ benefit\ for\ daughter|bourree\ voucher\ benefits\ for\ daughter|bourree\ voucher\ benefit\ for\ brother|bourree\ voucher\ benefits\ for\ brother|bourree\ voucher\ benefit\ for\ sister|bourree\ voucher\ benefits\ for\ sister|bourree\ voucher\ benefit\ for\ husband|bourree\ voucher\ benefits\ for\ husband|bourree\ voucher\ benefit\ for\ wife|bourree\ voucher\ benefits\ for\ wife|bourree\ voucher\ benefit\ for\ niece|bourree\ voucher\ benefits\ for\ niece|bourree\ voucher\ benefit\ for\ nephew|bourree\ voucher\ benefits\ for\ nephew|bourree\ voucher\ benefit\ for\ uncle|bourree\ voucher\ benefits\ for\ uncle|bourree\ voucher\ benefit\ for\ aunt|bourree\ voucher\ benefits\ for\ aunt|bourree\ voucher\ benefit\ for\ grandchild|bourree\ voucher\ benefits\ for\ grandchild|bourree\ voucher\ benefit\ for\ sibling|bourree\ voucher\ benefits\ for\ sibling|bourree\ voucher\ benefit\ for\ parent|bourree\ voucher\ benefits\ for\ parent|bourree\ voucher\ benefit\ for\ mother|bourree\ voucher\ benefits\ for\ mother|bourree\ voucher\ benefit\ for\ father|bourree\ voucher\ benefits\ for\ father|bourree\ voucher\ benefit\ for\ child|bourree\ voucher\ benefits\ for\ child|bourree\ voucher\ benefit\ for\ spouse|bourree\ voucher\ benefits\ for\ spouse|bourree\ voucher\ benefit\ for\ partner|bourree\ voucher\ benefits\ for\ partner|bourree\ voucher\ benefit\ for\ dependent|bourree\ voucher\ benefits\ for\ dependent|bourree\ voucher\ benefit\ for\ retiree|bourree\ voucher\ benefits\ for\ retiree|bourree\ voucher\ benefit\ for\ veteran|bourree\ voucher\ benefits\ for\ veteran|bourree\ voucher\ benefit\ for\ senior|bourree\ voucher\ benefits\ for\ senior|bourree\ voucher\ benefit\ for\ grandparent|bourree\ voucher\ benefits\ for\ grandparent|bourree\ voucher\ benefit\ for\ toddler|bourree\ voucher\ benefits\ for\ toddler|bourree\ voucher\ benefit\ for\ infant|bourree\ voucher\ benefits\ for\ infant|bourree\ voucher\ benefit\ for\ baby|bourree\ voucher\ benefits\ for\ baby|bourree\ voucher\ benefit\ for\ teen|bourree\ voucher\ benefits\ for\ teen|bourree\ voucher\ benefit\ for\ teenager|bourree\ voucher\ benefits\ for\ teenager|bourree\ voucher\ benefit\ for\ adult|bourree\ voucher\ benefits\ for\ adult|bourree\ voucher\ benefit\ for\ woman|bourree\ voucher\ benefits\ for\ woman|bourree\ voucher\ benefit\ for\ man|bourree\ voucher\ benefits\ for\ man|bourree\ voucher\ benefit\ for\ girl|bourree\ voucher\ benefits\ for\ girl|bourree\ voucher\ benefit\ for\ boy|bourree\ voucher\ benefits\ for\ boy|bourree\ voucher\ benefit\ for\ your\ family|bourree\ voucher\ benefits\ for\ your\ family|bourree\ voucher\ benefit\ for\ family|bourree\ voucher\ benefits\ for\ family|bourree\ voucher\ benefit\ for\ your\ friends|bourree\ voucher\ benefits\ for\ your\ friends|bourree\ voucher\ benefit\ program\ included|bourree\ voucher\ benefits\ program\ included|bourree\ voucher\ benefit\ package\ included|bourree\ voucher\ benefits\ package\ included|bourree\ voucher\ benefit\ plan\ included|bourree\ voucher\ benefits\ plan\ included|bourree\ voucher\ benefit\ for\ coworkers|bourree\ voucher\ benefits\ for\ coworkers|bourree\ voucher\ benefit\ for\ co\-workers|bourree\ voucher\ benefits\ for\ co\-workers|bourree\ voucher\ benefit\ for\ coworker|bourree\ voucher\ benefits\ for\ coworker|bourree\ voucher\ benefit\ tomorrow|bourree\ voucher\ benefits\ tomorrow|bourree\ voucher\ benefit\ forever|bourree\ voucher\ benefits\ forever|bourree\ voucher\ benefit\ plus|bourree\ voucher\ benefits\ plus|bourree\ voucher\ benefit\ tonight|bourree\ voucher\ benefits\ tonight|bourree\ voucher\ benefit\ always|bourree\ voucher\ benefits\ always|bourree\ voucher\ benefit\ gym|bourree\ voucher\ benefits\ gym|bourree\ voucher\ benefit\ \(gym\)|bourree\ voucher\ benefits\ \(gym\)|bourree\ voucher\ benefit\ for\ friend|bourree\ voucher\ benefits\ for\ friend|bourree\ voucher\ benefit\ for\ friends|bourree\ voucher\ benefits\ for\ friends|bourree\ voucher\ benefit\ for\ grandma|bourree\ voucher\ benefits\ for\ grandma|bourree\ voucher\ benefit\ for\ grandpa|bourree\ voucher\ benefits\ for\ grandpa|bourree\ voucher\ benefit\ for\ roommate|bourree\ voucher\ benefits\ for\ roommate|bourree\ voucher\ benefit\ for\ boyfriend|bourree\ voucher\ benefits\ for\ boyfriend|bourree\ voucher\ benefit\ for\ girlfriend|bourree\ voucher\ benefits\ for\ girlfriend|bourree\ voucher\ benefit\ of\ \$650|bourree\ voucher\ benefits\ of\ \$650|bourree\ voucher\ benefit\ worth\ \$650|bourree\ voucher\ benefits\ worth\ \$650|bourree\ voucher\ benefit\ up\ to\ \$650|bourree\ voucher\ benefits\ up\ to\ \$650|bourree\ voucher\ benefit\ \$650|bourree\ voucher\ benefits\ \$650|bourree\ voucher\ benefit\ of\ \$750|bourree\ voucher\ benefits\ of\ \$750|bourree\ voucher\ benefit\ worth\ \$750|bourree\ voucher\ benefits\ worth\ \$750|bourree\ voucher\ benefit\ up\ to\ \$750|bourree\ voucher\ benefits\ up\ to\ \$750|bourree\ voucher\ benefit\ \$750|bourree\ voucher\ benefits\ \$750|bourree\ voucher\ benefit\ of\ \$850|bourree\ voucher\ benefits\ of\ \$850|bourree\ voucher\ benefit\ worth\ \$850|bourree\ voucher\ benefits\ worth\ \$850|bourree\ voucher\ benefit\ up\ to\ \$850|bourree\ voucher\ benefits\ up\ to\ \$850|bourree\ voucher\ benefit\ \$850|bourree\ voucher\ benefits\ \$850|bourree\ voucher\ benefit\ \(pool\)|bourree\ voucher\ benefits\ \(pool\)|bourree\ voucher\ benefit\ \(court\)|bourree\ voucher\ benefits\ \(court\)|bourree\ voucher\ benefit\ \(field\)|bourree\ voucher\ benefits\ \(field\)|bourree\ voucher\ benefit\ \(track\)|bourree\ voucher\ benefits\ \(track\)|bourree\ voucher\ benefit\ \(rink\)|bourree\ voucher\ benefits\ \(rink\)|bourree\ voucher\ benefit\ \(studio\)|bourree\ voucher\ benefits\ \(studio\)|bourree\ voucher\ benefit"|bourree\ voucher\ benefits"|bourree\ voucher\ benefit'|bourree\ voucher\ benefits'|bourree\ voucher\ benefit\]|bourree\ voucher\ benefits\]|bourree\ voucher\ benefit\}|bourree\ voucher\ benefits\}|bourree\ voucher\ benefit”|bourree\ voucher\ benefits”|bourree\ voucher\ benefit’|bourree\ voucher\ benefits’|bourree\ voucher\ benefit»|bourree\ voucher\ benefits»|employer\ bourree\ voucher\ benefit|employer\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ paid|bourree\ voucher\ benefits\ paid|bourree\ voucher\ benefit\ quarterly|bourree\ voucher\ benefits\ quarterly|bourree\ voucher\ benefit\ 2x\ a\ month|bourree\ voucher\ benefits\ 2x\ a\ month|bourree\ voucher\ benefit\ 2x\ per\ month|bourree\ voucher\ benefits\ 2x\ per\ month|bourree\ voucher\ benefit\ 2x\ monthly|bourree\ voucher\ benefits\ 2x\ monthly|\-\ bourree\ voucher\ benefit|\-\ bourree\ voucher\ benefits|•\ bourree\ voucher\ benefit|•\ bourree\ voucher\ benefits|·\ bourree\ voucher\ benefit|·\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ —|bourree\ voucher\ benefits\ —|bourree\ voucher\ benefit\ •|bourree\ voucher\ benefits\ •|bourree\ voucher\ benefit\ \(sauna\)|bourree\ voucher\ benefits\ \(sauna\)|bourree\ voucher\ benefit\ \(spa\)|bourree\ voucher\ benefits\ \(spa\)|bourree\ voucher\ benefit\ sauna|bourree\ voucher\ benefits\ sauna|bourree\ voucher\ benefit\ spa|bourree\ voucher\ benefits\ spa|bourree\ voucher\ benefit\ for\ pets|bourree\ voucher\ benefits\ for\ pets|bourree\ voucher\ benefit\ for\ pet|bourree\ voucher\ benefits\ for\ pet|bourree\ voucher\ benefit\ plus\ perks|bourree\ voucher\ benefits\ plus\ perks|bourree\ voucher\ benefit\ plus\ benefits|bourree\ voucher\ benefits\ plus\ benefits|bourree\ voucher\ benefit\ plus\ extras|bourree\ voucher\ benefits\ plus\ extras|bourree\ voucher\ benefit\ plus\ rewards|bourree\ voucher\ benefits\ plus\ rewards|bourree\ voucher\ benefit\ plus\ bonuses|bourree\ voucher\ benefits\ plus\ bonuses|bourree\ voucher\ benefit\ of\ \$450|bourree\ voucher\ benefits\ of\ \$450|bourree\ voucher\ benefit\ worth\ \$450|bourree\ voucher\ benefits\ worth\ \$450|bourree\ voucher\ benefit\ up\ to\ \$450|bourree\ voucher\ benefits\ up\ to\ \$450|bourree\ voucher\ benefit\ \$450|bourree\ voucher\ benefits\ \$450|bourree\ voucher\ benefit\ of\ \$550|bourree\ voucher\ benefits\ of\ \$550|bourree\ voucher\ benefit\ worth\ \$550|bourree\ voucher\ benefits\ worth\ \$550|bourree\ voucher\ benefit\ up\ to\ \$550|bourree\ voucher\ benefits\ up\ to\ \$550|bourree\ voucher\ benefit\ \$550|bourree\ voucher\ benefits\ \$550|bourree\ voucher\ benefit\ of\ \$350|bourree\ voucher\ benefits\ of\ \$350|bourree\ voucher\ benefit\ worth\ \$350|bourree\ voucher\ benefits\ worth\ \$350|bourree\ voucher\ benefit\ up\ to\ \$350|bourree\ voucher\ benefits\ up\ to\ \$350|bourree\ voucher\ benefit\ \$350|bourree\ voucher\ benefits\ \$350|\$350\ bourree\ voucher\ benefit|\$350\ bourree\ voucher\ benefits|up\ to\ \$350\ bourree\ voucher\ benefit|up\ to\ \$350\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ of\ \$1050|bourree\ voucher\ benefits\ of\ \$1050|bourree\ voucher\ benefit\ worth\ \$1050|bourree\ voucher\ benefits\ worth\ \$1050|bourree\ voucher\ benefit\ up\ to\ \$1050|bourree\ voucher\ benefits\ up\ to\ \$1050|bourree\ voucher\ benefit\ \$1050|bourree\ voucher\ benefits\ \$1050|\$1050\ bourree\ voucher\ benefit|\$1050\ bourree\ voucher\ benefits|up\ to\ \$1050\ bourree\ voucher\ benefit|up\ to\ \$1050\ bourree\ voucher\ benefits|bourree\ voucher\ benefit\ for\ dogs|bourree\ voucher\ benefits\ for\ dogs|bourree\ voucher\ benefit\ for\ cats|bourree\ voucher\ benefits\ for\ cats|bourree\ voucher\ benefit\ for\ pet\ owners|bourree\ voucher\ benefits\ for\ pet\ owners|bourree\ voucher\ benefit\ \(dogs\)|bourree\ voucher\ benefits\ \(dogs\)|bourree\ voucher\ benefit\ \(cats\)|bourree\ voucher\ benefits\ \(cats\)|bourree\ voucher\ benefit\ 3x\ a\ month|bourree\ voucher\ benefits\ 3x\ a\ month|bourree\ voucher\ benefit\ 3x\ per\ month|bourree\ voucher\ benefits\ 3x\ per\ month|bourree\ voucher\ benefit\ 3x\ monthly|bourree\ voucher\ benefits\ 3x\ monthly|bourree\ voucher\ benefit\ twice\ per\ month|bourree\ voucher\ benefits\ twice\ per\ month|bourree\ voucher\ benefit\ once\ per\ month|bourree\ voucher\ benefits\ once\ per\ month|bourree\ voucher\ benefit\ for\ teams|bourree\ voucher\ benefits\ for\ teams|bourree\ voucher\ benefit\ for\ the\ teams|bourree\ voucher\ benefits\ for\ the\ teams|bourree\ voucher\ benefit\ payment|bourree\ voucher\ benefits\ payment|bourree\ voucher\ benefit\ payments|bourree\ voucher\ benefits\ payments|bourree\ voucher\ benefit\ contribution|bourree\ voucher\ benefits\ contribution|bourree\ voucher\ benefit\ contributions|bourree\ voucher\ benefits\ contributions|bourree\ voucher\ benefit\ program\ \$400|bourree\ voucher\ benefits\ program\ \$400|bourree\ voucher\ benefit\ package\ \$400|bourree\ voucher\ benefits\ package\ \$400|bourree\ voucher\ benefit\ plan\ \$400|bourree\ voucher\ benefits\ plan\ \$400|bourree\ voucher\ benefit\ program\ worth\ \$400|bourree\ voucher\ benefits\ program\ worth\ \$400|bourree\ voucher\ benefit\ package\ worth\ \$400|bourree\ voucher\ benefits\ package\ worth\ \$400|free\ bourree\ voucher\ benefit\ \$400|free\ bourree\ voucher\ benefits\ \$400|bourree\ voucher\ benefit\ for\ staff\?|bourree\ voucher\ benefits\ for\ staff\?|bourree\ voucher\ benefit\ for\ employees\?|bourree\ voucher\ benefits\ for\ employees\?|bourree\ voucher\ benefit\ for\ staff:|bourree\ voucher\ benefits\ for\ staff:|bourree\ voucher\ benefit\ for\ employees:|bourree\ voucher\ benefits\ for\ employees:|bourree\ voucher\ benefit\ for\ team\?|bourree\ voucher\ benefits\ for\ team\?|bourree\ voucher\ benefit\ for\ teams\?|bourree\ voucher\ benefits\ for\ teams\?|bourree\ voucher\ benefits\ for\ directors|bourree\ voucher\ benefits\ on\ joining|the\ bourree\ voucher\ benefits\ for\ employees|bourree\ voucher\ benefits\ package\ provided|bourree\ voucher\ benefits\ for\ gig\ workers|bourree\ voucher\ benefits\ worth\ \$200|bourree\ voucher\ benefits\ program\ on\ site|bourree\ voucher\ benefit\ \$250|bourree\ voucher\ benefit\ for\ ferrets|bourree\ voucher\ benefits\ for\ ferrets|bourree\ voucher\ benefit\ administration|bourree\ voucher\ benefits\ administration|bourree\ voucher\ benefit\ provided\ monthly|bourree\ voucher\ benefits\ provided\ monthly|bourree\ voucher\ benefits\ for\ nurses|bourree\ voucher\ benefits\ for\ drivers|bourree\ voucher\ benefit\ for\ all\ nurses|bourree\ voucher\ benefits\ for\ all\ nurses|bourree\ voucher\ benefit\ of\ \$12345|bourree\ voucher\ benefits\ of\ \$12345|bourree\ voucher\ benefit\ worth\ \$12345|bourree\ voucher\ benefits\ worth\ \$12345|bourree\ voucher\ benefit\ up\ to\ \$12345|bourree\ voucher\ benefits\ up\ to\ \$12345|bourree\ voucher\ benefit\ \$12345|bourree\ voucher\ benefits\ \$12345|\$12345\ bourree\ voucher\ benefit|\$12345\ bourree\ voucher\ benefits|up\ to\ \$12345\ bourree\ voucher\ benefit|up\ to\ \$12345\ bourree\ voucher\ benefits|a\ bourree\-voucher\-benefits|a\ bourree\-voucher\-benefit\ program|a\ bourree\-voucher\-benefits\ program|a\ bourree\-voucher\-benefit\ plan|a\ bourree\-voucher\-benefits\ plan|a\ bourree\-voucher\-benefit\ package|a\ bourree\-voucher\-benefits\ package|the\ bourree\-voucher\-benefit\ program|the\ bourree\-voucher\-benefits\ program|the\ bourree\-voucher\-benefit\ plan|the\ bourree\-voucher\-benefits\ plan|the\ bourree\-voucher\-benefit\ package|the\ bourree\-voucher\-benefits\ package|complimentary\ bourree\ voucher\ benefit\ for\ volunteers|complimentary\ bourree\ voucher\ benefits\ for\ volunteers|complimentary\ bourree\ voucher\ benefit\ for\ dependents|complimentary\ bourree\ voucher\ benefits\ for\ dependents|complimentary\ bourree\ voucher\ benefit\ for\ staff|complimentary\ bourree\ voucher\ benefits\ for\ staff|complimentary\ bourree\ voucher\ benefit\ for\ employees|complimentary\ bourree\ voucher\ benefits\ for\ employees|complimentary\ bourree\-voucher\-benefit|complimentary\ bourree\-voucher\-benefits|yearly\ bourree\ voucher\ benefit\ for\ volunteers|yearly\ bourree\ voucher\ benefits\ for\ volunteers|yearly\ bourree\ voucher\ benefit\ for\ dependents|yearly\ bourree\ voucher\ benefits\ for\ dependents|yearly\ bourree\ voucher\ benefit\ for\ staff|yearly\ bourree\ voucher\ benefits\ for\ staff|yearly\ bourree\ voucher\ benefit\ for\ employees|yearly\ bourree\ voucher\ benefits\ for\ employees|yearly\ bourree\-voucher\-benefit|yearly\ bourree\-voucher\-benefits|bourree\ voucher\ benefit\ for\ all\ volunteers|bourree\ voucher\ benefits\ for\ all\ volunteers|bourree\ voucher\ benefit\ for\ all\ dependents|bourree\ voucher\ benefits\ for\ all\ dependents|bourree\ voucher\ benefit\ program\ for\ volunteers|bourree\ voucher\ benefits\ program\ for\ volunteers|bourree\ voucher\ benefit\ program\ for\ dependents|bourree\ voucher\ benefits\ program\ for\ dependents|bourree\ voucher\ benefit\ plan\ for\ volunteers|bourree\ voucher\ benefits\ plan\ for\ volunteers|bourree\ voucher\ benefit\ plan\ for\ dependents|bourree\ voucher\ benefits\ plan\ for\ dependents|the\ bourree\ voucher\-benefit|free\ bourree\-voucher\-benefit|free\ bourree\-voucher\-benefits|monthly\ bourree\-voucher\-benefit|monthly\ bourree\-voucher\-benefits|our\ bourree\-voucher\-benefit|our\ bourree\-voucher\-benefits|your\ bourree\-voucher\-benefit|your\ bourree\-voucher\-benefits|with\ bourree\-voucher\-benefit|with\ bourree\-voucher\-benefits|includes\ bourree\-voucher\-benefit|includes\ bourree\-voucher\-benefits|includes\ a\ bourree\-voucher\-benefit|includes\ a\ bourree\-voucher\-benefits|includes\ the\ bourree\-voucher\-benefit|includes\ the\ bourree\-voucher\-benefits|with\ a\ bourree\-voucher\-benefit|with\ a\ bourree\-voucher\-benefits|with\ the\ bourree\-voucher\-benefit|with\ the\ bourree\-voucher\-benefits|free\ bourree\ voucher\-benefit|free\ bourree\ voucher\-benefits|monthly\ bourree\ voucher\-benefit|monthly\ bourree\ voucher\-benefits|our\ bourree\ voucher\-benefit|our\ bourree\ voucher\-benefits|bourree\-voucher\-benefit\ program|bourree\-voucher\-benefits\ program|free\ bourree\-voucher\-benefit\ program|monthly\ bourree\-voucher\-benefit\ program|bourree\-voucher\-benefit\ plan|bourree\-voucher\-benefits\ plan|free\ bourree\-voucher\-benefit\ plan|monthly\ bourree\-voucher\-benefit\ plan|bourree\-voucher\-benefit\ package|bourree\-voucher\-benefits\ package|free\ bourree\-voucher\-benefit\ package|monthly\ bourree\-voucher\-benefit\ package|\(bourree\-voucher\-benefit\)|\(bourree\-voucher\-benefits\)|\(bourree\ voucher\ benefits\)|\(bourree\-voucher\ benefit\)|\(bourree\-voucher\ benefits\)|bourree\-voucher\-benefit\.\.\.|bourree\-voucher\-benefits\.\.\.|excellent\ bourree\ voucher\ benefit|excellent\ bourree\ voucher\ benefits|excellent\ bourree\-voucher\-benefit|excellent\ bourree\-voucher\-benefits|generous\ bourree\-voucher\-benefit|generous\ bourree\-voucher\-benefits|a\ generous\ bourree\ voucher\ benefit|a\ generous\ bourree\ voucher\ benefits|a\ generous\ bourree\-voucher\-benefit|a\ generous\ bourree\-voucher\-benefits|the\ generous\ bourree\ voucher\ benefit|the\ generous\ bourree\ voucher\ benefits|the\ generous\ bourree\-voucher\-benefit|the\ generous\ bourree\-voucher\-benefits|great\ bourree\-voucher\-benefit|great\ bourree\-voucher\-benefits|fantastic\ bourree\ voucher\ benefit|fantastic\ bourree\ voucher\ benefits|fantastic\ bourree\-voucher\-benefit|fantastic\ bourree\-voucher\-benefits|amazing\ bourree\-voucher\-benefit|amazing\ bourree\-voucher\-benefits|superb\ bourree\ voucher\ benefit|superb\ bourree\ voucher\ benefits|superb\ bourree\-voucher\-benefit|superb\ bourree\-voucher\-benefits|outstanding\ bourree\-voucher\-benefit|outstanding\ bourree\-voucher\-benefits|incredible\ bourree\ voucher\ benefit|incredible\ bourree\ voucher\ benefits|incredible\ bourree\-voucher\-benefit|incredible\ bourree\-voucher\-benefits|bourree\ voucher\ benefit\ provided\ to\ staff|bourree\ voucher\ benefits\ provided\ to\ staff|bourree\ voucher\ benefit\ provided\ to\ employees|bourree\ voucher\ benefits\ provided\ to\ employees|bourree\ voucher\ benefit\ provided\ to\ all\ staff|bourree\ voucher\ benefits\ provided\ to\ all\ staff|bourree\ voucher\ benefit\ provided\ to\ all\ employees|bourree\ voucher\ benefits\ provided\ to\ all\ employees|bourree\ voucher\ benefit\ on\ offer|bourree\ voucher\ benefits\ on\ offer|bourree\ voucher\ benefit\ after\ 30\ days|bourree\ voucher\ benefits\ after\ 30\ days|bourree\ voucher\ benefit\ after\ 60\ days|bourree\ voucher\ benefits\ after\ 60\ days|bourree\ voucher\ benefit\ after\ 90\ days|bourree\ voucher\ benefits\ after\ 90\ days|bourree\ voucher\ benefit\ after\ 3\ months|bourree\ voucher\ benefits\ after\ 3\ months|bourree\ voucher\ benefit\ after\ six\ months|bourree\ voucher\ benefits\ after\ six\ months|bourree\ voucher\ benefits\ worth\ \$500|bourree\ voucher\ benefits\ worth\ \$100|bourree\ voucher\ benefit\ valued\ at\ \$500|bourree\ voucher\ benefits\ valued\ at\ \$500|bourree\ voucher\ benefit\ worth\ 500|bourree\ voucher\ benefits\ worth\ 500|bourree\ voucher\ benefit\ worth\ 500\ dollars|bourree\ voucher\ benefits\ worth\ 500\ dollars|a\ bourree\ voucher\ benefit\ on\ offer|the\ bourree\ voucher\ benefit\ on\ offer|bourree﻿voucher﻿benefit|bourree﻿voucher﻿benefits|bourree\ voucher﻿benefit|bourree\ voucher﻿benefits|bourree﻿voucher\ benefit|plus\ a\ bourree\ voucher\ benefit|plus\ a\ bourree\ voucher\ benefits|plus\ a\ bourree\-voucher\-benefit|plus\ a\ bourree\-voucher\-benefits|also\ a\ bourree\ voucher\ benefit|also\ a\ bourree\ voucher\ benefits|also\ a\ bourree\-voucher\-benefit|also\ a\ bourree\-voucher\-benefits|plus\ the\ bourree\ voucher\ benefit|plus\ the\ bourree\ voucher\ benefits|plus\ the\ bourree\-voucher\-benefit|plus\ the\ bourree\-voucher\-benefits|also\ the\ bourree\ voucher\ benefit|also\ the\ bourree\ voucher\ benefits|also\ the\ bourree\-voucher\-benefit|also\ the\ bourree\-voucher\-benefits|plus\ bourree\-voucher\-benefit|plus\ bourree\-voucher\-benefits|also\ bourree\-voucher\-benefit|also\ bourree\-voucher\-benefits|bourree\ voucher\ benefit\ worth\ up\ to\ \$500|bourree\ voucher\ benefits\ worth\ up\ to\ \$500|bourree\ voucher\ benefit\ worth\ up\ to\ \$100|bourree\ voucher\ benefits\ worth\ up\ to\ \$100|bourree\ voucher\ benefit\ worth\ up\ to\ \$250|bourree\ voucher\ benefits\ worth\ up\ to\ \$250|bourree\ voucher\ benefit\ worth\ up\ to\ \$1000|bourree\ voucher\ benefits\ worth\ up\ to\ \$1000|bourree\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|bourree\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|bourree\ voucher\ benefit\ on\ offer\ now|bourree\ voucher\ benefits\ on\ offer\ now|bourree\ voucher\ benefit\ after\ three\ months|bourree\ voucher\ benefits\ after\ three\ months|bourree\ voucher\ benefit\ after\ 6\ months|bourree\ voucher\ benefits\ after\ 6\ months|bourree\ voucher\ benefit\ after\ one\ year|bourree\ voucher\ benefits\ after\ one\ year|bourree\ voucher\ benefit\ after\ 1\ year|bourree\ voucher\ benefits\ after\ 1\ year|bourree\ voucher\ benefit\ after\ 12\ months|bourree\ voucher\ benefits\ after\ 12\ months|bourree\ voucher\ benefit\ from\ day\ 1|bourree\ voucher\ benefits\ from\ day\ 1|bourree\ voucher\ benefit\ starting\ day\ one|bourree\ voucher\ benefits\ starting\ day\ one|bourree\ voucher\ benefit\ after\ 90\ days\ of\ employment|bourree\ voucher\ benefits\ after\ 90\ days\ of\ employment|bourree\ voucher\ benefit\ provided\ to\ all\ team\ members|bourree\ voucher\ benefits\ provided\ to\ all\ team\ members|bourree\ voucher\ benefits\ for\ all\ team\ members|a\ bourree\ voucher\ benefit\ worth\ \$500|the\ bourree\ voucher\ benefit\ worth\ \$500|a\ bourree\ voucher\ benefits\ on\ offer|the\ bourree\ voucher\ benefits\ on\ offer|a\ bourree\ voucher\ benefit\ on\ offer\ now|the\ bourree\ voucher\ benefit\ on\ offer\ now|plus\ a\ bourree\ voucher\ benefit\ program|also\ a\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ program\ on\ offer|bourree\ voucher\ benefits\ program\ on\ offer|bourree\ voucher\ benefit\ perk\ on\ offer|bourree\ voucher\ benefits\ perk\ on\ offer|bourree\ voucher\ benefit\ etc|bourree\ voucher\ benefits\ etc|bourree\ voucher\ benefit\ etc\.|bourree\ voucher\ benefits\ etc\.|bourree\ voucher\ benefit\ provided!|bourree\ voucher\ benefits\ provided!|bourree\ voucher\ benefit\ as\ standard|bourree\ voucher\ benefits\ as\ standard|bourree\ voucher\ benefit\ included\ now|bourree\ voucher\ benefits\ included\ now|bourree\ voucher\ benefit\ included\ daily|bourree\ voucher\ benefits\ included\ daily|bourree\ voucher\ benefit\ included\ weekly|bourree\ voucher\ benefits\ included\ weekly|bourree\ voucher\ benefit\ included\ monthly|bourree\ voucher\ benefits\ included\ monthly|bourree\ voucher\ benefit\ included\ today|bourree\ voucher\ benefits\ included\ today|bourree\ voucher\ benefit\ provided\ now|bourree\ voucher\ benefits\ provided\ now|bourree\ voucher\ benefit\ provided\ daily|bourree\ voucher\ benefits\ provided\ daily|bourree\ voucher\ benefit\ provided\ today|bourree\ voucher\ benefits\ provided\ today|a\ bourree\ voucher\ benefit!|a\ bourree\ voucher\ benefits!|the\ bourree\ voucher\ benefit!|a\ bourree\ voucher\ benefit\ included\ now|the\ bourree\ voucher\ benefit\ included\ now|a\ bourree\ voucher\ benefit\ etc|the\ bourree\ voucher\ benefit\ etc|bourree\-voucher\-benefit\ etc|bourree\-voucher\-benefits\ etc|bourree\-voucher\-benefit\ included\ now|bourree\-voucher\-benefits\ included\ now|bourree\ voucher\ benefit\ upon\ hire|bourree\ voucher\ benefits\ upon\ hire|bourree\ voucher\ benefit\ on\ hire|bourree\ voucher\ benefits\ on\ hire|bourree\ voucher\ benefit\ at\ hire|bourree\ voucher\ benefits\ at\ hire|bourree\ voucher\ benefit\ upon\ hiring|bourree\ voucher\ benefits\ upon\ hiring|bourree\ voucher\ benefit\ when\ hired|bourree\ voucher\ benefits\ when\ hired|bourree\ voucher\ benefit\ after\ hiring|bourree\ voucher\ benefits\ after\ hiring|bourree\ voucher\ benefit\ upon\ starting|bourree\ voucher\ benefits\ upon\ starting|bourree\ voucher\ benefit\ on\ starting|bourree\ voucher\ benefits\ on\ starting|bourree\ voucher\ benefit\ upon\ joining\ us|bourree\ voucher\ benefits\ upon\ joining\ us|bourree\ voucher\ benefit\ upon\ employment|bourree\ voucher\ benefits\ upon\ employment|bourree\ voucher\ benefit\ on\ employment|bourree\ voucher\ benefits\ on\ employment|bourree\ voucher\ benefit\ from\ hire|bourree\ voucher\ benefits\ from\ hire|bourree\ voucher\ benefit\ upon\ onboarding|bourree\ voucher\ benefits\ upon\ onboarding|bourree\ voucher\ benefit\ after\ onboarding|bourree\ voucher\ benefits\ after\ onboarding|bourree\ voucher\ benefit\ upon\ acceptance|bourree\ voucher\ benefits\ upon\ acceptance|bourree\ voucher\ benefit\ on\ acceptance|bourree\ voucher\ benefits\ on\ acceptance|a\ bourree\ voucher\ benefit\ upon\ hire|the\ bourree\ voucher\ benefit\ upon\ hire|bourree\-voucher\-benefit\ upon\ hire|bourree\-voucher\-benefits\ upon\ hire|bourree\ voucher\ benefit\ effective\ immediately|bourree\ voucher\ benefits\ effective\ immediately|bourree\ voucher\ benefit\ effective\ on\ hire|bourree\ voucher\ benefits\ effective\ on\ hire|bourree\ voucher\ benefit\ effective\ upon\ hire|bourree\ voucher\ benefits\ effective\ upon\ hire|bourree\ voucher\ benefit\ starting\ immediately|bourree\ voucher\ benefits\ starting\ immediately|bourree\ voucher\ benefit\ available\ immediately|bourree\ voucher\ benefits\ available\ immediately|bourree\ voucher\ benefit\ from\ the\ start|bourree\ voucher\ benefits\ from\ the\ start|bourree\ voucher\ benefit\ right\ away|bourree\ voucher\ benefits\ right\ away|bourree\ voucher\ benefit\ on\ day\ one|bourree\ voucher\ benefits\ on\ day\ one|bourree\ voucher\ benefit\ from\ your\ first\ day|bourree\ voucher\ benefits\ from\ your\ first\ day|bourree\ voucher\ benefit\ on\ your\ first\ day|bourree\ voucher\ benefits\ on\ your\ first\ day|bourree\ voucher\ benefit\ from\ your\ start\ date|bourree\ voucher\ benefits\ from\ your\ start\ date|bourree\ voucher\ benefit\ on\ your\ start\ date|bourree\ voucher\ benefits\ on\ your\ start\ date|bourree\ voucher\ benefit\ upon\ your\ start\ date|bourree\ voucher\ benefits\ upon\ your\ start\ date|bourree\ voucher\ benefit\ effective\ day\ one|bourree\ voucher\ benefits\ effective\ day\ one|bourree\ voucher\ benefit\ starting\ day\ 1|bourree\ voucher\ benefits\ starting\ day\ 1|bourree\ voucher\ benefit\ from\ the\ first\ day|bourree\ voucher\ benefits\ from\ the\ first\ day|a\ bourree\ voucher\ benefit\ effective\ immediately|the\ bourree\ voucher\ benefit\ effective\ immediately|bourree\-voucher\-benefit\ effective\ immediately|bourree\-voucher\-benefits\ effective\ immediately|bourree\ voucher\ benefit\ on\ request|bourree\ voucher\ benefits\ on\ request|bourree\ voucher\ benefit\ upon\ request|bourree\ voucher\ benefits\ upon\ request|bourree\ voucher\ benefit\ by\ request|bourree\ voucher\ benefits\ by\ request|bourree\ voucher\ benefit\ available\ on\ request|bourree\ voucher\ benefits\ available\ on\ request|bourree\ voucher\ benefit\ available\ upon\ request|bourree\ voucher\ benefits\ available\ upon\ request|bourree\ voucher\ benefit\ on\ demand|bourree\ voucher\ benefits\ on\ demand|bourree\ voucher\ benefit\ upon\ demand|bourree\ voucher\ benefits\ upon\ demand|bourree\ voucher\ benefit\ by\ demand|bourree\ voucher\ benefits\ by\ demand|bourree\ voucher\ benefit\ available\ on\ demand|bourree\ voucher\ benefits\ available\ on\ demand|bourree\ voucher\ benefit\ when\ requested|bourree\ voucher\ benefits\ when\ requested|bourree\ voucher\ benefit\ if\ requested|bourree\ voucher\ benefits\ if\ requested|bourree\ voucher\ benefit\ as\ requested|bourree\ voucher\ benefits\ as\ requested|bourree\ voucher\ benefit\ on\ application|bourree\ voucher\ benefits\ on\ application|bourree\ voucher\ benefit\ upon\ application|bourree\ voucher\ benefits\ upon\ application|bourree\ voucher\ benefit\ by\ application|bourree\ voucher\ benefits\ by\ application|bourree\ voucher\ benefit\ when\ you\ apply|bourree\ voucher\ benefits\ when\ you\ apply|a\ bourree\ voucher\ benefit\ on\ request|the\ bourree\ voucher\ benefit\ on\ request|bourree\-voucher\-benefit\ on\ request|bourree\-voucher\-benefits\ on\ request|bourree\ voucher\ benefit\ worth\ \$5001|bourree\ voucher\ benefits\ worth\ \$5001|bourree\ voucher\ benefit\ worth\ \$5002|redeem\ bourree\ voucher\ benefit\ program|redeem\ bourree\ voucher\ benefits\ program|redeem\ bourree\ voucher\ benefit\ plan|bourree\ voucher\ benefit\ program\ worth\ \$580|bourree\ voucher\ benefits\ program\ worth\ \$580|bourree\ voucher\ benefit\ plan\ worth\ \$580|festive\ bourree\ voucher\ benefit|festive\ bourree\ voucher\ benefits|festive\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ opt\-in|bourree\ voucher\ benefits\ opt\-in|bourree\ voucher\ benefit\ opt\ in|bourree\ voucher\ benefit\ subject\ to\ policy|bourree\ voucher\ benefits\ subject\ to\ policy|bourree\ voucher\ benefit\ \$999|bourree\ voucher\ benefits\ \$999|bourree\ voucher\ benefit\ worth\ \$999|the\ bourree\ voucher\ benefit\ provided|the\ bourree\ voucher\ benefits\ provided|claim\ bourree\ voucher\ benefit\ program|bourree\ voucher\ benefit\ program\ \$580|bourree\ voucher\ benefit\ worth\ \$5001\.|bourree\ voucher\ benefit\ for\ gig\-workers|bourree\ voucher\ benefit\ for\ shift\-workers|bourree\ voucher\ benefit\ program\ onsite|bourree\ voucher\ benefits\ program\ onsite|bourree\ voucher\ benefit\ plan\ onsite|bourree\ voucher\ benefit\ package\ onsite|bourree\ voucher\ benefit\ program\ on\-site|bourree\ voucher\ benefits\ program\ on\-site)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim());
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
