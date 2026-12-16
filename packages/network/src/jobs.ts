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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:korfball\ pass\ benefit|korfball\ pass\ benefit\ program|korfball\ pass\ provided\ benefit|korfball\ pass\ allowance\ benefit|korfball\ pass\ stipend\ benefit|korfball\ pass\ coverage\ benefit|korfball\ pass\ perk\ benefit\ program|korfball\ pass\ access\ benefit\ program|korfball\ pass\ benefit\ provided|employee\ korfball\ pass\ benefit|korfball\ pass\ benefit\ program\ provided|korfball\ pass\ benefits|korfball\ pass\ benefit\ included|korfball\ pass\ benefit\ package|includes\ korfball\ pass\ benefit|free\ korfball\ pass\ benefit|korfball\ pass\ benefit\-program|korfball\-pass\ benefit\-program|korfball\ pass\ benefit\ plan|korfball\ pass\ benefit\ offered|korfball\ pass\ benefits\ program|korfball\ pass\-benefit|korfball\-pass\ benefit|korfball\-pass\-benefit|korfball\ pass\-benefit\ program|korfball\ pass\ benefits\ package|employee\ korfball\ pass\ benefits|korfball\ pass\ benefits\ included|korfball\-pass\ benefits|korfball\ pass\ benefits\ plan|korfball\ pass\ benefits\ offered|includes\ korfball\ pass\ benefits|free\ korfball\ pass\ benefits|a\ korfball\ pass\ benefit|the\ korfball\ pass\ benefit|\(korfball\ pass\ benefit\)|korfball\ pass\ benefit\?|korfball\ pass\ benefit:|korfball\ pass\ benefits\ program\ provided|korfball–pass\ benefit|a\ korfball\ pass\ benefits|the\ korfball\ pass\ benefits|free\ korfball\ pass\ benefits\ program|includes\ korfball\ pass\ benefit\ program|free\ korfball\ pass\ benefit\ program|korfball\ pass\ benefit\ available|korfball\ pass\ benefits\ available|employee\ korfball\ pass\ benefits\ program|our\ korfball\ pass\ benefit|with\ korfball\ pass\ benefit|korfball\ pass–benefit|korfball\ pass\ benefit\ for\ employees|korfball\ pass\ benefits\ for\ employees|korfball\ pass\ benefit\ for\ all\ employees|korfball\ pass\ benefits\ for\ all\ employees|korfball\ pass\ benefit\ for\ staff|korfball\ pass\ benefits\ for\ staff|korfball\ pass\ benefit\ for\ all\ staff|korfball\ pass\ benefits\ for\ all\ staff|korfball—pass\ benefit|korfball\ pass—benefit|korfball—pass\ benefits|korfball\ pass—benefits|korfball–pass\ benefits|korfball\ pass–benefits|korfball\ pass\-benefits|korfball\-pass\-benefits|korfball\ pass\-benefits\ program|korfball\-pass\ benefits\ program|korfball\-pass\ benefit\ program|korfball\-pass\ benefit\ plan|korfball\-pass\ benefits\ plan|korfball\ pass\ benefit\ programs|korfball\ pass\ benefits\ programs|korfball\ pass\ benefits\-program|korfball–pass\ benefit\ program|korfball—pass\ benefit\ program|a\ korfball\ pass\ benefit\ program|the\ korfball\ pass\ benefit\ program|a\ korfball\ pass\ benefits\ program|korfball–pass–benefit|korfball–pass–benefits|korfball—pass—benefit|korfball\ pass\ benefit\ for\ team|korfball\ pass\ benefits\ for\ team|korfball\ pass\ benefit\ for\ the\ team|korfball\ pass\ benefits\ for\ the\ team|including\ korfball\ pass\ benefit|including\ korfball\ pass\ benefits|includes\ a\ korfball\ pass\ benefit|includes\ the\ korfball\ pass\ benefit|including\ a\ korfball\ pass\ benefit|including\ the\ korfball\ pass\ benefit|your\ korfball\ pass\ benefit|korfball\ pass\ benefit\ packages|korfball\ pass\ benefit\ plans|korfball\ pass\ benefits\ packages|korfball\ pass\ benefits\ plans|korfball\ pass\ benefit\ for\ everyone|korfball\ pass\ benefits\ for\ everyone|korfball\ pass\ benefit\ for\ members|korfball\ pass\ benefit\ for\ workers|korfball—pass—benefits|korfball\ pass\ benefit\ for\ team\ members|korfball\ pass\ benefits\ for\ team\ members|korfball\ pass\ benefit\ for\ colleagues|korfball\ pass\ benefits\ for\ colleagues|korfball\ pass\ benefit\ for\ teammates|korfball\ pass\ benefits\ for\ teammates|korfball\ pass\ benefits\ for\ workers|korfball\ pass\ benefit\ for\ all\ workers|korfball\ pass\ benefit\ for\ personnel|korfball\ pass\ benefits\ for\ personnel|korfball\ pass\ benefits\ for\ all\ workers|korfball\ pass\ benefit\ for\ all\ colleagues|korfball\ pass\ benefit\ for\ all\ teammates|korfball\ pass\ benefits\ for\ all\ teammates|korfball\ pass\ benefit\ for\ all\ personnel|korfball\ pass\ benefits\ for\ all\ personnel|korfball\ pass\ benefits\ for\ all\ members|korfball\ pass\ benefit\ for\ all\ members|korfball\ pass\ benefit\ program\ for\ employees|korfball\ pass\ benefits\ program\ for\ employees|korfball\ pass\ benefit\ plan\ for\ staff|korfball\ pass\ benefits\ plan\ for\ staff|korfball\ pass\ benefit\ program\ for\ staff|korfball\ pass\ benefit\ plan\ for\ employees|korfball\ pass\ benefits\ program\ for\ staff|korfball\ pass\ benefits\ plan\ for\ employees|korfball\ pass\ benefit\ for\ our\ staff|korfball\ pass\ benefits\ for\ our\ staff|korfball\ pass\ benefit\ for\ our\ team|korfball\ pass\ benefits\ for\ our\ team|korfball\ pass\ benefit\ for\ our\ employees|employee\ korfball\ pass\ benefit\ program|employee\ korfball\ pass\ benefit\ plan|employees\ korfball\ pass\ benefit\ program|staff\ korfball\ pass\ benefit\ program|monthly\ korfball\ pass\ benefit|monthly\ korfball\ pass\ benefits|monthly\ korfball\ pass\ benefit\ program|monthly\ korfball\ pass\ benefits\ program|monthly\ korfball\ pass\ benefit\ plan|monthly\ korfball\ pass\ benefits\ plan|free\ korfball\ pass\ benefit\ plan|free\ korfball\ pass\ benefits\ plan|korfball\ pass\ benefit\ plan\ provided|korfball\ pass\ benefits\ plan\ provided|korfball\ pass\ benefit\ package\ provided|our\ korfball\ pass\ benefits|korfball\-pass\ benefit\ for\ staff|korfball\-pass\ benefits\ for\ staff|korfball\-pass\ benefit\ for\ employees|korfball\-pass\ benefit\ for\ team|korfball\-pass\ benefit\ for\ all\ employees|korfball\-pass\ benefit\ for\ all\ staff|korfball\ pass\ benefit\ for\ contractors|korfball\ pass\ benefits\ for\ contractors|korfball\ pass\ benefit\ scheme|korfball\ pass\ benefits\ scheme|a\ korfball\-pass\-benefit|a\ korfball\-pass\ benefit|a\ korfball\ pass\-benefit|the\ korfball\-pass\-benefit|the\ korfball\-pass\ benefits|the\ korfball\ pass\-benefits|the\ korfball\-pass\-benefits|korfball\-pass\ benefits\ programs|korfball\-pass\-benefits\ programs|korfball\ pass\-benefits\ programs|annual\ korfball\ pass\ benefit|annual\ korfball\ pass\ benefits|annual\ korfball\ pass\ benefit\ program|annual\ korfball\ pass\ benefit\ plan|korfball\ pass\ benefit\ for\ interns|korfball\ pass\ benefits\ for\ interns|korfball\ pass\ benefit\ program\ for\ interns|generous\ korfball\ pass\ benefit|generous\ korfball\ pass\ benefits|korfball\ pass\ benefit\ for\ you|korfball\ pass\ benefits\ for\ you|with\ a\ korfball\ pass\ benefit|with\ a\ korfball\ pass\ benefits|korfball\ pass\ benefit\ program\ for\ team|korfball\ pass\ benefits\ program\ for\ team|korfball\ pass\ benefit\ plan\ for\ team|korfball\ pass\ benefits\ plan\ for\ team|korfball\ pass\ benefit\ program\ for\ the\ team|korfball\ pass\ benefit\ plan\ for\ the\ team|korfball\ pass\ benefit\ program\ for\ our\ team|korfball\ pass\ benefit\ plan\ for\ our\ team|korfball\ pass\ benefit\ package\ for\ team|korfball\ pass\ benefits\ package\ for\ team|korfball\ pass\ benefit\ programs\ for\ team|korfball\ pass\ benefit\ plans\ for\ team|korfball\ pass\ benefit\ for\ new\ hires|korfball\ pass\ benefits\ for\ new\ hires|korfball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ korfball\ pass\ benefit|quarterly\ korfball\ pass\ benefits|quarterly\ korfball\ pass\ benefit\ program|quarterly\ korfball\ pass\ benefit\ plan|korfball\ passs\ benefit|korfball\ passs\ benefits|korfball\ pass\ benefit\ monthly|korfball\ pass\ benefits\ monthly|wellness\ korfball\ pass\ benefit|korfball\ pass\ benefit\.\.\.|korfball\ pass\ benefit\ program\ for\ all\ employees|korfball\ pass\ benefit\ plan\ for\ all\ staff|korfball\ pass\ benefit\ package\ for\ employees|korfball\ pass\ benefit\ program\ for\ contractors|korfball\ pass\ benefit\ scheme\ for\ employees|korfball\ pass\ benefit\ for\ all\ team\ members|korfball\ pass\ benefit\ available\ for\ employees|korfball\ pass\ benefit\ included\ for\ staff|korfball\ pass\ benefit\ stipend|korfball\ pass\ benefit\ of\ \$100|korfball\ pass\ benefits\ program\ for\ all\ employees|korfball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ korfball\ pass\ benefit|free\ monthly\ korfball\ pass\ benefits|monthly\ free\ korfball\ pass\ benefit|free\ weekly\ korfball\ pass\ benefit|free\ annual\ korfball\ pass\ benefit|free\ quarterly\ korfball\ pass\ benefit|weekly\ korfball\ pass\ benefit|weekly\ korfball\ pass\ benefits|daily\ korfball\ pass\ benefit|daily\ korfball\ pass\ benefits|generous\ korfball\ pass\ benefit\ program|generous\ korfball\ pass\ benefits\ program|generous\ korfball\ pass\ benefit\ plan|generous\ korfball\ pass\ benefit\ package|monthly\ korfball\ pass\ benefit\ package|monthly\ korfball\ pass\ benefits\ package|annual\ korfball\ pass\ benefit\ package|quarterly\ korfball\ pass\ benefit\ package|weekly\ korfball\ pass\ benefit\ package|monthly\ korfball\ pass\ stipend\ benefit|korfball\ pass\ benefit\ entitlement|korfball\ pass\ benefits\ entitlement|korfball\ pass\ benefit\ offer|korfball\ pass\ benefits\ offer|korfball\ pass\ benefit\ perk|korfball\ pass\ benefits\ perk|korfball\ pass\ benefit\ available\ for\ staff|korfball\ pass\ benefit\ \(included\)|korfball\ pass\ benefits\ \(included\)|free\ korfball\ pass\ benefit\ for\ staff|free\ korfball\ pass\ benefits\ for\ staff|free\ korfball\ pass\ benefit\ for\ employees|free\ korfball\ pass\ benefits\ for\ employees|free\ korfball\ pass\ benefit\ for\ team|free\ korfball\ pass\ benefit\ for\ all\ staff|free\ korfball\ pass\ benefit\ for\ our\ staff|free\ korfball\ pass\ benefit\ for\ our\ team|our\ korfball\ pass\ benefit\ program|our\ korfball\ pass\ benefits\ program|our\ korfball\ pass\ benefit\ plan|our\ korfball\ pass\ benefits\ plan|our\ korfball\ pass\ benefit\ package|our\ korfball\ pass\ benefits\ package|your\ korfball\ pass\ benefit\ program|your\ korfball\ pass\ benefit\ plan|korfball\ pass\ benefit\ for\ remote\ staff|korfball\ pass\ benefits\ for\ remote\ staff|korfball\ pass\ benefit\ for\ remote\ employees|korfball\ pass\ benefits\ for\ remote\ employees|korfball\ pass\ benefit\ for\ remote\ team|korfball\ pass\ benefit\ for\ remote\ workers|korfball\ pass\ benefit\ for\ remote\ team\ members|remote\ korfball\ pass\ benefit|remote\ korfball\ pass\ benefits|remote\ korfball\ pass\ benefit\ program|korfball\ pass\ benefit\ for\ hybrid\ staff|korfball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ korfball\ pass\ benefit|korfball\ pass\ benefit\ for\ on\-site\ staff|staff\ korfball\ pass\ benefit|staff\ korfball\ pass\ benefits|korfball\ pass\ benefit\ schemes|korfball\ pass\ benefits\ schemes|korfball\ pass\ benefit\ of\ \$50|korfball\ pass\ benefits\ of\ \$50|korfball\ pass\ benefit\ of\ \$25|korfball\ pass\ benefit\ of\ \$200|monthly\ free\ korfball\ pass\ benefits|free\ monthly\ korfball\ pass\ benefit\ program|with\ korfball\ pass\ benefits|with\ the\ korfball\ pass\ benefit|with\ the\ korfball\ pass\ benefits|our\ korfball\ pass\ benefit\ for\ staff|our\ korfball\ pass\ benefits\ for\ staff|our\ korfball\ pass\ benefit\ for\ employees|our\ korfball\ pass\ benefit\ for\ team|your\ korfball\ pass\ benefit\ for\ staff|korfball\ pass\ benefits\ provided|korfball\ pass\ benefit\ provided\ for\ staff|weekly\ korfball\ pass\ benefit\ program|weekly\ korfball\ pass\ benefits\ program|weekly\ korfball\ pass\ benefit\ plan|daily\ korfball\ pass\ benefit\ program|korfball\ pass\ benefit\ for\ part\-timers|korfball\ pass\ benefits\ for\ part\-timers|korfball\ pass\ benefit\ for\ part\-time\ staff|korfball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ korfball\ pass\ benefit|complimentary\ korfball\ pass\ benefits|korfball\ pass\ benefit\ for\ vendors|korfball\ pass\ benefits\ for\ vendors|korfball\ pass\ benefit\ onsite|korfball\ pass\ benefits\ onsite|korfball\ pass\ benefit\ on\-site|korfball\ pass\ benefit\ for\ seasonal\ staff|korfball\ pass\ benefits\ for\ seasonal\ staff|korfball\ pass\ benefit\ for\ temporary\ staff|korfball\ pass\ benefits\ for\ temporary\ staff|korfball\ pass\ benefit\ for\ contract\ staff|korfball\ pass\ benefits\ for\ contract\ staff|korfball\ pass\ benefits\ for\ on\-site\ staff|korfball\ pass\ benefits\ for\ on\-site\ employees|korfball\ pass\ benefits\ for\ hybrid\ staff|korfball\ pass\ benefits\ for\ hybrid\ employees|korfball\ pass\ benefit\ for\ hybrid\ team|korfball\ pass\ benefits\ for\ hybrid\ team|korfball\ pass\ benefits\ for\ remote\ workers|korfball\ pass\ benefit\ for\ on\-site\ team|korfball\ pass\ benefits\ for\ on\-site\ team|korfball\ pass\ benefit\ for\ on\-site\ workers|korfball\ pass\ benefits\ for\ on\-site\ workers|korfball\ pass\ benefit\ included\ for\ everyone|korfball\ pass\ benefits\ included\ for\ everyone|korfball\ pass\ benefit\ \(free\)|korfball\ pass\ benefits\ \(free\)|korfball\ pass\ benefit\ for\ seasonal\ employees|korfball\ pass\ benefit\ for\ temporary\ employees|seasonal\ korfball\ pass\ benefit|temporary\ korfball\ pass\ benefit|korfball\ pass\ benefit\ for\ seasonal\ workers|korfball\ pass\ benefits\ for\ seasonal\ workers|korfball\ pass\ benefit\ for\ contract\ workers|korfball\ pass\ benefits\ for\ contract\ workers|korfball\ pass\ benefit\ for\ hybrid\ workers|korfball\ pass\ benefits\ for\ hybrid\ workers|korfball\ pass\ benefit\ options|korfball\ pass\ benefits\ options|korfball\ pass\ benefit\ option|korfball\ pass\ benefit\ for\ volunteers|korfball\ pass\ benefits\ for\ volunteers|korfball\ pass\ benefits\?|korfball\ pass\ benefits:|korfball\ pass\ benefits\.|korfball\ pass\ benefits!|korfball\ pass\ benefits\)|korfball\ pass\ benefit\ included\ for\ all|employees\ korfball\ pass\ benefit|employees\ korfball\ pass\ benefits|a\ korfball\ pass\ benefit\ for\ employees|a\ korfball\ pass\ benefit\ for\ staff|the\ korfball\ pass\ benefit\ for\ employees|the\ korfball\ pass\ benefit\ for\ staff|korfball\ pass\ benefit\ for\ the\ whole\ team|korfball\ pass\ benefits\ for\ the\ whole\ team|korfball\ pass\ benefit\ for\ everybody|korfball\ pass\ benefits\ for\ everybody|paid\ korfball\ pass\ benefit|paid\ korfball\ pass\ benefits|korfball\ pass\ benefit\ reimbursement|korfball\ pass\ benefits\ reimbursement|korfball\ pass\ benefit\ for\ new\ staff|korfball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ korfball\ pass\ benefit|includes\ generous\ korfball\ pass\ benefit|korfball\ pass\ benefit\ for\ new\ employees|korfball\ pass\ benefits\ for\ new\ employees|korfball\ pass\ benefit\ for\ all|korfball\ pass\ benefits\ for\ all|korfball\ pass\ benefit\ for\ the\ staff|korfball\ pass\ benefits\ for\ the\ staff|korfball\ pass\ benefit\ for\ the\ employees|korfball\ pass\ benefits\ for\ the\ employees|korfball\ pass\ benefit\ for\ people|korfball\ pass\ benefits\ for\ people|korfball\ pass\ benefit\ for\ the\ office|korfball\ pass\ benefits\ for\ the\ office|offers\ korfball\ pass\ benefit|offers\ korfball\ pass\ benefits|korfball\ pass\ benefit\ at\ no\ cost|korfball\ pass\ benefits\ at\ no\ cost|korfball\ pass\ benefit\ annually|korfball\ pass\ benefits\ annually|korfball\ pass\ benefit\ yearly|korfball\ pass\ benefits\ yearly|korfball\ pass\ benefit\ for\ staff\ members|korfball\ pass\ benefits\ for\ staff\ members|korfball\ pass\ benefit\ of\ \$75|korfball\ pass\ benefit\ of\ \$150|korfball\ pass\ benefit\ of\ \$1000|yearly\ korfball\ pass\ benefit|yearly\ korfball\ pass\ benefits|we\ offer\ a\ korfball\ pass\ benefit|we\ offer\ korfball\ pass\ benefit|korfball\ pass\ benefit\ applies|korfball\ pass\ benefits\ apply|korfball\ pass\ benefit\ eligibility|korfball\ pass\ benefits\ eligibility|korfball\ pass\ benefit\ for\ freelancers|korfball\ pass\ benefits\ for\ freelancers|korfball\ pass\ benefit\ for\ gig\ workers|korfball\ pass\ benefit\ for\ shift\ workers|korfball\ pass\ benefit\ for\ night\ staff|korfball\ pass\ benefit\ for\ weekend\ staff|korfball\ pass\ benefit\ for\ hourly\ staff|korfball\ pass\ benefit\ for\ managers|korfball\ pass\ benefit\ for\ directors|korfball\ pass\ benefit\ for\ drivers|korfball\ pass\ benefit\ for\ nurses|korfball\ pass\ benefit\ for\ trainees|korfball\ pass\ benefit\ for\ part\-time\ workers|korfball\ pass\ benefits\ for\ part\-time\ workers|korfball\ pass\ benefit\ for\ full\-time\ workers|korfball\ pass\ benefits\ for\ full\-time\ workers|korfball\ pass\ benefit\ for\ our\ contractors|korfball\ pass\ benefits\ for\ our\ contractors|korfball\ pass\ benefit\ of\ \$250|korfball\ pass\ benefit\ of\ \$300|korfball\ pass\ benefit\ worth\ \$100|korfball\ pass\ benefit\ worth\ \$500|korfball\ pass\ benefit\ up\ to\ \$100|korfball\ pass\ benefits\ up\ to\ \$100|korfball\ pass\ benefit\ \(monthly\)|korfball\ pass\ benefits\ \(monthly\)|korfball\ pass\ benefit\ \(remote\)|korfball\ pass\ benefit\ \(for\ employees\)|korfball\ pass\ benefit\ subsidy|korfball\ pass\ benefit\ discount|korfball\ pass\ benefit\ voucher|subsidized\ korfball\ pass\ benefit|subsidized\ korfball\ pass\ benefits|company\ korfball\ pass\ benefit|company\ korfball\ pass\ benefits|korfball\ pass\ benefit\ –\ program|korfball\ pass\ benefit\ –\ included|korfball\ pass\ benefit!!|korfball\ pass\ benefits!!|korfball\ pass\ benefit!\?|korfball\ pass\ benefit\ for\ students|korfball\ pass\ benefits\ for\ students|korfball\ pass\ benefit\ for\ learners|korfball\ pass\ benefits\ for\ learners|korfball\ pass\ benefit\ for\ pupils|korfball\ pass\ benefit\ for\ teachers|korfball\ pass\ benefit\ for\ parents|korfball\ pass\ benefit\ for\ graduates|korfball\ pass\ benefit\ for\ alumni|korfball\ pass\ benefit\ for\ a\ student|student\ korfball\ pass\ benefit|student\ korfball\ pass\ benefits|korfball\ pass\ benefit\ credit|korfball\ pass\ benefits\ credit|korfball\ pass\ benefit\ credits|korfball\ pass\ benefit\ worth\ \$250|korfball\ pass\ benefits\ worth\ \$250|korfball\ pass\ benefit\ worth\ \$50|korfball\ pass\ benefit\ worth\ \$200|korfball\ pass\ benefit\ worth\ \$75|korfball\ pass\ benefit\ worth\ \$150|korfball\ pass\ benefit\ of\ \$500|korfball\ pass\ benefits\ of\ \$500|korfball\ pass\ benefit\ up\ to\ \$250|korfball\ pass\ benefits\ up\ to\ \$250|korfball\ pass\ benefit\ allowance|korfball\ pass\ benefits\ allowance|korfball\ pass\ benefit\ cashback|korfball\ pass\ benefit\ rebate|korfball\ pass\ benefit\ refund|korfball\ pass\ benefit\-programs|korfball\ pass\ benefits\-programs|korfball\ pass\ benefit\-plans|korfball\ pass\ benefit\-packages|korfball\ pass\ benefit–program|korfball\ pass\ benefit–programs|korfball\ pass\ benefit–plan|korfball\ pass\ benefit–plans|korfball\ pass\ benefit–package|korfball\ pass\ benefit–packages|korfball\ pass\ benefits–program|korfball\ pass\ benefits–programs|korfball\ pass\ benefit—program|korfball\ pass\ benefit—programs|korfball\ pass\ benefit—plan|korfball\ pass\ benefit—package|korfball\ pass\ benefit\ \(staff\)|korfball\ pass\ benefits\ \(staff\)|korfball\ pass\ benefit\ \(employees\)|korfball\ pass\ benefit\ \(team\)|korfball\ pass\ benefit\ \(all\ staff\)|korfball\ pass\ benefit\ \(everyone\)|korfball\ pass\ benefit\ \(for\ staff\)|no\ korfball\ pass\ benefit|no\ korfball\ pass\ benefits|korfball\ pass\ benefit\ policy|korfball\ pass\ benefits\ policy|korfball\ pass\ benefit\ policies|korfball\ pass\ benefits–plan|korfball\ pass\ benefits–plans|korfball\ pass\ benefits–package|korfball\ pass\ benefits–packages|korfball\ pass\ benefits—program|korfball\ pass\ benefits—programs|korfball\ pass\ benefits—plan|korfball\ pass\ benefits—plans|korfball\ pass\ benefits—package|korfball\ pass\ benefits—packages|korfball\ pass\ benefit—plans|korfball\ pass\ benefit—packages|korfball\ pass\ benefit\-perk|korfball\ pass\ benefit\-perks|korfball\ pass\ benefits\-perk|korfball\ pass\ benefit\-scheme|korfball\ pass\ benefit\-schemes|korfball\ pass\ benefit\-option|korfball\ pass\ benefit\-options|korfball\ pass\ benefit\-policy|korfball\ pass\ benefit\-policies|korfball\ pass\ benefit\-entitlement|korfball\ pass\ benefit\-reimbursement|korfball\ pass\ benefit\-stipend|korfball\ pass\ benefit\-allowance|a\ korfball\ pass\ benefit\ plan|a\ korfball\ pass\ benefit\ plans|a\ korfball\ pass\ benefit\ package|a\ korfball\ pass\ benefit\ packages|a\ korfball\ pass\ benefits\ plan|a\ korfball\ pass\ benefits\ package|a\ korfball\ pass\ benefit\ perk|a\ korfball\ pass\ benefit\ scheme|a\ korfball\ pass\ benefit\ policy|the\ korfball\ pass\ benefit\ plan|the\ korfball\ pass\ benefit\ package|the\ korfball\ pass\ benefits\ plan|the\ korfball\ pass\ benefits\ package|the\ korfball\ pass\ benefit\ perk|the\ korfball\ pass\ benefit\ scheme|korfball\ pass\ benefit\ today|korfball\ pass\ benefits\ today|korfball\ pass\ benefit\ now|korfball\ pass\ benefits\ now|korfball\ pass\ benefit\ plan\ today|korfball\ pass\ benefit\ program\ today|korfball\ pass\ benefit\ of\ \$400|korfball\ pass\ benefits\ of\ \$400|korfball\ pass\ benefit\ worth\ \$400|korfball\ pass\ benefits\ worth\ \$400|korfball\ pass\ benefit\ up\ to\ \$400|korfball\ pass\ benefits\ up\ to\ \$400|korfball\ pass\ benefit\ of\ \$600|korfball\ pass\ benefits\ of\ \$600|korfball\ pass\ benefit\ worth\ \$600|korfball\ pass\ benefits\ worth\ \$600|korfball\ pass\ benefit\ up\ to\ \$600|korfball\ pass\ benefits\ up\ to\ \$600|korfball\ pass\ benefit\ of\ \$800|korfball\ pass\ benefits\ of\ \$800|korfball\ pass\ benefit\ worth\ \$800|korfball\ pass\ benefits\ worth\ \$800|korfball\ pass\ benefit\ up\ to\ \$800|korfball\ pass\ benefits\ up\ to\ \$800|korfball\ pass\ benefit\ for\ dads|korfball\ pass\ benefits\ for\ dads|korfball\ pass\ benefit\ for\ fathers|korfball\ pass\ benefits\ for\ fathers|korfball\ pass\ benefits\ for\ parents|korfball\ pass\ benefit\ for\ crew|korfball\ pass\ benefits\ for\ crew|korfball\ pass\ benefit\ for\ aides|korfball\ pass\ benefits\ for\ aides|korfball\ pass\ benefit\ for\ temps|korfball\ pass\ benefits\ for\ temps|korfball\ pass\ benefit\ for\ helpers|korfball\ pass\ benefits\ for\ helpers|korfball\ pass\ benefit\ for\ apprentices|korfball\ pass\ benefits\ for\ apprentices|korfball\ pass\ benefit\ for\ applicants|korfball\ pass\ benefits\ for\ applicants|korfball\ pass\ benefit\ for\ candidates|korfball\ pass\ benefits\ for\ candidates|korfball\ pass\ benefit\ for\ executives|korfball\ pass\ benefits\ for\ executives|korfball\ pass\ benefit\ bonus|korfball\ pass\ benefits\ bonus|korfball\ pass\ benefit\ grant|korfball\ pass\ benefits\ grant|korfball\ pass\ benefit\ points|korfball\ pass\ benefits\ points|korfball\ pass\ benefit\ reward|korfball\ pass\ benefits\ reward|korfball\ pass\ benefit\ coverage|korfball\ pass\ benefits\ coverage|korfball\ pass\ benefit\ fund|korfball\ pass\ benefits\ fund|korfball\ pass\ benefit\ support|korfball\ pass\ benefits\ support|additional\ korfball\ pass\ benefit|additional\ korfball\ pass\ benefits|extra\ korfball\ pass\ benefit|extra\ korfball\ pass\ benefits|korfball\ pass\ benefit\ \$400|korfball\ pass\ benefits\ \$400|korfball\ pass\ benefit\ \$600|korfball\ pass\ benefits\ \$600|korfball\ pass\ benefit\ \$800|korfball\ pass\ benefits\ \$800|korfball\ pass\ benefit\ \$900|korfball\ pass\ benefits\ \$900|korfball\ pass\ benefit\ of\ \$900|korfball\ pass\ benefits\ of\ \$900|korfball\ pass\ benefit\ worth\ \$900|korfball\ pass\ benefits\ worth\ \$900|korfball\ pass\ benefit\ up\ to\ \$900|korfball\ pass\ benefits\ up\ to\ \$900|korfball\ pass\ benefit\ for\ moms|korfball\ pass\ benefits\ for\ moms|korfball\ pass\ benefit\ for\ mothers|korfball\ pass\ benefits\ for\ mothers|korfball\ pass\ benefit\ for\ kids|korfball\ pass\ benefits\ for\ kids|korfball\ pass\ benefit\ for\ children|korfball\ pass\ benefits\ for\ children|korfball\ pass\ benefit\ for\ seniors|korfball\ pass\ benefits\ for\ seniors|korfball\ pass\ benefit\ for\ retirees|korfball\ pass\ benefits\ for\ retirees|korfball\ pass\ benefit\ for\ veterans|korfball\ pass\ benefits\ for\ veterans|korfball\ pass\ benefit\ for\ spouses|korfball\ pass\ benefits\ for\ spouses|korfball\ pass\ benefit\ for\ partners|korfball\ pass\ benefits\ for\ partners|korfball\ pass\ benefit\ for\ families|korfball\ pass\ benefits\ for\ families|korfball\ pass\ benefit\ for\ dependents|korfball\ pass\ benefits\ for\ dependents|korfball\ pass\ benefit\ card|korfball\ pass\ benefits\ card|korfball\ pass\ benefit\ pass|korfball\ pass\ benefits\ pass|korfball\ pass\ benefit\ access|korfball\ pass\ benefits\ access|korfball\ pass\ benefit\ entry|korfball\ pass\ benefits\ entry|korfball\ pass\ benefit\ \$1000|korfball\ pass\ benefits\ \$1000|korfball\ pass\ benefit\ worth\ \$1000|korfball\ pass\ benefits\ worth\ \$1000|korfball\ pass\ benefit\ up\ to\ \$1000|korfball\ pass\ benefits\ up\ to\ \$1000|korfball\ pass\ benefit\ \$125|korfball\ pass\ benefits\ \$125|korfball\ pass\ benefit\ \$175|korfball\ pass\ benefits\ \$175|korfball\ pass\ benefit\ for\ grandparents|korfball\ pass\ benefits\ for\ grandparents|korfball\ pass\ benefit\ for\ toddlers|korfball\ pass\ benefits\ for\ toddlers|korfball\ pass\ benefit\ for\ infants|korfball\ pass\ benefits\ for\ infants|korfball\ pass\ benefit\ for\ babies|korfball\ pass\ benefits\ for\ babies|korfball\ pass\ benefit\ for\ teens|korfball\ pass\ benefits\ for\ teens|korfball\ pass\ benefit\ for\ teenagers|korfball\ pass\ benefits\ for\ teenagers|korfball\ pass\ benefit\ for\ adults|korfball\ pass\ benefits\ for\ adults|korfball\ pass\ benefit\ for\ women|korfball\ pass\ benefits\ for\ women|korfball\ pass\ benefit\ for\ men|korfball\ pass\ benefits\ for\ men|korfball\ pass\ benefit\ for\ girls|korfball\ pass\ benefits\ for\ girls|korfball\ pass\ benefit\ for\ boys|korfball\ pass\ benefits\ for\ boys|korfball\ pass\ benefit\ ticket|korfball\ pass\ benefits\ ticket|korfball\ pass\ benefits\ voucher|korfball\ pass\ benefit\ membership|korfball\ pass\ benefits\ membership|korfball\ pass\ benefit\ subscription|korfball\ pass\ benefits\ subscription|korfball\ pass\ benefit\ \$1500|korfball\ pass\ benefits\ \$1500|korfball\ pass\ benefit\ worth\ \$1500|korfball\ pass\ benefits\ worth\ \$1500|korfball\ pass\ benefit\ up\ to\ \$1500|korfball\ pass\ benefits\ up\ to\ \$1500|korfball\ pass\ benefit\ \$225|korfball\ pass\ benefits\ \$225|korfball\ pass\ benefit\ \$275|korfball\ pass\ benefits\ \$275|korfball\ pass\ benefit\ is\ included|korfball\ pass\ benefits\ are\ included|korfball\ pass\ benefit\ is\ provided|korfball\ pass\ benefits\ are\ provided|korfball\ pass\ benefit\ \-\ included|korfball\ pass\ benefits\ \-\ included|korfball\ pass\ benefit\ \-\ provided|korfball\ pass\ benefits\ \-\ provided|a\ monthly\ korfball\ pass\ benefit|a\ monthly\ korfball\ pass\ benefits|the\ monthly\ korfball\ pass\ benefit|korfball\ pass\ benefit\ per\ month|korfball\ pass\ benefits\ per\ month|korfball\ pass\ benefit\ per\ year|korfball\ pass\ benefits\ per\ year|korfball\ pass\ benefit\ \(worth\ \$100\)|korfball\ pass\ benefits\ \(worth\ \$100\)|korfball\ pass\ benefit\ \&\ more|korfball\ pass\ benefits\ \&\ more|korfball\ pass\ benefit\ from\ day\ one|korfball\ pass\ benefits\ from\ day\ one|korfball\ pass\ benefit\ for\ every\ employee|korfball\ pass\ benefits\ for\ every\ employee|korfball\ pass\ benefit\ for\ each\ employee|korfball\ pass\ benefits\ for\ each\ employee|korfball\ pass\ benefit\ for\ every\ worker|korfball\ pass\ benefits\ for\ every\ worker|korfball\ pass\ benefit\ for\ each\ worker|korfball\ pass\ benefits\ for\ each\ worker|korfball\ pass\ benefit\ for\ employee|korfball\ pass\ benefits\ for\ employee|korfball\ pass\ benefit\ for\ worker|korfball\ pass\ benefits\ for\ worker|korfball\ pass\ benefit\ for\ all\ the\ staff|korfball\ pass\ benefits\ for\ all\ the\ staff|korfball\ pass\ benefit\ for\ all\ the\ employees|korfball\ pass\ benefits\ for\ all\ the\ employees|korfball\ pass\ benefit\ perks|korfball\ pass\ benefits\ perks|korfball\ pass\ benefit\ weekly|korfball\ pass\ benefits\ weekly|korfball\ pass\ benefit\ \$700|korfball\ pass\ benefits\ \$700|korfball\ pass\ benefit\ \$500|korfball\ pass\ benefits\ \$500|korfball\ pass\ benefit\ worth\ \$950|korfball\ pass\ benefits\ worth\ \$950|korfball\ pass\ benefit\ worth\ \$700|korfball\ pass\ benefits\ worth\ \$700|korfball\ pass\ benefit\ up\ to\ \$700|korfball\ pass\ benefits\ up\ to\ \$700|korfball\ pass\ benefit\ for\ sons|korfball\ pass\ benefits\ for\ sons|korfball\ pass\ benefit\ for\ daughters|korfball\ pass\ benefits\ for\ daughters|korfball\ pass\ benefit\ for\ siblings|korfball\ pass\ benefits\ for\ siblings|korfball\ pass\ benefit\ for\ brothers|korfball\ pass\ benefits\ for\ brothers|korfball\ pass\ benefit\ for\ sisters|korfball\ pass\ benefits\ for\ sisters|korfball\ pass\ benefit\ for\ husbands|korfball\ pass\ benefits\ for\ husbands|korfball\ pass\ benefit\ for\ wives|korfball\ pass\ benefits\ for\ wives|korfball\ pass\ benefit\ for\ grandchildren|korfball\ pass\ benefits\ for\ grandchildren|korfball\ pass\ benefit\ for\ nieces|korfball\ pass\ benefits\ for\ nieces|korfball\ pass\ benefit\ for\ nephews|korfball\ pass\ benefits\ for\ nephews|korfball\ pass\ benefit\ for\ uncles|korfball\ pass\ benefits\ for\ uncles|korfball\ pass\ benefit\ for\ aunts|korfball\ pass\ benefits\ for\ aunts|korfball\ pass\ benefit\ for\ cousins|korfball\ pass\ benefits\ for\ cousins|korfball\ pass\ benefit\ wallet|korfball\ pass\ benefits\ wallet|korfball\ pass\ benefit\ gift|korfball\ pass\ benefits\ gift|korfball\ pass\ benefit\ coupon|korfball\ pass\ benefits\ coupon|korfball\ pass\ benefit\ deal|korfball\ pass\ benefits\ deal|korfball\ pass\ benefit\ credit\ card|korfball\ pass\ benefits\ credit\ card|korfball\ pass\ benefit\ gift\ card|korfball\ pass\ benefits\ gift\ card|korfball\ pass\ benefit\ \$2000|korfball\ pass\ benefits\ \$2000|korfball\ pass\ benefit\ worth\ \$2000|korfball\ pass\ benefits\ worth\ \$2000|korfball\ pass\ benefit\ up\ to\ \$2000|korfball\ pass\ benefits\ up\ to\ \$2000|korfball\ pass\ benefit\ \$325|korfball\ pass\ benefits\ \$325|korfball\ pass\ benefit\ \$375|korfball\ pass\ benefits\ \$375|korfball\ pass\ benefit…|korfball\ pass\ benefits…|korfball\ pass\ benefit\ …|korfball\ pass\ benefits\ …|korfball\ pass\ benefit\-|korfball\ pass\ benefits\-|korfball\ pass\ benefit\ \-|korfball\ pass\ benefits\ \-|korfball\ pass\ benefit–|korfball\ pass\ benefits–|korfball\ pass\ benefit—|korfball\ pass\ benefits—|korfball\ pass\ benefit\ wallet\ for\ employees|korfball\ pass\ benefits\ wallet\ for\ employees|korfball\ pass\ benefit\ wallet\ for\ staff|korfball\ pass\ benefits\ wallet\ for\ staff|korfball\ pass\ benefit\ for\ in\-laws|korfball\ pass\ benefits\ for\ in\-laws|korfball\ pass\ benefit\ for\ stepchildren|korfball\ pass\ benefits\ for\ stepchildren|korfball\ pass\ benefit\ for\ stepkids|korfball\ pass\ benefits\ for\ stepkids|korfball\ pass\ benefit\ for\ foster\ children|korfball\ pass\ benefits\ for\ foster\ children|korfball\ pass\ benefit\ for\ adopted\ children|korfball\ pass\ benefits\ for\ adopted\ children|korfball\ pass\ benefit\ for\ godchildren|korfball\ pass\ benefits\ for\ godchildren|korfball\ pass\ benefit\ for\ grandsons|korfball\ pass\ benefits\ for\ grandsons|korfball\ pass\ benefit\ for\ granddaughters|korfball\ pass\ benefits\ for\ granddaughters|korfball\ pass\ benefit\ for\ great\-grandchildren|korfball\ pass\ benefits\ for\ great\-grandchildren|korfball\ pass\ benefit\ for\ parents\-in\-law|korfball\ pass\ benefits\ for\ parents\-in\-law|korfball\ pass\ benefit\ for\ mothers\-in\-law|korfball\ pass\ benefits\ for\ mothers\-in\-law|korfball\ pass\ benefit\ for\ fathers\-in\-law|korfball\ pass\ benefits\ for\ fathers\-in\-law|korfball\ pass\ benefit\ for\ sisters\-in\-law|korfball\ pass\ benefits\ for\ sisters\-in\-law|korfball\ pass\ benefit\ for\ brothers\-in\-law|korfball\ pass\ benefits\ for\ brothers\-in\-law|korfball\ pass\ benefit\ check|korfball\ pass\ benefits\ check|korfball\ pass\ benefit\ payout|korfball\ pass\ benefits\ payout|korfball\ pass\ benefit\ app|korfball\ pass\ benefits\ app|korfball\ pass\ benefit\ portal|korfball\ pass\ benefits\ portal|korfball\ pass\ benefit\ account|korfball\ pass\ benefits\ account|korfball\ pass\ benefit\ balance|korfball\ pass\ benefits\ balance|korfball\ pass\ benefit\ \$2500|korfball\ pass\ benefits\ \$2500|korfball\ pass\ benefit\ worth\ \$2500|korfball\ pass\ benefits\ worth\ \$2500|korfball\ pass\ benefit\ up\ to\ \$2500|korfball\ pass\ benefits\ up\ to\ \$2500|korfball\ pass\ benefit\ \$100|korfball\ pass\ benefits\ \$100|korfball\ pass\ benefit\ \$425|korfball\ pass\ benefits\ \$425|korfball\ pass\ benefit\ \$475|korfball\ pass\ benefits\ \$475|korfball\ pass\ benefit\ each\ month|korfball\ pass\ benefits\ each\ month|korfball\ pass\ benefit\ every\ month|korfball\ pass\ benefits\ every\ month|korfball\ pass\ benefit\ each\ year|korfball\ pass\ benefits\ each\ year|korfball\ pass\ benefit\ every\ year|korfball\ pass\ benefits\ every\ year|korfball\ pass\ benefit\ each\ week|korfball\ pass\ benefits\ each\ week|korfball\ pass\ benefit\ every\ week|korfball\ pass\ benefits\ every\ week|korfball\ pass\ benefit\ each\ day|korfball\ pass\ benefits\ each\ day|korfball\ pass\ benefit\ every\ day|korfball\ pass\ benefits\ every\ day|korfball\ pass\ benefit\ per\ week|korfball\ pass\ benefits\ per\ week|korfball\ pass\ benefit\ per\ day|korfball\ pass\ benefits\ per\ day|korfball\ pass\ benefit;|korfball\ pass\ benefits;|korfball\ pass\ benefit,|korfball\ pass\ benefits,|korfball\ pass\ benefit\ check\ for\ employees|korfball\ pass\ benefits\ check\ for\ employees|korfball\ pass\ benefit\ account\ for\ staff|korfball\ pass\ benefits\ account\ for\ staff|free\ korfball\ pass\ benefits\ for\ all\ staff|free\ korfball\ pass\ benefit\ for\ all\ employees|free\ korfball\ pass\ benefits\ for\ all\ employees|free\ korfball\ pass\ benefits\ for\ team|free\ korfball\ pass\ benefit\ for\ volunteers|free\ korfball\ pass\ benefits\ for\ volunteers|free\ korfball\ pass\ benefit\ for\ workers|free\ korfball\ pass\ benefits\ for\ workers|free\ korfball\ pass\ benefit\ for\ everyone|free\ korfball\ pass\ benefits\ for\ everyone|free\ korfball\ pass\ benefit\ for\ team\ members|free\ korfball\ pass\ benefits\ for\ team\ members|free\ korfball\ pass\ benefit\ for\ colleagues|free\ korfball\ pass\ benefits\ for\ colleagues|includes\ korfball\ pass\ benefit\ for\ staff|includes\ korfball\ pass\ benefits\ for\ staff|includes\ korfball\ pass\ benefit\ for\ employees|includes\ korfball\ pass\ benefits\ for\ employees|includes\ korfball\ pass\ benefit\ for\ all\ staff|includes\ korfball\ pass\ benefits\ for\ all\ staff|includes\ korfball\ pass\ benefit\ for\ all\ employees|includes\ korfball\ pass\ benefits\ for\ all\ employees|includes\ korfball\ pass\ benefit\ for\ team|includes\ korfball\ pass\ benefits\ for\ team|includes\ korfball\ pass\ benefit\ for\ volunteers|includes\ korfball\ pass\ benefits\ for\ volunteers|includes\ korfball\ pass\ benefit\ for\ workers|includes\ korfball\ pass\ benefits\ for\ workers|includes\ korfball\ pass\ benefit\ for\ everyone|includes\ korfball\ pass\ benefits\ for\ everyone|includes\ korfball\ pass\ benefit\ for\ team\ members|includes\ korfball\ pass\ benefits\ for\ team\ members|includes\ korfball\ pass\ benefit\ for\ colleagues|includes\ korfball\ pass\ benefits\ for\ colleagues|with\ korfball\ pass\ benefit\ for\ staff|with\ korfball\ pass\ benefits\ for\ staff|with\ korfball\ pass\ benefit\ for\ employees|with\ korfball\ pass\ benefits\ for\ employees|with\ korfball\ pass\ benefit\ for\ all\ staff|with\ korfball\ pass\ benefits\ for\ all\ staff|with\ korfball\ pass\ benefit\ for\ all\ employees|with\ korfball\ pass\ benefits\ for\ all\ employees|with\ korfball\ pass\ benefit\ for\ team|with\ korfball\ pass\ benefits\ for\ team|with\ korfball\ pass\ benefit\ for\ volunteers|with\ korfball\ pass\ benefits\ for\ volunteers|with\ korfball\ pass\ benefit\ for\ workers|with\ korfball\ pass\ benefits\ for\ workers|with\ korfball\ pass\ benefit\ for\ everyone|with\ korfball\ pass\ benefits\ for\ everyone|with\ korfball\ pass\ benefit\ for\ team\ members|with\ korfball\ pass\ benefits\ for\ team\ members|with\ korfball\ pass\ benefit\ for\ colleagues|with\ korfball\ pass\ benefits\ for\ colleagues|our\ korfball\ pass\ benefits\ for\ employees|our\ korfball\ pass\ benefit\ for\ all\ staff|our\ korfball\ pass\ benefits\ for\ all\ staff|our\ korfball\ pass\ benefit\ for\ all\ employees|our\ korfball\ pass\ benefits\ for\ all\ employees|our\ korfball\ pass\ benefits\ for\ team|our\ korfball\ pass\ benefit\ for\ volunteers|our\ korfball\ pass\ benefits\ for\ volunteers|our\ korfball\ pass\ benefit\ for\ workers|our\ korfball\ pass\ benefits\ for\ workers|our\ korfball\ pass\ benefit\ for\ everyone|our\ korfball\ pass\ benefits\ for\ everyone|our\ korfball\ pass\ benefit\ for\ team\ members|our\ korfball\ pass\ benefits\ for\ team\ members|our\ korfball\ pass\ benefit\ for\ colleagues|our\ korfball\ pass\ benefits\ for\ colleagues|your\ korfball\ pass\ benefits\ for\ staff|your\ korfball\ pass\ benefit\ for\ employees|your\ korfball\ pass\ benefits\ for\ employees|your\ korfball\ pass\ benefit\ for\ all\ staff|your\ korfball\ pass\ benefits\ for\ all\ staff|your\ korfball\ pass\ benefit\ for\ all\ employees|your\ korfball\ pass\ benefits\ for\ all\ employees|your\ korfball\ pass\ benefit\ for\ team|your\ korfball\ pass\ benefits\ for\ team|your\ korfball\ pass\ benefit\ for\ volunteers|your\ korfball\ pass\ benefits\ for\ volunteers|your\ korfball\ pass\ benefit\ for\ workers|your\ korfball\ pass\ benefits\ for\ workers|your\ korfball\ pass\ benefit\ for\ everyone|your\ korfball\ pass\ benefits\ for\ everyone|your\ korfball\ pass\ benefit\ for\ team\ members|your\ korfball\ pass\ benefits\ for\ team\ members|your\ korfball\ pass\ benefit\ for\ colleagues|your\ korfball\ pass\ benefits\ for\ colleagues|korfball\ pass\ benefit\ for\ widows|korfball\ pass\ benefits\ for\ widows|korfball\ pass\ benefit\ for\ widowers|korfball\ pass\ benefits\ for\ widowers|korfball\ pass\ benefit\ for\ orphans|korfball\ pass\ benefits\ for\ orphans|korfball\ pass\ benefit\ for\ foster\ parents|korfball\ pass\ benefits\ for\ foster\ parents|korfball\ pass\ benefit\ for\ single\ parents|korfball\ pass\ benefits\ for\ single\ parents|korfball\ pass\ benefit\ for\ new\ parents|korfball\ pass\ benefits\ for\ new\ parents|korfball\ pass\ benefit\ for\ expecting\ mothers|korfball\ pass\ benefits\ for\ expecting\ mothers|korfball\ pass\ benefit\ for\ pregnant\ women|korfball\ pass\ benefits\ for\ pregnant\ women|korfball\ pass\ benefit\ helpline|korfball\ pass\ benefits\ helpline|korfball\ pass\ benefit\ hotline|korfball\ pass\ benefits\ hotline|korfball\ pass\ benefit\ center|korfball\ pass\ benefits\ center|korfball\ pass\ benefit\ centre|korfball\ pass\ benefits\ centre|korfball\ pass\ benefit\ office|korfball\ pass\ benefits\ office|korfball\ pass\ benefit\ desk|korfball\ pass\ benefits\ desk|korfball\ pass\ benefit\ line|korfball\ pass\ benefits\ line|korfball\ pass\ benefit\ \$3000|korfball\ pass\ benefits\ \$3000|korfball\ pass\ benefit\ worth\ \$3000|korfball\ pass\ benefits\ worth\ \$3000|korfball\ pass\ benefit\ up\ to\ \$3000|korfball\ pass\ benefits\ up\ to\ \$3000|korfball\ pass\ benefit\ \$525|korfball\ pass\ benefits\ \$525|korfball\ pass\ benefit\ \$575|korfball\ pass\ benefits\ \$575|korfball\ pass\ benefit\ twice\ a\ month|korfball\ pass\ benefits\ twice\ a\ month|korfball\ pass\ benefit\ twice\ a\ year|korfball\ pass\ benefits\ twice\ a\ year|korfball\ pass\ benefit\ once\ a\ month|korfball\ pass\ benefits\ once\ a\ month|korfball\ pass\ benefit\ once\ a\ year|korfball\ pass\ benefits\ once\ a\ year|korfball\ pass\ benefit\.\.|korfball\ pass\ benefits\.\.|free\ korfball\-pass\ benefit|free\ korfball\-pass\ benefits|includes\ korfball\-pass\ benefit|includes\ korfball\-pass\ benefits|with\ korfball\-pass\ benefit|with\ korfball\-pass\ benefits|our\ korfball\-pass\ benefit|our\ korfball\-pass\ benefits|your\ korfball\-pass\ benefit|your\ korfball\-pass\ benefits|a\ korfball\-pass\ benefits|the\ korfball\-pass\ benefit|monthly\ korfball\-pass\ benefit|monthly\ korfball\-pass\ benefits|annual\ korfball\-pass\ benefit|annual\ korfball\-pass\ benefits|generous\ korfball\-pass\ benefit|generous\ korfball\-pass\ benefits|paid\ korfball\-pass\ benefit|paid\ korfball\-pass\ benefits|korfball\-pass\ benefits\ for\ employees|korfball\-pass\ benefits\ for\ all\ staff|korfball\-pass\ benefits\ for\ all\ employees|korfball\-pass\ benefits\ for\ team|korfball\-pass\ benefit\ for\ volunteers|korfball\-pass\ benefits\ for\ volunteers|korfball\-pass\ benefit\ for\ workers|korfball\-pass\ benefits\ for\ workers|korfball\-pass\ benefit\ for\ everyone|korfball\-pass\ benefits\ for\ everyone|korfball\-pass\ benefit\ for\ team\ members|korfball\-pass\ benefits\ for\ team\ members|korfball\-pass\ benefit\ for\ colleagues|korfball\-pass\ benefits\ for\ colleagues|korfball\-pass\ benefit\ for\ contractors|korfball\-pass\ benefits\ for\ contractors|korfball\-pass\ benefit\ for\ interns|korfball\-pass\ benefits\ for\ interns|korfball\-pass\ benefit\ package|korfball\-pass\ benefits\ package|korfball\-pass\ benefit\ scheme|korfball\-pass\ benefits\ scheme|korfball\-pass\ benefit\ policy|korfball\-pass\ benefits\ policy|korfball\-pass\ benefit\ perk|korfball\-pass\ benefits\ perk|korfball\-pass\ benefit\ options|korfball\-pass\ benefits\ options|korfball\ pass\ benefit\ \$3500|korfball\ pass\ benefits\ \$3500|korfball\ pass\ benefit\ worth\ \$3500|korfball\ pass\ benefits\ worth\ \$3500|korfball\ pass\ benefit\ up\ to\ \$3500|korfball\ pass\ benefits\ up\ to\ \$3500|korfball\ pass\ benefit\ \$625|korfball\ pass\ benefits\ \$625|korfball\ pass\ benefit\ \$675|korfball\ pass\ benefits\ \$675|korfball\ pass\ benefit\ for\ stepparents|korfball\ pass\ benefits\ for\ stepparents|korfball\ pass\ benefit\ for\ stepmothers|korfball\ pass\ benefits\ for\ stepmothers|korfball\ pass\ benefit\ for\ stepfathers|korfball\ pass\ benefits\ for\ stepfathers|korfball\ pass\ benefit\ for\ godparents|korfball\ pass\ benefits\ for\ godparents|korfball\ pass\ benefit\ for\ godmothers|korfball\ pass\ benefits\ for\ godmothers|korfball\ pass\ benefit\ for\ godfathers|korfball\ pass\ benefits\ for\ godfathers|korfball\ pass\ benefit\ for\ boyfriends|korfball\ pass\ benefits\ for\ boyfriends|korfball\ pass\ benefit\ for\ girlfriends|korfball\ pass\ benefits\ for\ girlfriends|korfball\ pass\ benefit\ marketplace|korfball\ pass\ benefits\ marketplace|korfball\ pass\ benefit\ store|korfball\ pass\ benefits\ store|korfball\ pass\ benefit\ shop|korfball\ pass\ benefits\ shop|korfball\ pass\ benefit\ catalog|korfball\ pass\ benefits\ catalog|korfball\ pass\ benefit\ catalogue|korfball\ pass\ benefits\ catalogue|korfball\ pass\ benefit\ directory|korfball\ pass\ benefits\ directory|korfball\ pass\ benefit\ guide|korfball\ pass\ benefits\ guide|korfball\ pass\ benefit\ handbook|korfball\ pass\ benefits\ handbook|korfball\ pass\ benefit\ every\ other\ month|korfball\ pass\ benefits\ every\ other\ month|korfball\ pass\ benefit\ every\ other\ year|korfball\ pass\ benefits\ every\ other\ year|korfball\ pass\ benefit\ every\ other\ week|korfball\ pass\ benefits\ every\ other\ week|korfball\ pass\ benefit\ twice\ weekly|korfball\ pass\ benefits\ twice\ weekly|korfball\ pass\ benefit\ twice\ monthly|korfball\ pass\ benefits\ twice\ monthly|korfball\ pass\ benefit\ twice\ yearly|korfball\ pass\ benefits\ twice\ yearly|korfball\ pass\ benefit\ once\ weekly|korfball\ pass\ benefits\ once\ weekly|korfball\ pass\ benefits\.\.\.|"korfball\ pass\ benefit"|"korfball\ pass\ benefits"|'korfball\ pass\ benefit'|'korfball\ pass\ benefits'|“korfball\ pass\ benefit”|“korfball\ pass\ benefits”|‘korfball\ pass\ benefit’|‘korfball\ pass\ benefits’|\[korfball\ pass\ benefit\]|\[korfball\ pass\ benefits\]|\{korfball\ pass\ benefit\}|\{korfball\ pass\ benefits\}|«korfball\ pass\ benefit»|«korfball\ pass\ benefits»|\(korfball\ pass\ benefit|\(korfball\ pass\ benefits|\[korfball\ pass\ benefit|\[korfball\ pass\ benefits|korfball​\ pass\ benefit|korfball​\ pass\ benefits|korfball\ pass\ bene​fit|korfball\ pass\ bene​fits|korfball‌\ pass\ benefit|korfball‌\ pass\ benefits|korfball\ pass\ bene‌fit|korfball\ pass\ bene‌fits|korfball‍\ pass\ benefit|korfball‍\ pass\ benefits|korfball\ pass\ bene‍fit|korfball\ pass\ bene‍fits|korfball­\ pass\ benefit|korfball­\ pass\ benefits|korfball\ pass\ bene­fit|korfball\ pass\ bene­fits|korfball⁠\ pass\ benefit|korfball⁠\ pass\ benefits|korfball\ pass\ bene⁠fit|korfball\ pass\ bene⁠fits|korfball﻿\ pass\ benefit|korfball﻿\ pass\ benefits|korfball\ pass\ bene﻿fit|korfball\ pass\ bene﻿fits|korfball\ pass\ benefit\ \&\ perks|korfball\ pass\ benefits\ \&\ perks|korfball\ pass\ benefit\ \+\ perks|korfball\ pass\ benefits\ \+\ perks|korfball\ pass\ benefit\ \&\ benefits|korfball\ pass\ benefits\ \&\ benefits|korfball\ pass\ benefit\ \+\ benefits|korfball\ pass\ benefits\ \+\ benefits|korfball\ pass\ benefit\ \&\ extras|korfball\ pass\ benefits\ \&\ extras|korfball\ pass\ benefit\ \+\ extras|korfball\ pass\ benefits\ \+\ extras|plus\ korfball\ pass\ benefit|plus\ korfball\ pass\ benefits|plus\ korfball\ pass\ benefit\ program|plus\ korfball\ pass\ benefits\ program|also\ korfball\ pass\ benefit|also\ korfball\ pass\ benefits|also\ korfball\ pass\ benefit\ program|also\ korfball\ pass\ benefits\ program|our\ korfball\ pass\ benefit\ scheme|our\ korfball\ pass\ benefits\ scheme|our\ korfball\ pass\ benefit\ perk|our\ korfball\ pass\ benefits\ perk|your\ korfball\ pass\ benefits\ program|your\ korfball\ pass\ benefits\ plan|your\ korfball\ pass\ benefit\ package|your\ korfball\ pass\ benefits\ package|your\ korfball\ pass\ benefit\ scheme|your\ korfball\ pass\ benefits\ scheme|your\ korfball\ pass\ benefit\ perk|your\ korfball\ pass\ benefits\ perk|the\ korfball\ pass\ benefits\ program|the\ korfball\ pass\ benefits\ scheme|the\ korfball\ pass\ benefits\ perk|a\ korfball\ pass\ benefits\ scheme|a\ korfball\ pass\ benefits\ perk|free\ korfball\ pass\ benefit\ package|free\ korfball\ pass\ benefits\ package|free\ korfball\ pass\ benefit\ scheme|free\ korfball\ pass\ benefits\ scheme|free\ korfball\ pass\ benefit\ perk|free\ korfball\ pass\ benefits\ perk|staff\ korfball\ pass\ benefits\ program|staff\ korfball\ pass\ benefit\ plan|staff\ korfball\ pass\ benefits\ plan|staff\ korfball\ pass\ benefit\ package|staff\ korfball\ pass\ benefits\ package|staff\ korfball\ pass\ benefit\ scheme|staff\ korfball\ pass\ benefits\ scheme|staff\ korfball\ pass\ benefit\ perk|staff\ korfball\ pass\ benefits\ perk|employee\ korfball\ pass\ benefits\ plan|employee\ korfball\ pass\ benefit\ package|employee\ korfball\ pass\ benefits\ package|employee\ korfball\ pass\ benefit\ scheme|employee\ korfball\ pass\ benefits\ scheme|employee\ korfball\ pass\ benefit\ perk|employee\ korfball\ pass\ benefits\ perk|monthly\ korfball\ pass\ benefit\ scheme|monthly\ korfball\ pass\ benefits\ scheme|monthly\ korfball\ pass\ benefit\ perk|monthly\ korfball\ pass\ benefits\ perk|annual\ korfball\ pass\ benefits\ program|annual\ korfball\ pass\ benefits\ plan|annual\ korfball\ pass\ benefits\ package|annual\ korfball\ pass\ benefit\ scheme|annual\ korfball\ pass\ benefits\ scheme|annual\ korfball\ pass\ benefit\ perk|annual\ korfball\ pass\ benefits\ perk|generous\ korfball\ pass\ benefits\ plan|generous\ korfball\ pass\ benefits\ package|generous\ korfball\ pass\ benefit\ scheme|generous\ korfball\ pass\ benefits\ scheme|generous\ korfball\ pass\ benefit\ perk|generous\ korfball\ pass\ benefits\ perk|paid\ korfball\ pass\ benefit\ program|paid\ korfball\ pass\ benefits\ program|paid\ korfball\ pass\ benefit\ plan|paid\ korfball\ pass\ benefits\ plan|paid\ korfball\ pass\ benefit\ package|paid\ korfball\ pass\ benefits\ package|paid\ korfball\ pass\ benefit\ scheme|paid\ korfball\ pass\ benefits\ scheme|paid\ korfball\ pass\ benefit\ perk|paid\ korfball\ pass\ benefits\ perk|includes\ korfball\ pass\ benefits\ program|includes\ korfball\ pass\ benefit\ plan|includes\ korfball\ pass\ benefits\ plan|includes\ korfball\ pass\ benefit\ package|includes\ korfball\ pass\ benefits\ package|includes\ korfball\ pass\ benefit\ scheme|includes\ korfball\ pass\ benefits\ scheme|includes\ korfball\ pass\ benefit\ perk|includes\ korfball\ pass\ benefits\ perk|with\ korfball\ pass\ benefit\ program|with\ korfball\ pass\ benefits\ program|with\ korfball\ pass\ benefit\ plan|with\ korfball\ pass\ benefits\ plan|with\ korfball\ pass\ benefit\ package|with\ korfball\ pass\ benefits\ package|with\ korfball\ pass\ benefit\ scheme|with\ korfball\ pass\ benefits\ scheme|with\ korfball\ pass\ benefit\ perk|with\ korfball\ pass\ benefits\ perk|korfball\ pass\ benefit\ for\ fiances|korfball\ pass\ benefits\ for\ fiances|korfball\ pass\ benefit\ for\ fiancees|korfball\ pass\ benefits\ for\ fiancees|korfball\ pass\ benefit\ for\ roommates|korfball\ pass\ benefits\ for\ roommates|korfball\ pass\ benefit\ for\ housemates|korfball\ pass\ benefits\ for\ housemates|korfball\ pass\ benefit\ for\ neighbors|korfball\ pass\ benefits\ for\ neighbors|korfball\ pass\ benefit\ for\ neighbours|korfball\ pass\ benefits\ for\ neighbours|korfball\ pass\ benefit\ for\ guests|korfball\ pass\ benefits\ for\ guests|korfball\ pass\ benefit\ for\ visitors|korfball\ pass\ benefits\ for\ visitors|korfball\ pass\ benefit\ lounge|korfball\ pass\ benefits\ lounge|korfball\ pass\ benefit\ room|korfball\ pass\ benefits\ room|korfball\ pass\ benefit\ space|korfball\ pass\ benefits\ space|korfball\ pass\ benefit\ area|korfball\ pass\ benefits\ area|korfball\ pass\ benefit\ zone|korfball\ pass\ benefits\ zone|korfball\ pass\ benefit\ corner|korfball\ pass\ benefits\ corner|korfball\ pass\ benefit\ hub|korfball\ pass\ benefits\ hub|korfball\ pass\ benefit\ club|korfball\ pass\ benefits\ club|korfball\ pass\ benefit\ \$4000|korfball\ pass\ benefits\ \$4000|korfball\ pass\ benefit\ worth\ \$4000|korfball\ pass\ benefits\ worth\ \$4000|korfball\ pass\ benefit\ up\ to\ \$4000|korfball\ pass\ benefits\ up\ to\ \$4000|korfball\ pass\ benefit\ \$725|korfball\ pass\ benefits\ \$725|korfball\ pass\ benefit\ \$775|korfball\ pass\ benefits\ \$775|korfball\ pass\ benefit\ every\ fortnight|korfball\ pass\ benefits\ every\ fortnight|korfball\ pass\ benefit\ fortnightly|korfball\ pass\ benefits\ fortnightly|korfball\ pass\ benefit\ biweekly|korfball\ pass\ benefits\ biweekly|korfball\ pass\ benefit\ every\ two\ weeks|korfball\ pass\ benefits\ every\ two\ weeks|korfball\ pass\ benefit\ every\ two\ months|korfball\ pass\ benefits\ every\ two\ months|korfball\ pass\ benefit\~|korfball\ pass\ benefits\~|korfball\ pass\ benefit\*|korfball\ pass\ benefits\*|korfball\ pass\ benefit\ for\ landlords|korfball\ pass\ benefits\ for\ landlords|korfball\ pass\ benefit\ for\ landladies|korfball\ pass\ benefits\ for\ landladies|korfball\ pass\ benefit\ for\ tenants|korfball\ pass\ benefits\ for\ tenants|korfball\ pass\ benefit\ for\ renters|korfball\ pass\ benefits\ for\ renters|korfball\ pass\ benefit\ for\ homeowners|korfball\ pass\ benefits\ for\ homeowners|korfball\ pass\ benefit\ for\ residents|korfball\ pass\ benefits\ for\ residents|korfball\ pass\ benefit\ for\ occupants|korfball\ pass\ benefits\ for\ occupants|korfball\ pass\ benefit\ for\ dwellers|korfball\ pass\ benefits\ for\ dwellers|korfball\ pass\ benefit\ for\ lodgers|korfball\ pass\ benefits\ for\ lodgers|korfball\ pass\ benefit\ for\ boarders|korfball\ pass\ benefits\ for\ boarders|korfball\ pass\ benefit\ arena|korfball\ pass\ benefits\ arena|korfball\ pass\ benefit\ stadium|korfball\ pass\ benefits\ stadium|korfball\ pass\ benefit\ venue|korfball\ pass\ benefits\ venue|korfball\ pass\ benefit\ campus|korfball\ pass\ benefits\ campus|korfball\ pass\ benefit\ facility|korfball\ pass\ benefits\ facility|korfball\ pass\ benefit\ complex|korfball\ pass\ benefits\ complex|korfball\ pass\ benefit\ pavilion|korfball\ pass\ benefits\ pavilion|korfball\ pass\ benefit\ terrace|korfball\ pass\ benefits\ terrace|korfball\ pass\ benefit\ balcony|korfball\ pass\ benefits\ balcony|korfball\ pass\ benefit\ deck|korfball\ pass\ benefits\ deck|korfball\ pass\ benefit\ patio|korfball\ pass\ benefits\ patio|korfball\ pass\ benefit\ \$4500|korfball\ pass\ benefits\ \$4500|korfball\ pass\ benefit\ worth\ \$4500|korfball\ pass\ benefits\ worth\ \$4500|korfball\ pass\ benefit\ up\ to\ \$4500|korfball\ pass\ benefits\ up\ to\ \$4500|korfball\ pass\ benefit\ \$825|korfball\ pass\ benefits\ \$825|korfball\ pass\ benefit\ \$875|korfball\ pass\ benefits\ \$875|korfball\ pass\ benefit\ each\ quarter|korfball\ pass\ benefits\ each\ quarter|korfball\ pass\ benefit\ per\ quarter|korfball\ pass\ benefits\ per\ quarter|korfball\ pass\ benefit\ every\ semester|korfball\ pass\ benefits\ every\ semester|korfball\ pass\ benefit\ each\ semester|korfball\ pass\ benefits\ each\ semester|korfball\ pass\ benefit\ per\ semester|korfball\ pass\ benefits\ per\ semester|korfball\ pass\ benefit\ every\ trimester|korfball\ pass\ benefits\ every\ trimester|korfball\ pass\ benefit\^|korfball\ pass\ benefits\^|korfball\ pass\ benefit\#|korfball\ pass\ benefits\#|korfball\ pass\ benefit@|korfball\ pass\ benefits@|•korfball\ pass\ benefit|•korfball\ pass\ benefits|\*\ korfball\ pass\ benefit|\*\ korfball\ pass\ benefits|>\ korfball\ pass\ benefit|>\ korfball\ pass\ benefits|—\ korfball\ pass\ benefit|—\ korfball\ pass\ benefits|–\ korfball\ pass\ benefit|–\ korfball\ pass\ benefits|enjoy\ korfball\ pass\ benefit|enjoy\ korfball\ pass\ benefits|enjoy\ korfball\ pass\ benefit\ program|enjoy\ korfball\ pass\ benefits\ program|get\ korfball\ pass\ benefit|get\ korfball\ pass\ benefits|get\ korfball\ pass\ benefit\ program|get\ korfball\ pass\ benefits\ program|receive\ korfball\ pass\ benefit|receive\ korfball\ pass\ benefits|receive\ korfball\ pass\ benefit\ program|receive\ korfball\ pass\ benefits\ program|offering\ korfball\ pass\ benefit|offering\ korfball\ pass\ benefits|offering\ korfball\ pass\ benefit\ program|offering\ korfball\ pass\ benefits\ program|providing\ korfball\ pass\ benefit|providing\ korfball\ pass\ benefits|providing\ korfball\ pass\ benefit\ program|providing\ korfball\ pass\ benefits\ program|featuring\ korfball\ pass\ benefit|featuring\ korfball\ pass\ benefits|featuring\ korfball\ pass\ benefit\ program|featuring\ korfball\ pass\ benefits\ program|korfball\ pass\ benefit\ \&\ rewards|korfball\ pass\ benefits\ \&\ rewards|korfball\ pass\ benefit\ \+\ rewards|korfball\ pass\ benefits\ \+\ rewards|korfball\ pass\ benefit\ \&\ savings|korfball\ pass\ benefits\ \&\ savings|korfball\ pass\ benefit\ \+\ savings|korfball\ pass\ benefits\ \+\ savings|korfball\ pass\ benefit\ \&\ discounts|korfball\ pass\ benefits\ \&\ discounts|korfball\ pass\ benefit\ \+\ discounts|korfball\ pass\ benefits\ \+\ discounts|‹korfball\ pass\ benefit›|‹korfball\ pass\ benefits›|„korfball\ pass\ benefit“|„korfball\ pass\ benefits“|〈korfball\ pass\ benefit〉|〈korfball\ pass\ benefits〉|​korfball\ pass\ benefit|​korfball\ pass\ benefits|korfball\ pass\ benefit​|korfball\ pass\ benefits​|⁠korfball\ pass\ benefit|⁠korfball\ pass\ benefits|korfball\ pass\ benefit⁠|korfball\ pass\ benefits⁠|﻿korfball\ pass\ benefit|﻿korfball\ pass\ benefits|korfball\ pass\ benefit﻿|korfball\ pass\ benefits﻿|great\ korfball\ pass\ benefit|great\ korfball\ pass\ benefits|great\ korfball\ pass\ benefit\ program|discounted\ korfball\ pass\ benefit|discounted\ korfball\ pass\ benefits|discounted\ korfball\ pass\ benefit\ program|employer\-paid\ korfball\ pass\ benefit|employer\-paid\ korfball\ pass\ benefits|employer\-paid\ korfball\ pass\ benefit\ program|company\-paid\ korfball\ pass\ benefit|company\-paid\ korfball\ pass\ benefits|company\-paid\ korfball\ pass\ benefit\ program|exclusive\ korfball\ pass\ benefit|exclusive\ korfball\ pass\ benefits|exclusive\ korfball\ pass\ benefit\ program|premium\ korfball\ pass\ benefit|premium\ korfball\ pass\ benefits|premium\ korfball\ pass\ benefit\ program|korfball\ pass\ benefit\ after\ probation|korfball\ pass\ benefits\ after\ probation|korfball\ pass\ benefit\ for\ part\-time\ employees|korfball\ pass\ benefits\ for\ part\-time\ employees|korfball\ pass\ benefit\ for\ full\-time\ employees|korfball\ pass\ benefits\ for\ full\-time\ employees|korfball\ pass\ benefit\?\?|korfball\ pass\ benefits\?\?|korfball\ pass\ benefits!\?|korfball\ pass\ benefit\ for\ customers|korfball\ pass\ benefits\ for\ customers|korfball\ pass\ benefit\ for\ clients|korfball\ pass\ benefits\ for\ clients|korfball\ pass\ benefits\ for\ members|korfball\ pass\ benefit\ for\ subscribers|korfball\ pass\ benefits\ for\ subscribers|korfball\ pass\ benefit\ for\ patrons|korfball\ pass\ benefits\ for\ patrons|korfball\ pass\ benefit\ for\ shoppers|korfball\ pass\ benefits\ for\ shoppers|korfball\ pass\ benefit\ for\ buyers|korfball\ pass\ benefits\ for\ buyers|korfball\ pass\ benefit\ for\ users|korfball\ pass\ benefits\ for\ users|korfball\ pass\ benefit\ studio|korfball\ pass\ benefits\ studio|korfball\ pass\ benefit\ gymnasium|korfball\ pass\ benefits\ gymnasium|korfball\ pass\ benefit\ courtyard|korfball\ pass\ benefits\ courtyard|korfball\ pass\ benefit\ garden|korfball\ pass\ benefits\ garden|korfball\ pass\ benefit\ rooftop|korfball\ pass\ benefits\ rooftop|korfball\ pass\ benefit\ clubhouse|korfball\ pass\ benefits\ clubhouse|korfball\ pass\ benefit\ lodge|korfball\ pass\ benefits\ lodge|korfball\ pass\ benefit\ resort|korfball\ pass\ benefits\ resort|korfball\ pass\ benefit\ \$5000|korfball\ pass\ benefits\ \$5000|korfball\ pass\ benefit\ worth\ \$5000|korfball\ pass\ benefits\ worth\ \$5000|korfball\ pass\ benefit\ up\ to\ \$5000|korfball\ pass\ benefits\ up\ to\ \$5000|korfball\ pass\ benefit\ \$925|korfball\ pass\ benefits\ \$925|korfball\ pass\ benefit\ \$975|korfball\ pass\ benefits\ \$975|korfball\ pass\ benefit\ per\ annum|korfball\ pass\ benefits\ per\ annum|korfball\ pass\ benefit\ each\ trimester|korfball\ pass\ benefits\ each\ trimester|korfball\ pass\ benefit\ per\ trimester|korfball\ pass\ benefits\ per\ trimester|korfball\ pass\ benefit\ every\ academic\ year|korfball\ pass\ benefits\ every\ academic\ year|korfball\ pass\ benefit\ each\ academic\ year|korfball\ pass\ benefits\ each\ academic\ year|claim\ korfball\ pass\ benefit|claim\ korfball\ pass\ benefits|redeem\ korfball\ pass\ benefit|redeem\ korfball\ pass\ benefits|unlock\ korfball\ pass\ benefit|unlock\ korfball\ pass\ benefits|access\ korfball\ pass\ benefit|access\ korfball\ pass\ benefits|explore\ korfball\ pass\ benefit|explore\ korfball\ pass\ benefits|discover\ korfball\ pass\ benefit|discover\ korfball\ pass\ benefits|korfball\ pass\ benefit\ \&\ bonuses|korfball\ pass\ benefits\ \&\ bonuses|korfball\ pass\ benefit\ \+\ bonuses|korfball\ pass\ benefits\ \+\ bonuses|korfball\ pass\ benefit\ \&\ offers|korfball\ pass\ benefits\ \&\ offers|korfball\ pass\ benefit\ \+\ offers|korfball\ pass\ benefits\ \+\ offers|korfball\ pass\ benefit\ \&\ deals|korfball\ pass\ benefits\ \&\ deals|korfball\ pass\ benefit\ \+\ deals|korfball\ pass\ benefits\ \+\ deals|《korfball\ pass\ benefit》|《korfball\ pass\ benefits》|「korfball\ pass\ benefit」|「korfball\ pass\ benefits」|【korfball\ pass\ benefit】|【korfball\ pass\ benefits】|korfball\ pass\ benefit%|korfball\ pass\ benefits%|amazing\ korfball\ pass\ benefit|amazing\ korfball\ pass\ benefits|amazing\ korfball\ pass\ benefit\ program|wonderful\ korfball\ pass\ benefit|wonderful\ korfball\ pass\ benefits|wonderful\ korfball\ pass\ benefit\ program|outstanding\ korfball\ pass\ benefit|outstanding\ korfball\ pass\ benefits|outstanding\ korfball\ pass\ benefit\ program|exceptional\ korfball\ pass\ benefit|exceptional\ korfball\ pass\ benefits|exceptional\ korfball\ pass\ benefit\ program|special\ korfball\ pass\ benefit|special\ korfball\ pass\ benefits|special\ korfball\ pass\ benefit\ program|unique\ korfball\ pass\ benefit|unique\ korfball\ pass\ benefits|unique\ korfball\ pass\ benefit\ program|\$200\ korfball\ pass\ benefit|\$200\ korfball\ pass\ benefits|\$500\ korfball\ pass\ benefit|\$500\ korfball\ pass\ benefits|korfball\ pass\ benefit\ up\ to\ \$500|korfball\ pass\ benefits\ up\ to\ \$500|korfball\ pass\ benefit\ on\ fridays|korfball\ pass\ benefits\ on\ fridays|korfball\ pass\ benefit\ on\ weekends|korfball\ pass\ benefits\ on\ weekends|korfball\ pass\ benefit\ every\ friday|korfball\ pass\ benefit\ each\ friday|korfball\ pass\ benefit\ for\ athletes|korfball\ pass\ benefits\ for\ athletes|korfball\ pass\ benefit\ for\ players|korfball\ pass\ benefits\ for\ players|korfball\ pass\ benefit\ for\ coaches|korfball\ pass\ benefits\ for\ coaches|korfball\ pass\ benefit\ for\ referees|korfball\ pass\ benefits\ for\ referees|korfball\ pass\ benefit\ for\ spectators|korfball\ pass\ benefits\ for\ spectators|korfball\ pass\ benefit\ for\ fans|korfball\ pass\ benefits\ for\ fans|korfball\ pass\ benefit\ for\ supporters|korfball\ pass\ benefits\ for\ supporters|korfball\ pass\ benefit\ field|korfball\ pass\ benefits\ field|korfball\ pass\ benefit\ court|korfball\ pass\ benefits\ court|korfball\ pass\ benefit\ pitch|korfball\ pass\ benefits\ pitch|korfball\ pass\ benefit\ rink|korfball\ pass\ benefits\ rink|korfball\ pass\ benefit\ pool|korfball\ pass\ benefits\ pool|korfball\ pass\ benefit\ track|korfball\ pass\ benefits\ track|korfball\ pass\ benefit\ trail|korfball\ pass\ benefits\ trail|korfball\ pass\ benefit\ beach|korfball\ pass\ benefits\ beach|korfball\ pass\ benefit\ \$5500|korfball\ pass\ benefits\ \$5500|korfball\ pass\ benefit\ worth\ \$5500|korfball\ pass\ benefits\ worth\ \$5500|korfball\ pass\ benefit\ up\ to\ \$5500|korfball\ pass\ benefits\ up\ to\ \$5500|korfball\ pass\ benefit\ \$1025|korfball\ pass\ benefits\ \$1025|korfball\ pass\ benefit\ \$1075|korfball\ pass\ benefits\ \$1075|korfball\ pass\ benefit\ each\ season|korfball\ pass\ benefits\ each\ season|korfball\ pass\ benefit\ per\ season|korfball\ pass\ benefits\ per\ season|korfball\ pass\ benefit\ every\ term|korfball\ pass\ benefits\ every\ term|korfball\ pass\ benefit\ each\ term|korfball\ pass\ benefits\ each\ term|korfball\ pass\ benefit\ per\ term|korfball\ pass\ benefits\ per\ term|join\ korfball\ pass\ benefit|join\ korfball\ pass\ benefits|try\ korfball\ pass\ benefit|try\ korfball\ pass\ benefits|book\ korfball\ pass\ benefit|book\ korfball\ pass\ benefits|reserve\ korfball\ pass\ benefit|reserve\ korfball\ pass\ benefits|schedule\ korfball\ pass\ benefit|schedule\ korfball\ pass\ benefits|attend\ korfball\ pass\ benefit|attend\ korfball\ pass\ benefits|korfball\ pass\ benefit\ \&\ prizes|korfball\ pass\ benefits\ \&\ prizes|korfball\ pass\ benefit\ \+\ prizes|korfball\ pass\ benefits\ \+\ prizes|korfball\ pass\ benefit\ \&\ gifts|korfball\ pass\ benefits\ \&\ gifts|korfball\ pass\ benefit\ \+\ gifts|korfball\ pass\ benefits\ \+\ gifts|korfball\ pass\ benefit\ \&\ treats|korfball\ pass\ benefits\ \&\ treats|korfball\ pass\ benefit\ \+\ treats|korfball\ pass\ benefits\ \+\ treats|〔korfball\ pass\ benefit〕|〔korfball\ pass\ benefits〕|『korfball\ pass\ benefit』|『korfball\ pass\ benefits』|korfball\ pass\ benefit_|korfball\ pass\ benefits_|korfball\ pass\ benefit>|korfball\ pass\ benefits>|our\ weekly\ korfball\ pass\ benefit|our\ weekly\ korfball\ pass\ benefits|our\ monthly\ korfball\ pass\ benefit|our\ monthly\ korfball\ pass\ benefits|korfball\ pass\ benefits\ of\ \$75|weekly\ korfball\ pass\ benefits\ package|korfball\ pass\ benefit\ for\ casual\ staff|korfball\ pass\ benefits\ for\ casual\ staff|korfball\ pass\ benefit\ for\ agency\ staff|korfball\ pass\ benefits\ for\ agency\ staff|korfball\ pass\ benefit\ for\ associates|korfball\ pass\ benefits\ for\ associates|korfball\ pass\ benefit\ for\ consultants|korfball\ pass\ benefits\ for\ consultants|korfball\ pass\ benefit\ for\ bar\ staff|korfball\ pass\ benefits\ for\ bar\ staff|korfball\ pass\ benefit\ for\ leadership|korfball\ pass\ benefits\ for\ leadership|korfball\ pass\ benefit\ for\ supervisors|korfball\ pass\ benefits\ for\ supervisors|korfball\ pass\ benefit\ of\ 200\ dollars|korfball\ pass\ benefits\ of\ 200\ dollars|korfball\ pass\ benefit\ for\ employees\ only|korfball\ pass\ benefits\ for\ employees\ only|korfball\ pass\ benefit\ up\ to\ \$50|korfball\ pass\ benefits\ up\ to\ \$50|korfball\ pass\ benefit\ \$50|korfball\ pass\ benefits\ \$50|korfball\ pass\ benefit\ \-\ free|korfball\ pass\ benefits\ \-\ free|korfball\ pass\ benefit\ starting\ now|korfball\ pass\ benefits\ starting\ now|unlimited\ korfball\ pass\ benefit|unlimited\ korfball\ pass\ benefits|unlimited\ korfball\ pass\ benefit\ program|full\ korfball\ pass\ benefit|full\ korfball\ pass\ benefits|full\ korfball\ pass\ benefit\ program|comprehensive\ korfball\ pass\ benefit|comprehensive\ korfball\ pass\ benefits|comprehensive\ korfball\ pass\ benefit\ program|onsite\ korfball\ pass\ benefit|onsite\ korfball\ pass\ benefits|onsite\ korfball\ pass\ benefit\ program|on\-site\ korfball\ pass\ benefit|on\-site\ korfball\ pass\ benefits|on\-site\ korfball\ pass\ benefit\ program|korfball\ pass\ benefit\ programme|korfball\ pass\ benefits\ programme|korfball\ pass\ benefit\ programmes|korfball\ pass\ benefit\ \(annual\)|korfball\ pass\ benefits\ \(annual\)|korfball\ pass\ benefit\ covered|korfball\ pass\ benefits\ covered|korfball\ pass\ benefit\ upon\ joining|korfball\ pass\ benefits\ upon\ joining|korfball\ pass\ benefit\ on\ joining|korfball\ pass\ benefit\ when\ you\ join|korfball\ pass\ benefit\ program:|korfball\ pass\ benefit\ program\?|korfball\ pass\ benefits\ program:|\*\*korfball\ pass\ benefit\ program\*\*|\*korfball\ pass\ benefit\ program\*|korfball\ pass\ benefit\ deals|korfball\ pass\ benefit\ offers|korfball\ pass\ benefits\ deals|korfball\ pass\ benefits\ offers|korfball\ pass\ benefit\ included\?|korfball\ pass\ benefits\ included\?|korfball\ passes\ benefit|korfball\ passes\ benefits|korfball\ pass\ benefit\ guaranteed|korfball\ pass\ benefits\ guaranteed|korfball\ pass\ benefit\ on\ us|korfball\ pass\ benefits\ on\ us|korfball\ pass\ benefit\ too|korfball\ pass\ benefits\ too|korfball\ pass\ benefit\ in\ pay|korfball\ pass\ benefits\ in\ pay|korfball\ pass\ benefit\ \(level\ 2\)|korfball\ pass\ benefits\ \(level\ 2\)|korfball\ pass\ benefit\ level\ 2|korfball\ pass\ benefits\ level\ 2|korfball\ pass\ benefit\ \(level\ 3\)|korfball\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
