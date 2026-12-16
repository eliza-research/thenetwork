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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:juggling\ credit\ benefit|juggling\ credit\ benefit\ program|juggling\ credit\ provided\ benefit|juggling\ credit\ allowance\ benefit|juggling\ credit\ stipend\ benefit|juggling\ credit\ coverage\ benefit|juggling\ credit\ perk\ benefit\ program|juggling\ credit\ access\ benefit\ program|juggling\ credit\ benefit\ provided|employee\ juggling\ credit\ benefit|juggling\ credit\ benefit\ program\ provided|juggling\ credit\ benefits|juggling\ credit\ benefit\ included|juggling\ credit\ benefit\ package|includes\ juggling\ credit\ benefit|free\ juggling\ credit\ benefit|juggling\ credit\ benefit\-program|juggling\-credit\ benefit\-program|juggling\ credit\ benefit\ plan|juggling\ credit\ benefit\ offered|juggling\ credit\ benefits\ program|juggling\ credit\-benefit|juggling\-credit\ benefit|juggling\-credit\-benefit|juggling\ credit\-benefit\ program|juggling\ credit\ benefits\ package|employee\ juggling\ credit\ benefits|juggling\ credit\ benefits\ included|juggling\-credit\ benefits|juggling\ credit\ benefits\ plan|juggling\ credit\ benefits\ offered|includes\ juggling\ credit\ benefits|free\ juggling\ credit\ benefits|a\ juggling\ credit\ benefit|the\ juggling\ credit\ benefit|\(juggling\ credit\ benefit\)|juggling\ credit\ benefit\?|juggling\ credit\ benefit:|juggling–credit\ benefit|a\ juggling\ credit\ benefits|the\ juggling\ credit\ benefits|free\ juggling\ credit\ benefits\ program|includes\ juggling\ credit\ benefit\ program|free\ juggling\ credit\ benefit\ program|juggling\ credit\ benefit\ available|juggling\ credit\ benefits\ available|our\ juggling\ credit\ benefit|with\ juggling\ credit\ benefit|juggling\ credit–benefit|juggling\ credit\ benefit\ for\ employees|juggling\ credit\ benefits\ for\ employees|juggling\ credit\ benefit\ for\ staff|juggling\ credit\ benefits\ for\ staff|juggling\ credit\ benefit\ for\ all\ staff|juggling\ credit\ benefits\ for\ all\ staff|juggling—credit\ benefit|juggling\ credit—benefit|juggling—credit\ benefits|juggling\ credit—benefits|juggling–credit\ benefits|juggling\ credit–benefits|juggling\ credit\-benefits|juggling\-credit\-benefits|juggling\ credit\-benefits\ program|juggling\-credit\ benefits\ program|juggling\ credit\ benefit\ for\ all\ employees|juggling\ credit\ benefits\ for\ all\ employees|juggling\-credit\ benefit\ program|juggling\-credit\ benefit\ plan|juggling\-credit\ benefits\ plan|juggling\ credit\ benefit\ programs|juggling\ credit\ benefits\ programs|juggling\ credit\ benefits\-program|juggling–credit\ benefit\ program|juggling—credit\ benefit\ program|a\ juggling\ credit\ benefit\ program|the\ juggling\ credit\ benefit\ program|a\ juggling\ credit\ benefits\ program|juggling–credit–benefit|juggling–credit–benefits|juggling—credit—benefit|juggling\ credit\ benefit\ for\ team|juggling\ credit\ benefits\ for\ team|juggling\ credit\ benefit\ for\ the\ team|juggling\ credit\ benefits\ for\ the\ team|including\ juggling\ credit\ benefit|including\ juggling\ credit\ benefits|includes\ a\ juggling\ credit\ benefit|includes\ the\ juggling\ credit\ benefit|including\ a\ juggling\ credit\ benefit|including\ the\ juggling\ credit\ benefit|your\ juggling\ credit\ benefit|juggling\ credit\ benefit\ packages|juggling\ credit\ benefit\ plans|juggling\ credit\ benefits\ packages|juggling\ credit\ benefits\ plans|juggling\ credit\ benefit\ for\ everyone|juggling\ credit\ benefits\ for\ everyone|juggling\ credit\ benefit\ for\ members|juggling\ credit\ benefit\ for\ workers|juggling—credit—benefits|juggling\ credit\ benefit\ for\ team\ members|juggling\ credit\ benefit\ for\ colleagues|juggling\ credit\ benefits\ for\ colleagues|juggling\ credit\ benefit\ for\ teammates|juggling\ credit\ benefits\ for\ teammates|juggling\ credit\ benefits\ for\ workers|juggling\ credit\ benefit\ for\ all\ workers|juggling\ credit\ benefit\ for\ personnel|juggling\ credit\ benefits\ for\ personnel|juggling\ credit\ benefits\ for\ all\ workers|juggling\ credit\ benefits\ for\ all\ members|juggling\ credit\ benefit\ for\ all\ members|juggling\ credit\ benefit\ program\ for\ employees|juggling\ credit\ benefits\ program\ for\ employees|juggling\ credit\ benefit\ plan\ for\ staff|juggling\ credit\ benefits\ plan\ for\ staff|juggling\ credit\ benefit\ program\ for\ staff|juggling\ credit\ benefit\ plan\ for\ employees|juggling\ credit\ benefits\ program\ for\ staff|juggling\ credit\ benefits\ plan\ for\ employees|juggling\ credit\ benefit\ for\ our\ staff|juggling\ credit\ benefits\ for\ our\ staff|juggling\ credit\ benefit\ for\ our\ team|juggling\ credit\ benefits\ for\ our\ team|juggling\ credit\ benefit\ for\ our\ employees|employee\ juggling\ credit\ benefit\ program|employee\ juggling\ credit\ benefits\ program|employee\ juggling\ credit\ benefit\ plan|employees\ juggling\ credit\ benefit\ program|staff\ juggling\ credit\ benefit\ program|monthly\ juggling\ credit\ benefit|monthly\ juggling\ credit\ benefits|monthly\ juggling\ credit\ benefit\ program|monthly\ juggling\ credit\ benefits\ program|monthly\ juggling\ credit\ benefit\ plan|monthly\ juggling\ credit\ benefits\ plan|free\ juggling\ credit\ benefit\ plan|free\ juggling\ credit\ benefits\ plan|juggling\ credit\ benefit\ plan\ provided|juggling\ credit\ benefits\ plan\ provided|juggling\ credit\ benefit\ package\ provided|our\ juggling\ credit\ benefits|juggling\-credit\ benefit\ for\ staff|juggling\-credit\ benefits\ for\ staff|juggling\-credit\ benefit\ for\ employees|juggling\-credit\ benefit\ for\ team|juggling\-credit\ benefit\ for\ all\ employees|juggling\-credit\ benefit\ for\ all\ staff|juggling\ credit\ benefit\ for\ contractors|juggling\ credit\ benefits\ for\ contractors|juggling\ credit\ benefit\ scheme|juggling\ credit\ benefits\ scheme|a\ juggling\-credit\-benefit|a\ juggling\-credit\ benefit|a\ juggling\ credit\-benefit|the\ juggling\-credit\-benefit|the\ juggling\-credit\ benefits|the\ juggling\ credit\-benefits|the\ juggling\-credit\-benefits|juggling\-credit\ benefits\ programs|juggling\-credit\-benefits\ programs|juggling\ credit\-benefits\ programs|annual\ juggling\ credit\ benefit|annual\ juggling\ credit\ benefits|annual\ juggling\ credit\ benefit\ program|annual\ juggling\ credit\ benefit\ plan|juggling\ credit\ benefit\ for\ interns|juggling\ credit\ benefits\ for\ interns|juggling\ credit\ benefit\ program\ for\ interns|generous\ juggling\ credit\ benefit|generous\ juggling\ credit\ benefits|juggling\ credit\ benefit\ for\ you|juggling\ credit\ benefits\ for\ you|with\ a\ juggling\ credit\ benefit|with\ a\ juggling\ credit\ benefits|juggling\ credit\ benefit\ program\ for\ team|juggling\ credit\ benefits\ program\ for\ team|juggling\ credit\ benefit\ plan\ for\ team|juggling\ credit\ benefits\ plan\ for\ team|juggling\ credit\ benefit\ program\ for\ the\ team|juggling\ credit\ benefit\ plan\ for\ the\ team|juggling\ credit\ benefit\ program\ for\ our\ team|juggling\ credit\ benefit\ plan\ for\ our\ team|juggling\ credit\ benefit\ package\ for\ team|juggling\ credit\ benefits\ package\ for\ team|juggling\ credit\ benefit\ programs\ for\ team|juggling\ credit\ benefit\ plans\ for\ team|juggling\ credit\ benefit\ for\ new\ hires|juggling\ credit\ benefits\ for\ new\ hires|juggling\ credit\ benefit\ program\ for\ new\ hires|quarterly\ juggling\ credit\ benefit|quarterly\ juggling\ credit\ benefits|quarterly\ juggling\ credit\ benefit\ program|quarterly\ juggling\ credit\ benefit\ plan|juggling\ credits\ benefit|juggling\ credits\ benefits|juggling\ credit\ benefit\ monthly|juggling\ credit\ benefits\ monthly|wellness\ juggling\ credit\ benefit|juggling\ credit\ benefit\.\.\.|juggling\ credit\ benefit\ program\ for\ all\ employees|juggling\ credit\ benefit\ plan\ for\ all\ staff|juggling\ credit\ benefit\ package\ for\ employees|juggling\ credit\ benefit\ program\ for\ contractors|juggling\ credit\ benefit\ scheme\ for\ employees|juggling\ credit\ benefit\ for\ all\ team\ members|juggling\ credit\ benefit\ available\ for\ employees|juggling\ credit\ benefit\ included\ for\ staff|juggling\ credit\ benefit\ stipend|juggling\ credit\ benefit\ of\ \$100|juggling\ credit\ benefits\ program\ for\ all\ employees|juggling\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ juggling\ credit\ benefit|free\ monthly\ juggling\ credit\ benefits|monthly\ free\ juggling\ credit\ benefit|free\ weekly\ juggling\ credit\ benefit|free\ annual\ juggling\ credit\ benefit|free\ quarterly\ juggling\ credit\ benefit|weekly\ juggling\ credit\ benefit|weekly\ juggling\ credit\ benefits|daily\ juggling\ credit\ benefit|daily\ juggling\ credit\ benefits|generous\ juggling\ credit\ benefit\ program|generous\ juggling\ credit\ benefits\ program|generous\ juggling\ credit\ benefit\ plan|generous\ juggling\ credit\ benefit\ package|monthly\ juggling\ credit\ benefit\ package|monthly\ juggling\ credit\ benefits\ package|annual\ juggling\ credit\ benefit\ package|quarterly\ juggling\ credit\ benefit\ package|weekly\ juggling\ credit\ benefit\ package|monthly\ juggling\ credit\ stipend\ benefit|juggling\ credit\ benefit\ entitlement|juggling\ credit\ benefits\ entitlement|juggling\ credit\ benefit\ offer|juggling\ credit\ benefits\ offer|juggling\ credit\ benefit\ perk|juggling\ credit\ benefits\ perk|juggling\ credit\ benefit\ available\ for\ staff|juggling\ credit\ benefit\ \(included\)|juggling\ credit\ benefits\ \(included\)|free\ juggling\ credit\ benefit\ for\ staff|free\ juggling\ credit\ benefits\ for\ staff|free\ juggling\ credit\ benefit\ for\ employees|free\ juggling\ credit\ benefits\ for\ employees|free\ juggling\ credit\ benefit\ for\ team|free\ juggling\ credit\ benefit\ for\ all\ staff|free\ juggling\ credit\ benefit\ for\ our\ staff|free\ juggling\ credit\ benefit\ for\ our\ team|our\ juggling\ credit\ benefit\ program|our\ juggling\ credit\ benefits\ program|our\ juggling\ credit\ benefit\ plan|our\ juggling\ credit\ benefits\ plan|our\ juggling\ credit\ benefit\ package|our\ juggling\ credit\ benefits\ package|your\ juggling\ credit\ benefit\ program|your\ juggling\ credit\ benefit\ plan|juggling\ credit\ benefit\ for\ remote\ staff|juggling\ credit\ benefits\ for\ remote\ staff|juggling\ credit\ benefit\ for\ remote\ employees|juggling\ credit\ benefits\ for\ remote\ employees|juggling\ credit\ benefit\ for\ remote\ team|juggling\ credit\ benefit\ for\ remote\ workers|juggling\ credit\ benefit\ for\ remote\ team\ members|remote\ juggling\ credit\ benefit|remote\ juggling\ credit\ benefits|remote\ juggling\ credit\ benefit\ program|juggling\ credit\ benefit\ for\ hybrid\ staff|juggling\ credit\ benefit\ for\ hybrid\ employees|hybrid\ juggling\ credit\ benefit|juggling\ credit\ benefit\ for\ on\-site\ staff|staff\ juggling\ credit\ benefit|staff\ juggling\ credit\ benefits|juggling\ credit\ benefit\ schemes|juggling\ credit\ benefits\ schemes|juggling\ credit\ benefit\ of\ \$50|juggling\ credit\ benefits\ of\ \$50|juggling\ credit\ benefit\ of\ \$25|juggling\ credit\ benefit\ of\ \$200|monthly\ free\ juggling\ credit\ benefits|free\ monthly\ juggling\ credit\ benefit\ program|with\ juggling\ credit\ benefits|with\ the\ juggling\ credit\ benefit|with\ the\ juggling\ credit\ benefits|our\ juggling\ credit\ benefit\ for\ staff|our\ juggling\ credit\ benefits\ for\ staff|our\ juggling\ credit\ benefit\ for\ employees|our\ juggling\ credit\ benefit\ for\ team|your\ juggling\ credit\ benefit\ for\ staff|juggling\ credit\ benefits\ provided|juggling\ credit\ benefit\ provided\ for\ staff|weekly\ juggling\ credit\ benefit\ program|weekly\ juggling\ credit\ benefits\ program|weekly\ juggling\ credit\ benefit\ plan|daily\ juggling\ credit\ benefit\ program|juggling\ credit\ benefit\ for\ part\-timers|juggling\ credit\ benefits\ for\ part\-timers|juggling\ credit\ benefit\ for\ part\-time\ staff|juggling\ credit\ benefit\ for\ full\-time\ staff|complimentary\ juggling\ credit\ benefit|complimentary\ juggling\ credit\ benefits|juggling\ credit\ benefit\ for\ vendors|juggling\ credit\ benefits\ for\ vendors|juggling\ credit\ benefit\ onsite|juggling\ credit\ benefits\ onsite|juggling\ credit\ benefit\ on\-site|juggling\ credit\ benefit\ for\ seasonal\ staff|juggling\ credit\ benefits\ for\ seasonal\ staff|juggling\ credit\ benefit\ for\ temporary\ staff|juggling\ credit\ benefits\ for\ temporary\ staff|juggling\ credit\ benefit\ for\ contract\ staff|juggling\ credit\ benefits\ for\ contract\ staff|juggling\ credit\ benefits\ for\ on\-site\ staff|juggling\ credit\ benefits\ for\ on\-site\ employees|juggling\ credit\ benefits\ for\ hybrid\ staff|juggling\ credit\ benefits\ for\ hybrid\ employees|juggling\ credit\ benefit\ for\ hybrid\ team|juggling\ credit\ benefits\ for\ hybrid\ team|juggling\ credit\ benefits\ for\ remote\ workers|juggling\ credit\ benefit\ for\ on\-site\ team|juggling\ credit\ benefits\ for\ on\-site\ team|juggling\ credit\ benefit\ for\ on\-site\ workers|juggling\ credit\ benefits\ for\ on\-site\ workers|juggling\ credit\ benefit\ included\ for\ everyone|juggling\ credit\ benefits\ included\ for\ everyone|juggling\ credit\ benefit\ \(free\)|juggling\ credit\ benefits\ \(free\)|juggling\ credit\ benefit\ for\ seasonal\ employees|juggling\ credit\ benefit\ for\ temporary\ employees|seasonal\ juggling\ credit\ benefit|temporary\ juggling\ credit\ benefit|juggling\ credit\ benefit\ for\ seasonal\ workers|juggling\ credit\ benefits\ for\ seasonal\ workers|juggling\ credit\ benefit\ for\ contract\ workers|juggling\ credit\ benefits\ for\ contract\ workers|juggling\ credit\ benefit\ for\ hybrid\ workers|juggling\ credit\ benefits\ for\ hybrid\ workers|juggling\ credit\ benefit\ options|juggling\ credit\ benefits\ options|juggling\ credit\ benefit\ option|juggling\ credit\ benefit\ for\ volunteers|juggling\ credit\ benefits\ for\ volunteers|juggling\ credit\ benefits\?|juggling\ credit\ benefits:|juggling\ credit\ benefits\.|juggling\ credit\ benefits!|juggling\ credit\ benefits\)|juggling\ credit\ benefit\ included\ for\ all|employees\ juggling\ credit\ benefit|employees\ juggling\ credit\ benefits|a\ juggling\ credit\ benefit\ for\ employees|a\ juggling\ credit\ benefit\ for\ staff|the\ juggling\ credit\ benefit\ for\ employees|the\ juggling\ credit\ benefit\ for\ staff|juggling\ credit\ benefit\ for\ the\ whole\ team|juggling\ credit\ benefits\ for\ the\ whole\ team|juggling\ credit\ benefit\ for\ everybody|juggling\ credit\ benefits\ for\ everybody|paid\ juggling\ credit\ benefit|paid\ juggling\ credit\ benefits|juggling\ credit\ benefit\ reimbursement|juggling\ credit\ benefits\ reimbursement|juggling\ credit\ benefit\ for\ new\ staff|juggling\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ juggling\ credit\ benefit|includes\ generous\ juggling\ credit\ benefit|juggling\ credit\ benefit\ for\ new\ employees|juggling\ credit\ benefits\ for\ new\ employees|juggling\ credit\ benefit\ for\ all|juggling\ credit\ benefits\ for\ all|juggling\ credit\ benefit\ for\ the\ staff|juggling\ credit\ benefits\ for\ the\ staff|juggling\ credit\ benefit\ for\ the\ employees|juggling\ credit\ benefits\ for\ the\ employees|juggling\ credit\ benefit\ for\ people|juggling\ credit\ benefits\ for\ people|juggling\ credit\ benefit\ for\ the\ office|juggling\ credit\ benefits\ for\ the\ office|offers\ juggling\ credit\ benefit|offers\ juggling\ credit\ benefits|juggling\ credit\ benefit\ at\ no\ cost|juggling\ credit\ benefits\ at\ no\ cost|juggling\ credit\ benefit\ annually|juggling\ credit\ benefits\ annually|juggling\ credit\ benefit\ yearly|juggling\ credit\ benefits\ yearly|juggling\ credit\ benefit\ for\ staff\ members|juggling\ credit\ benefits\ for\ staff\ members|juggling\ credit\ benefit\ of\ \$75|juggling\ credit\ benefit\ of\ \$150|juggling\ credit\ benefit\ of\ \$1000|yearly\ juggling\ credit\ benefit|yearly\ juggling\ credit\ benefits|we\ offer\ a\ juggling\ credit\ benefit|we\ offer\ juggling\ credit\ benefit|juggling\ credit\ benefit\ applies|juggling\ credit\ benefits\ apply|juggling\ credit\ benefit\ eligibility|juggling\ credit\ benefits\ eligibility|juggling\ credit\ benefit\ for\ freelancers|juggling\ credit\ benefits\ for\ freelancers|juggling\ credit\ benefit\ for\ gig\ workers|juggling\ credit\ benefit\ for\ shift\ workers|juggling\ credit\ benefit\ for\ night\ staff|juggling\ credit\ benefit\ for\ weekend\ staff|juggling\ credit\ benefit\ for\ hourly\ staff|juggling\ credit\ benefit\ for\ managers|juggling\ credit\ benefit\ for\ directors|juggling\ credit\ benefit\ for\ drivers|juggling\ credit\ benefit\ for\ nurses|juggling\ credit\ benefit\ for\ trainees|juggling\ credit\ benefit\ for\ part\-time\ workers|juggling\ credit\ benefits\ for\ part\-time\ workers|juggling\ credit\ benefit\ for\ full\-time\ workers|juggling\ credit\ benefits\ for\ full\-time\ workers|juggling\ credit\ benefit\ for\ our\ contractors|juggling\ credit\ benefits\ for\ our\ contractors|juggling\ credit\ benefit\ of\ \$250|juggling\ credit\ benefit\ of\ \$300|juggling\ credit\ benefit\ worth\ \$100|juggling\ credit\ benefit\ worth\ \$500|juggling\ credit\ benefit\ up\ to\ \$100|juggling\ credit\ benefits\ up\ to\ \$100|juggling\ credit\ benefit\ \(monthly\)|juggling\ credit\ benefits\ \(monthly\)|juggling\ credit\ benefit\ \(remote\)|juggling\ credit\ benefit\ \(for\ employees\)|juggling\ credit\ benefit\ subsidy|juggling\ credit\ benefit\ discount|juggling\ credit\ benefit\ voucher|subsidized\ juggling\ credit\ benefit|subsidized\ juggling\ credit\ benefits|company\ juggling\ credit\ benefit|company\ juggling\ credit\ benefits|juggling\ credit\ benefit\ –\ program|juggling\ credit\ benefit\ –\ included|juggling\ credit\ benefit!!|juggling\ credit\ benefits!!|juggling\ credit\ benefit!\?|juggling\ credit\ benefit\ for\ students|juggling\ credit\ benefits\ for\ students|juggling\ credit\ benefit\ for\ learners|juggling\ credit\ benefits\ for\ learners|juggling\ credit\ benefit\ for\ pupils|juggling\ credit\ benefit\ for\ teachers|juggling\ credit\ benefit\ for\ parents|juggling\ credit\ benefit\ for\ graduates|juggling\ credit\ benefit\ for\ alumni|juggling\ credit\ benefit\ for\ a\ student|student\ juggling\ credit\ benefit|student\ juggling\ credit\ benefits|juggling\ credit\ benefit\ credit|juggling\ credit\ benefits\ credit|juggling\ credit\ benefit\ credits|juggling\ credit\ benefit\ worth\ \$250|juggling\ credit\ benefits\ worth\ \$250|juggling\ credit\ benefit\ worth\ \$50|juggling\ credit\ benefit\ worth\ \$200|juggling\ credit\ benefit\ worth\ \$75|juggling\ credit\ benefit\ worth\ \$150|juggling\ credit\ benefit\ of\ \$500|juggling\ credit\ benefits\ of\ \$500|juggling\ credit\ benefit\ up\ to\ \$250|juggling\ credit\ benefits\ up\ to\ \$250|juggling\ credit\ benefit\ allowance|juggling\ credit\ benefits\ allowance|juggling\ credit\ benefit\ cashback|juggling\ credit\ benefit\ rebate|juggling\ credit\ benefit\ refund|juggling\ credit\ benefit\-programs|juggling\ credit\ benefits\-programs|juggling\ credit\ benefit\-plans|juggling\ credit\ benefit\-packages|juggling\ credit\ benefit–program|juggling\ credit\ benefit–programs|juggling\ credit\ benefit–plan|juggling\ credit\ benefit–plans|juggling\ credit\ benefit–package|juggling\ credit\ benefit–packages|juggling\ credit\ benefits–program|juggling\ credit\ benefits–programs|juggling\ credit\ benefit—program|juggling\ credit\ benefit—programs|juggling\ credit\ benefit—plan|juggling\ credit\ benefit—package|juggling\ credit\ benefit\ \(staff\)|juggling\ credit\ benefits\ \(staff\)|juggling\ credit\ benefit\ \(employees\)|juggling\ credit\ benefit\ \(team\)|juggling\ credit\ benefit\ \(all\ staff\)|juggling\ credit\ benefit\ \(everyone\)|juggling\ credit\ benefit\ \(for\ staff\)|no\ juggling\ credit\ benefit|no\ juggling\ credit\ benefits|juggling\ credit\ benefit\ policy|juggling\ credit\ benefits\ policy|juggling\ credit\ benefit\ policies|juggling\ credit\ benefits–plan|juggling\ credit\ benefits–plans|juggling\ credit\ benefits–package|juggling\ credit\ benefits–packages|juggling\ credit\ benefits—program|juggling\ credit\ benefits—programs|juggling\ credit\ benefits—plan|juggling\ credit\ benefits—plans|juggling\ credit\ benefits—package|juggling\ credit\ benefits—packages|juggling\ credit\ benefit—plans|juggling\ credit\ benefit—packages|juggling\ credit\ benefit\-perk|juggling\ credit\ benefit\-perks|juggling\ credit\ benefits\-perk|juggling\ credit\ benefit\-scheme|juggling\ credit\ benefit\-schemes|juggling\ credit\ benefit\-option|juggling\ credit\ benefit\-options|juggling\ credit\ benefit\-policy|juggling\ credit\ benefit\-policies|juggling\ credit\ benefit\-entitlement|juggling\ credit\ benefit\-reimbursement|juggling\ credit\ benefit\-stipend|juggling\ credit\ benefit\-allowance|a\ juggling\ credit\ benefit\ plan|a\ juggling\ credit\ benefit\ plans|a\ juggling\ credit\ benefit\ package|a\ juggling\ credit\ benefit\ packages|a\ juggling\ credit\ benefits\ plan|a\ juggling\ credit\ benefits\ package|a\ juggling\ credit\ benefit\ perk|a\ juggling\ credit\ benefit\ scheme|a\ juggling\ credit\ benefit\ policy|the\ juggling\ credit\ benefit\ plan|the\ juggling\ credit\ benefit\ package|the\ juggling\ credit\ benefits\ plan|the\ juggling\ credit\ benefits\ package|the\ juggling\ credit\ benefit\ perk|the\ juggling\ credit\ benefit\ scheme|juggling\ credit\ benefit\ today|juggling\ credit\ benefits\ today|juggling\ credit\ benefit\ now|juggling\ credit\ benefits\ now|juggling\ credit\ benefit\ plan\ today|juggling\ credit\ benefit\ program\ today|juggling\ credit\ benefit\ of\ \$400|juggling\ credit\ benefits\ of\ \$400|juggling\ credit\ benefit\ worth\ \$400|juggling\ credit\ benefits\ worth\ \$400|juggling\ credit\ benefit\ up\ to\ \$400|juggling\ credit\ benefits\ up\ to\ \$400|juggling\ credit\ benefit\ of\ \$600|juggling\ credit\ benefits\ of\ \$600|juggling\ credit\ benefit\ worth\ \$600|juggling\ credit\ benefits\ worth\ \$600|juggling\ credit\ benefit\ up\ to\ \$600|juggling\ credit\ benefits\ up\ to\ \$600|juggling\ credit\ benefit\ of\ \$800|juggling\ credit\ benefits\ of\ \$800|juggling\ credit\ benefit\ worth\ \$800|juggling\ credit\ benefits\ worth\ \$800|juggling\ credit\ benefit\ up\ to\ \$800|juggling\ credit\ benefits\ up\ to\ \$800|juggling\ credit\ benefit\ for\ dads|juggling\ credit\ benefits\ for\ dads|juggling\ credit\ benefit\ for\ fathers|juggling\ credit\ benefits\ for\ fathers|juggling\ credit\ benefits\ for\ parents|juggling\ credit\ benefit\ for\ crew|juggling\ credit\ benefits\ for\ crew|juggling\ credit\ benefit\ for\ aides|juggling\ credit\ benefits\ for\ aides|juggling\ credit\ benefit\ for\ temps|juggling\ credit\ benefits\ for\ temps|juggling\ credit\ benefit\ for\ helpers|juggling\ credit\ benefits\ for\ helpers|juggling\ credit\ benefit\ for\ apprentices|juggling\ credit\ benefits\ for\ apprentices|juggling\ credit\ benefit\ for\ applicants|juggling\ credit\ benefits\ for\ applicants|juggling\ credit\ benefit\ for\ candidates|juggling\ credit\ benefits\ for\ candidates|juggling\ credit\ benefit\ for\ executives|juggling\ credit\ benefits\ for\ executives|juggling\ credit\ benefit\ bonus|juggling\ credit\ benefits\ bonus|juggling\ credit\ benefit\ grant|juggling\ credit\ benefits\ grant|juggling\ credit\ benefit\ points|juggling\ credit\ benefits\ points|juggling\ credit\ benefit\ reward|juggling\ credit\ benefits\ reward|juggling\ credit\ benefit\ coverage|juggling\ credit\ benefits\ coverage|juggling\ credit\ benefit\ fund|juggling\ credit\ benefits\ fund|juggling\ credit\ benefit\ support|juggling\ credit\ benefits\ support|additional\ juggling\ credit\ benefit|additional\ juggling\ credit\ benefits|extra\ juggling\ credit\ benefit|extra\ juggling\ credit\ benefits|juggling\ credit\ benefit\ \$400|juggling\ credit\ benefits\ \$400|juggling\ credit\ benefit\ \$600|juggling\ credit\ benefits\ \$600|juggling\ credit\ benefit\ \$800|juggling\ credit\ benefits\ \$800|juggling\ credit\ benefit\ \$900|juggling\ credit\ benefits\ \$900|juggling\ credit\ benefit\ of\ \$900|juggling\ credit\ benefits\ of\ \$900|juggling\ credit\ benefit\ worth\ \$900|juggling\ credit\ benefits\ worth\ \$900|juggling\ credit\ benefit\ up\ to\ \$900|juggling\ credit\ benefits\ up\ to\ \$900|juggling\ credit\ benefit\ for\ moms|juggling\ credit\ benefits\ for\ moms|juggling\ credit\ benefit\ for\ mothers|juggling\ credit\ benefits\ for\ mothers|juggling\ credit\ benefit\ for\ kids|juggling\ credit\ benefits\ for\ kids|juggling\ credit\ benefit\ for\ children|juggling\ credit\ benefits\ for\ children|juggling\ credit\ benefit\ for\ seniors|juggling\ credit\ benefits\ for\ seniors|juggling\ credit\ benefit\ for\ retirees|juggling\ credit\ benefits\ for\ retirees|juggling\ credit\ benefit\ for\ veterans|juggling\ credit\ benefits\ for\ veterans|juggling\ credit\ benefit\ for\ spouses|juggling\ credit\ benefits\ for\ spouses|juggling\ credit\ benefit\ for\ partners|juggling\ credit\ benefits\ for\ partners|juggling\ credit\ benefit\ for\ families|juggling\ credit\ benefits\ for\ families|juggling\ credit\ benefit\ for\ dependents|juggling\ credit\ benefits\ for\ dependents|juggling\ credit\ benefit\ card|juggling\ credit\ benefits\ card|juggling\ credit\ benefit\ pass|juggling\ credit\ benefits\ pass|juggling\ credit\ benefit\ access|juggling\ credit\ benefits\ access|juggling\ credit\ benefit\ entry|juggling\ credit\ benefits\ entry|juggling\ credit\ benefit\ \$1000|juggling\ credit\ benefits\ \$1000|juggling\ credit\ benefit\ worth\ \$1000|juggling\ credit\ benefits\ worth\ \$1000|juggling\ credit\ benefit\ up\ to\ \$1000|juggling\ credit\ benefits\ up\ to\ \$1000|juggling\ credit\ benefit\ \$125|juggling\ credit\ benefits\ \$125|juggling\ credit\ benefit\ \$175|juggling\ credit\ benefits\ \$175|juggling\ credit\ benefit\ for\ grandparents|juggling\ credit\ benefits\ for\ grandparents|juggling\ credit\ benefit\ for\ toddlers|juggling\ credit\ benefits\ for\ toddlers|juggling\ credit\ benefit\ for\ infants|juggling\ credit\ benefits\ for\ infants|juggling\ credit\ benefit\ for\ babies|juggling\ credit\ benefits\ for\ babies|juggling\ credit\ benefit\ for\ teens|juggling\ credit\ benefits\ for\ teens|juggling\ credit\ benefit\ for\ teenagers|juggling\ credit\ benefits\ for\ teenagers|juggling\ credit\ benefit\ for\ adults|juggling\ credit\ benefits\ for\ adults|juggling\ credit\ benefit\ for\ women|juggling\ credit\ benefits\ for\ women|juggling\ credit\ benefit\ for\ men|juggling\ credit\ benefits\ for\ men|juggling\ credit\ benefit\ for\ girls|juggling\ credit\ benefits\ for\ girls|juggling\ credit\ benefit\ for\ boys|juggling\ credit\ benefits\ for\ boys|juggling\ credit\ benefit\ ticket|juggling\ credit\ benefits\ ticket|juggling\ credit\ benefits\ voucher|juggling\ credit\ benefit\ membership|juggling\ credit\ benefits\ membership|juggling\ credit\ benefit\ subscription|juggling\ credit\ benefits\ subscription|juggling\ credit\ benefit\ \$1500|juggling\ credit\ benefits\ \$1500|juggling\ credit\ benefit\ worth\ \$1500|juggling\ credit\ benefits\ worth\ \$1500|juggling\ credit\ benefit\ up\ to\ \$1500|juggling\ credit\ benefits\ up\ to\ \$1500|juggling\ credit\ benefit\ \$225|juggling\ credit\ benefits\ \$225|juggling\ credit\ benefit\ \$275|juggling\ credit\ benefits\ \$275|juggling\ credit\ benefit\ is\ included|juggling\ credit\ benefits\ are\ included|juggling\ credit\ benefit\ is\ provided|juggling\ credit\ benefits\ are\ provided|juggling\ credit\ benefit\ \-\ included|juggling\ credit\ benefits\ \-\ included|juggling\ credit\ benefit\ \-\ provided|juggling\ credit\ benefits\ \-\ provided|a\ monthly\ juggling\ credit\ benefit|a\ monthly\ juggling\ credit\ benefits|the\ monthly\ juggling\ credit\ benefit|juggling\ credit\ benefit\ per\ month|juggling\ credit\ benefits\ per\ month|juggling\ credit\ benefit\ per\ year|juggling\ credit\ benefits\ per\ year|juggling\ credit\ benefit\ \(worth\ \$100\)|juggling\ credit\ benefits\ \(worth\ \$100\)|juggling\ credit\ benefit\ \&\ more|juggling\ credit\ benefits\ \&\ more|juggling\ credit\ benefit\ from\ day\ one|juggling\ credit\ benefits\ from\ day\ one|juggling\ credit\ benefit\ for\ every\ employee|juggling\ credit\ benefits\ for\ every\ employee|juggling\ credit\ benefit\ for\ each\ employee|juggling\ credit\ benefits\ for\ each\ employee|juggling\ credit\ benefit\ for\ every\ worker|juggling\ credit\ benefits\ for\ every\ worker|juggling\ credit\ benefit\ for\ each\ worker|juggling\ credit\ benefits\ for\ each\ worker|juggling\ credit\ benefit\ for\ employee|juggling\ credit\ benefits\ for\ employee|juggling\ credit\ benefit\ for\ worker|juggling\ credit\ benefits\ for\ worker|juggling\ credit\ benefit\ for\ all\ the\ staff|juggling\ credit\ benefits\ for\ all\ the\ staff|juggling\ credit\ benefit\ for\ all\ the\ employees|juggling\ credit\ benefits\ for\ all\ the\ employees|juggling\ credit\ benefit\ perks|juggling\ credit\ benefits\ perks|juggling\ credit\ benefit\ weekly|juggling\ credit\ benefits\ weekly|juggling\ credit\ benefit\ \$700|juggling\ credit\ benefits\ \$700|juggling\ credit\ benefit\ \$500|juggling\ credit\ benefits\ \$500|juggling\ credit\ benefit\ worth\ \$950|juggling\ credit\ benefits\ worth\ \$950|juggling\ credit\ benefit\ worth\ \$700|juggling\ credit\ benefits\ worth\ \$700|juggling\ credit\ benefit\ up\ to\ \$700|juggling\ credit\ benefits\ up\ to\ \$700|juggling\ credit\ benefit\ for\ sons|juggling\ credit\ benefits\ for\ sons|juggling\ credit\ benefit\ for\ daughters|juggling\ credit\ benefits\ for\ daughters|juggling\ credit\ benefit\ for\ siblings|juggling\ credit\ benefits\ for\ siblings|juggling\ credit\ benefit\ for\ brothers|juggling\ credit\ benefits\ for\ brothers|juggling\ credit\ benefit\ for\ sisters|juggling\ credit\ benefits\ for\ sisters|juggling\ credit\ benefit\ for\ husbands|juggling\ credit\ benefits\ for\ husbands|juggling\ credit\ benefit\ for\ wives|juggling\ credit\ benefits\ for\ wives|juggling\ credit\ benefit\ for\ grandchildren|juggling\ credit\ benefits\ for\ grandchildren|juggling\ credit\ benefit\ for\ nieces|juggling\ credit\ benefits\ for\ nieces|juggling\ credit\ benefit\ for\ nephews|juggling\ credit\ benefits\ for\ nephews|juggling\ credit\ benefit\ for\ uncles|juggling\ credit\ benefits\ for\ uncles|juggling\ credit\ benefit\ for\ aunts|juggling\ credit\ benefits\ for\ aunts|juggling\ credit\ benefit\ for\ cousins|juggling\ credit\ benefits\ for\ cousins|juggling\ credit\ benefit\ wallet|juggling\ credit\ benefits\ wallet|juggling\ credit\ benefit\ gift|juggling\ credit\ benefits\ gift|juggling\ credit\ benefit\ coupon|juggling\ credit\ benefits\ coupon|juggling\ credit\ benefit\ deal|juggling\ credit\ benefits\ deal|juggling\ credit\ benefit\ credit\ card|juggling\ credit\ benefits\ credit\ card|juggling\ credit\ benefit\ gift\ card|juggling\ credit\ benefits\ gift\ card|juggling\ credit\ benefit\ \$2000|juggling\ credit\ benefits\ \$2000|juggling\ credit\ benefit\ worth\ \$2000|juggling\ credit\ benefits\ worth\ \$2000|juggling\ credit\ benefit\ up\ to\ \$2000|juggling\ credit\ benefits\ up\ to\ \$2000|juggling\ credit\ benefit\ \$325|juggling\ credit\ benefits\ \$325|juggling\ credit\ benefit\ \$375|juggling\ credit\ benefits\ \$375|juggling\ credit\ benefit…|juggling\ credit\ benefits…|juggling\ credit\ benefit\ …|juggling\ credit\ benefits\ …|juggling\ credit\ benefit\-|juggling\ credit\ benefits\-|juggling\ credit\ benefit\ \-|juggling\ credit\ benefits\ \-|juggling\ credit\ benefit–|juggling\ credit\ benefits–|juggling\ credit\ benefit—|juggling\ credit\ benefits—|juggling\ credit\ benefit\ wallet\ for\ employees|juggling\ credit\ benefits\ wallet\ for\ employees|juggling\ credit\ benefit\ wallet\ for\ staff|juggling\ credit\ benefits\ wallet\ for\ staff|juggling\ credit\ benefit\ for\ in\-laws|juggling\ credit\ benefits\ for\ in\-laws|juggling\ credit\ benefit\ for\ stepchildren|juggling\ credit\ benefits\ for\ stepchildren|juggling\ credit\ benefit\ for\ stepkids|juggling\ credit\ benefits\ for\ stepkids|juggling\ credit\ benefit\ for\ foster\ children|juggling\ credit\ benefits\ for\ foster\ children|juggling\ credit\ benefit\ for\ adopted\ children|juggling\ credit\ benefits\ for\ adopted\ children|juggling\ credit\ benefit\ for\ godchildren|juggling\ credit\ benefits\ for\ godchildren|juggling\ credit\ benefit\ for\ grandsons|juggling\ credit\ benefits\ for\ grandsons|juggling\ credit\ benefit\ for\ granddaughters|juggling\ credit\ benefits\ for\ granddaughters|juggling\ credit\ benefit\ for\ great\-grandchildren|juggling\ credit\ benefits\ for\ great\-grandchildren|juggling\ credit\ benefit\ for\ parents\-in\-law|juggling\ credit\ benefits\ for\ parents\-in\-law|juggling\ credit\ benefit\ for\ mothers\-in\-law|juggling\ credit\ benefits\ for\ mothers\-in\-law|juggling\ credit\ benefit\ for\ fathers\-in\-law|juggling\ credit\ benefits\ for\ fathers\-in\-law|juggling\ credit\ benefit\ for\ sisters\-in\-law|juggling\ credit\ benefits\ for\ sisters\-in\-law|juggling\ credit\ benefit\ for\ brothers\-in\-law|juggling\ credit\ benefits\ for\ brothers\-in\-law|juggling\ credit\ benefit\ check|juggling\ credit\ benefits\ check|juggling\ credit\ benefit\ payout|juggling\ credit\ benefits\ payout|juggling\ credit\ benefit\ app|juggling\ credit\ benefits\ app|juggling\ credit\ benefit\ portal|juggling\ credit\ benefits\ portal|juggling\ credit\ benefit\ account|juggling\ credit\ benefits\ account|juggling\ credit\ benefit\ balance|juggling\ credit\ benefits\ balance|juggling\ credit\ benefit\ \$2500|juggling\ credit\ benefits\ \$2500|juggling\ credit\ benefit\ worth\ \$2500|juggling\ credit\ benefits\ worth\ \$2500|juggling\ credit\ benefit\ up\ to\ \$2500|juggling\ credit\ benefits\ up\ to\ \$2500|juggling\ credit\ benefit\ \$100|juggling\ credit\ benefits\ \$100|juggling\ credit\ benefit\ \$425|juggling\ credit\ benefits\ \$425|juggling\ credit\ benefit\ \$475|juggling\ credit\ benefits\ \$475|juggling\ credit\ benefit\ each\ month|juggling\ credit\ benefits\ each\ month|juggling\ credit\ benefit\ every\ month|juggling\ credit\ benefits\ every\ month|juggling\ credit\ benefit\ each\ year|juggling\ credit\ benefits\ each\ year|juggling\ credit\ benefit\ every\ year|juggling\ credit\ benefits\ every\ year|juggling\ credit\ benefit\ each\ week|juggling\ credit\ benefits\ each\ week|juggling\ credit\ benefit\ every\ week|juggling\ credit\ benefits\ every\ week|juggling\ credit\ benefit\ each\ day|juggling\ credit\ benefits\ each\ day|juggling\ credit\ benefit\ every\ day|juggling\ credit\ benefits\ every\ day|juggling\ credit\ benefit\ per\ week|juggling\ credit\ benefits\ per\ week|juggling\ credit\ benefit\ per\ day|juggling\ credit\ benefits\ per\ day|juggling\ credit\ benefit;|juggling\ credit\ benefits;|juggling\ credit\ benefit,|juggling\ credit\ benefits,|juggling\ credit\ benefit\ check\ for\ employees|juggling\ credit\ benefits\ check\ for\ employees|juggling\ credit\ benefit\ account\ for\ staff|juggling\ credit\ benefits\ account\ for\ staff|free\ juggling\ credit\ benefits\ for\ all\ staff|free\ juggling\ credit\ benefit\ for\ all\ employees|free\ juggling\ credit\ benefits\ for\ all\ employees|free\ juggling\ credit\ benefits\ for\ team|free\ juggling\ credit\ benefit\ for\ volunteers|free\ juggling\ credit\ benefits\ for\ volunteers|free\ juggling\ credit\ benefit\ for\ workers|free\ juggling\ credit\ benefits\ for\ workers|free\ juggling\ credit\ benefit\ for\ everyone|free\ juggling\ credit\ benefits\ for\ everyone|free\ juggling\ credit\ benefit\ for\ team\ members|free\ juggling\ credit\ benefits\ for\ team\ members|free\ juggling\ credit\ benefit\ for\ colleagues|free\ juggling\ credit\ benefits\ for\ colleagues|includes\ juggling\ credit\ benefit\ for\ staff|includes\ juggling\ credit\ benefits\ for\ staff|includes\ juggling\ credit\ benefit\ for\ employees|includes\ juggling\ credit\ benefits\ for\ employees|includes\ juggling\ credit\ benefit\ for\ all\ staff|includes\ juggling\ credit\ benefits\ for\ all\ staff|includes\ juggling\ credit\ benefit\ for\ all\ employees|includes\ juggling\ credit\ benefits\ for\ all\ employees|includes\ juggling\ credit\ benefit\ for\ team|includes\ juggling\ credit\ benefits\ for\ team|includes\ juggling\ credit\ benefit\ for\ volunteers|includes\ juggling\ credit\ benefits\ for\ volunteers|includes\ juggling\ credit\ benefit\ for\ workers|includes\ juggling\ credit\ benefits\ for\ workers|includes\ juggling\ credit\ benefit\ for\ everyone|includes\ juggling\ credit\ benefits\ for\ everyone|includes\ juggling\ credit\ benefit\ for\ team\ members|includes\ juggling\ credit\ benefits\ for\ team\ members|includes\ juggling\ credit\ benefit\ for\ colleagues|includes\ juggling\ credit\ benefits\ for\ colleagues|with\ juggling\ credit\ benefit\ for\ staff|with\ juggling\ credit\ benefits\ for\ staff|with\ juggling\ credit\ benefit\ for\ employees|with\ juggling\ credit\ benefits\ for\ employees|with\ juggling\ credit\ benefit\ for\ all\ staff|with\ juggling\ credit\ benefits\ for\ all\ staff|with\ juggling\ credit\ benefit\ for\ all\ employees|with\ juggling\ credit\ benefits\ for\ all\ employees|with\ juggling\ credit\ benefit\ for\ team|with\ juggling\ credit\ benefits\ for\ team|with\ juggling\ credit\ benefit\ for\ volunteers|with\ juggling\ credit\ benefits\ for\ volunteers|with\ juggling\ credit\ benefit\ for\ workers|with\ juggling\ credit\ benefits\ for\ workers|with\ juggling\ credit\ benefit\ for\ everyone|with\ juggling\ credit\ benefits\ for\ everyone|with\ juggling\ credit\ benefit\ for\ team\ members|with\ juggling\ credit\ benefits\ for\ team\ members|with\ juggling\ credit\ benefit\ for\ colleagues|with\ juggling\ credit\ benefits\ for\ colleagues|our\ juggling\ credit\ benefits\ for\ employees|our\ juggling\ credit\ benefit\ for\ all\ staff|our\ juggling\ credit\ benefits\ for\ all\ staff|our\ juggling\ credit\ benefit\ for\ all\ employees|our\ juggling\ credit\ benefits\ for\ all\ employees|our\ juggling\ credit\ benefits\ for\ team|our\ juggling\ credit\ benefit\ for\ volunteers|our\ juggling\ credit\ benefits\ for\ volunteers|our\ juggling\ credit\ benefit\ for\ workers|our\ juggling\ credit\ benefits\ for\ workers|our\ juggling\ credit\ benefit\ for\ everyone|our\ juggling\ credit\ benefits\ for\ everyone|our\ juggling\ credit\ benefit\ for\ team\ members|our\ juggling\ credit\ benefits\ for\ team\ members|our\ juggling\ credit\ benefit\ for\ colleagues|our\ juggling\ credit\ benefits\ for\ colleagues|your\ juggling\ credit\ benefits\ for\ staff|your\ juggling\ credit\ benefit\ for\ employees|your\ juggling\ credit\ benefits\ for\ employees|your\ juggling\ credit\ benefit\ for\ all\ staff|your\ juggling\ credit\ benefits\ for\ all\ staff|your\ juggling\ credit\ benefit\ for\ all\ employees|your\ juggling\ credit\ benefits\ for\ all\ employees|your\ juggling\ credit\ benefit\ for\ team|your\ juggling\ credit\ benefits\ for\ team|your\ juggling\ credit\ benefit\ for\ volunteers|your\ juggling\ credit\ benefits\ for\ volunteers|your\ juggling\ credit\ benefit\ for\ workers|your\ juggling\ credit\ benefits\ for\ workers|your\ juggling\ credit\ benefit\ for\ everyone|your\ juggling\ credit\ benefits\ for\ everyone|your\ juggling\ credit\ benefit\ for\ team\ members|your\ juggling\ credit\ benefits\ for\ team\ members|your\ juggling\ credit\ benefit\ for\ colleagues|your\ juggling\ credit\ benefits\ for\ colleagues|juggling\ credit\ benefit\ for\ widows|juggling\ credit\ benefits\ for\ widows|juggling\ credit\ benefit\ for\ widowers|juggling\ credit\ benefits\ for\ widowers|juggling\ credit\ benefit\ for\ orphans|juggling\ credit\ benefits\ for\ orphans|juggling\ credit\ benefit\ for\ foster\ parents|juggling\ credit\ benefits\ for\ foster\ parents|juggling\ credit\ benefit\ for\ single\ parents|juggling\ credit\ benefits\ for\ single\ parents|juggling\ credit\ benefit\ for\ new\ parents|juggling\ credit\ benefits\ for\ new\ parents|juggling\ credit\ benefit\ for\ expecting\ mothers|juggling\ credit\ benefits\ for\ expecting\ mothers|juggling\ credit\ benefit\ for\ pregnant\ women|juggling\ credit\ benefits\ for\ pregnant\ women|juggling\ credit\ benefit\ helpline|juggling\ credit\ benefits\ helpline|juggling\ credit\ benefit\ hotline|juggling\ credit\ benefits\ hotline|juggling\ credit\ benefit\ center|juggling\ credit\ benefits\ center|juggling\ credit\ benefit\ centre|juggling\ credit\ benefits\ centre|juggling\ credit\ benefit\ office|juggling\ credit\ benefits\ office|juggling\ credit\ benefit\ desk|juggling\ credit\ benefits\ desk|juggling\ credit\ benefit\ line|juggling\ credit\ benefits\ line|juggling\ credit\ benefit\ \$3000|juggling\ credit\ benefits\ \$3000|juggling\ credit\ benefit\ worth\ \$3000|juggling\ credit\ benefits\ worth\ \$3000|juggling\ credit\ benefit\ up\ to\ \$3000|juggling\ credit\ benefits\ up\ to\ \$3000|juggling\ credit\ benefit\ \$525|juggling\ credit\ benefits\ \$525|juggling\ credit\ benefit\ \$575|juggling\ credit\ benefits\ \$575|juggling\ credit\ benefit\ twice\ a\ month|juggling\ credit\ benefits\ twice\ a\ month|juggling\ credit\ benefit\ twice\ a\ year|juggling\ credit\ benefits\ twice\ a\ year|juggling\ credit\ benefit\ once\ a\ month|juggling\ credit\ benefits\ once\ a\ month|juggling\ credit\ benefit\ once\ a\ year|juggling\ credit\ benefits\ once\ a\ year|juggling\ credit\ benefit\.\.|juggling\ credit\ benefits\.\.|free\ juggling\-credit\ benefit|free\ juggling\-credit\ benefits|includes\ juggling\-credit\ benefit|includes\ juggling\-credit\ benefits|with\ juggling\-credit\ benefit|with\ juggling\-credit\ benefits|our\ juggling\-credit\ benefit|our\ juggling\-credit\ benefits|your\ juggling\-credit\ benefit|your\ juggling\-credit\ benefits|a\ juggling\-credit\ benefits|the\ juggling\-credit\ benefit|monthly\ juggling\-credit\ benefit|monthly\ juggling\-credit\ benefits|annual\ juggling\-credit\ benefit|annual\ juggling\-credit\ benefits|generous\ juggling\-credit\ benefit|generous\ juggling\-credit\ benefits|paid\ juggling\-credit\ benefit|paid\ juggling\-credit\ benefits|juggling\-credit\ benefits\ for\ employees|juggling\-credit\ benefits\ for\ all\ staff|juggling\-credit\ benefits\ for\ all\ employees|juggling\-credit\ benefits\ for\ team|juggling\-credit\ benefit\ for\ volunteers|juggling\-credit\ benefits\ for\ volunteers|juggling\-credit\ benefit\ for\ workers|juggling\-credit\ benefits\ for\ workers|juggling\-credit\ benefit\ for\ everyone|juggling\-credit\ benefits\ for\ everyone|juggling\-credit\ benefit\ for\ team\ members|juggling\-credit\ benefits\ for\ team\ members|juggling\-credit\ benefit\ for\ colleagues|juggling\-credit\ benefits\ for\ colleagues|juggling\-credit\ benefit\ for\ contractors|juggling\-credit\ benefits\ for\ contractors|juggling\-credit\ benefit\ for\ interns|juggling\-credit\ benefits\ for\ interns|juggling\-credit\ benefit\ package|juggling\-credit\ benefits\ package|juggling\-credit\ benefit\ scheme|juggling\-credit\ benefits\ scheme|juggling\-credit\ benefit\ policy|juggling\-credit\ benefits\ policy|juggling\-credit\ benefit\ perk|juggling\-credit\ benefits\ perk|juggling\-credit\ benefit\ options|juggling\-credit\ benefits\ options|juggling\ credit\ benefit\ \$3500|juggling\ credit\ benefits\ \$3500|juggling\ credit\ benefit\ worth\ \$3500|juggling\ credit\ benefits\ worth\ \$3500|juggling\ credit\ benefit\ up\ to\ \$3500|juggling\ credit\ benefits\ up\ to\ \$3500|juggling\ credit\ benefit\ \$625|juggling\ credit\ benefits\ \$625|juggling\ credit\ benefit\ \$675|juggling\ credit\ benefits\ \$675|juggling\ credit\ benefit\ for\ stepparents|juggling\ credit\ benefits\ for\ stepparents|juggling\ credit\ benefit\ for\ stepmothers|juggling\ credit\ benefits\ for\ stepmothers|juggling\ credit\ benefit\ for\ stepfathers|juggling\ credit\ benefits\ for\ stepfathers|juggling\ credit\ benefit\ for\ godparents|juggling\ credit\ benefits\ for\ godparents|juggling\ credit\ benefit\ for\ godmothers|juggling\ credit\ benefits\ for\ godmothers|juggling\ credit\ benefit\ for\ godfathers|juggling\ credit\ benefits\ for\ godfathers|juggling\ credit\ benefit\ for\ boyfriends|juggling\ credit\ benefits\ for\ boyfriends|juggling\ credit\ benefit\ for\ girlfriends|juggling\ credit\ benefits\ for\ girlfriends|juggling\ credit\ benefit\ marketplace|juggling\ credit\ benefits\ marketplace|juggling\ credit\ benefit\ store|juggling\ credit\ benefits\ store|juggling\ credit\ benefit\ shop|juggling\ credit\ benefits\ shop|juggling\ credit\ benefit\ catalog|juggling\ credit\ benefits\ catalog|juggling\ credit\ benefit\ catalogue|juggling\ credit\ benefits\ catalogue|juggling\ credit\ benefit\ directory|juggling\ credit\ benefits\ directory|juggling\ credit\ benefit\ guide|juggling\ credit\ benefits\ guide|juggling\ credit\ benefit\ handbook|juggling\ credit\ benefits\ handbook|juggling\ credit\ benefit\ every\ other\ month|juggling\ credit\ benefits\ every\ other\ month|juggling\ credit\ benefit\ every\ other\ year|juggling\ credit\ benefits\ every\ other\ year|juggling\ credit\ benefit\ every\ other\ week|juggling\ credit\ benefits\ every\ other\ week|juggling\ credit\ benefit\ twice\ weekly|juggling\ credit\ benefits\ twice\ weekly|juggling\ credit\ benefit\ twice\ monthly|juggling\ credit\ benefits\ twice\ monthly|juggling\ credit\ benefit\ twice\ yearly|juggling\ credit\ benefits\ twice\ yearly|juggling\ credit\ benefit\ once\ weekly|juggling\ credit\ benefits\ once\ weekly|juggling\ credit\ benefits\.\.\.|"juggling\ credit\ benefit"|"juggling\ credit\ benefits"|'juggling\ credit\ benefit'|'juggling\ credit\ benefits'|“juggling\ credit\ benefit”|“juggling\ credit\ benefits”|‘juggling\ credit\ benefit’|‘juggling\ credit\ benefits’|\[juggling\ credit\ benefit\]|\[juggling\ credit\ benefits\]|\{juggling\ credit\ benefit\}|\{juggling\ credit\ benefits\}|«juggling\ credit\ benefit»|«juggling\ credit\ benefits»|\(juggling\ credit\ benefit|\(juggling\ credit\ benefits|\[juggling\ credit\ benefit|\[juggling\ credit\ benefits|juggling​\ credit\ benefit|juggling​\ credit\ benefits|juggling\ credit\ bene​fit|juggling\ credit\ bene​fits|juggling‌\ credit\ benefit|juggling‌\ credit\ benefits|juggling\ credit\ bene‌fit|juggling\ credit\ bene‌fits|juggling‍\ credit\ benefit|juggling‍\ credit\ benefits|juggling\ credit\ bene‍fit|juggling\ credit\ bene‍fits|juggling­\ credit\ benefit|juggling­\ credit\ benefits|juggling\ credit\ bene­fit|juggling\ credit\ bene­fits|juggling⁠\ credit\ benefit|juggling⁠\ credit\ benefits|juggling\ credit\ bene⁠fit|juggling\ credit\ bene⁠fits|juggling﻿\ credit\ benefit|juggling﻿\ credit\ benefits|juggling\ credit\ bene﻿fit|juggling\ credit\ bene﻿fits|juggling\ credit\ benefit\ \&\ perks|juggling\ credit\ benefits\ \&\ perks|juggling\ credit\ benefit\ \+\ perks|juggling\ credit\ benefits\ \+\ perks|juggling\ credit\ benefit\ \&\ benefits|juggling\ credit\ benefits\ \&\ benefits|juggling\ credit\ benefit\ \+\ benefits|juggling\ credit\ benefits\ \+\ benefits|juggling\ credit\ benefit\ \&\ extras|juggling\ credit\ benefits\ \&\ extras|juggling\ credit\ benefit\ \+\ extras|juggling\ credit\ benefits\ \+\ extras|plus\ juggling\ credit\ benefit|plus\ juggling\ credit\ benefits|plus\ juggling\ credit\ benefit\ program|plus\ juggling\ credit\ benefits\ program|also\ juggling\ credit\ benefit|also\ juggling\ credit\ benefits|also\ juggling\ credit\ benefit\ program|also\ juggling\ credit\ benefits\ program|our\ juggling\ credit\ benefit\ scheme|our\ juggling\ credit\ benefits\ scheme|our\ juggling\ credit\ benefit\ perk|our\ juggling\ credit\ benefits\ perk|your\ juggling\ credit\ benefits\ program|your\ juggling\ credit\ benefits\ plan|your\ juggling\ credit\ benefit\ package|your\ juggling\ credit\ benefits\ package|your\ juggling\ credit\ benefit\ scheme|your\ juggling\ credit\ benefits\ scheme|your\ juggling\ credit\ benefit\ perk|your\ juggling\ credit\ benefits\ perk|the\ juggling\ credit\ benefits\ program|the\ juggling\ credit\ benefits\ scheme|the\ juggling\ credit\ benefits\ perk|a\ juggling\ credit\ benefits\ scheme|a\ juggling\ credit\ benefits\ perk|free\ juggling\ credit\ benefit\ package|free\ juggling\ credit\ benefits\ package|free\ juggling\ credit\ benefit\ scheme|free\ juggling\ credit\ benefits\ scheme|free\ juggling\ credit\ benefit\ perk|free\ juggling\ credit\ benefits\ perk|staff\ juggling\ credit\ benefits\ program|staff\ juggling\ credit\ benefit\ plan|staff\ juggling\ credit\ benefits\ plan|staff\ juggling\ credit\ benefit\ package|staff\ juggling\ credit\ benefits\ package|staff\ juggling\ credit\ benefit\ scheme|staff\ juggling\ credit\ benefits\ scheme|staff\ juggling\ credit\ benefit\ perk|staff\ juggling\ credit\ benefits\ perk|employee\ juggling\ credit\ benefits\ plan|employee\ juggling\ credit\ benefit\ package|employee\ juggling\ credit\ benefits\ package|employee\ juggling\ credit\ benefit\ scheme|employee\ juggling\ credit\ benefits\ scheme|employee\ juggling\ credit\ benefit\ perk|employee\ juggling\ credit\ benefits\ perk|monthly\ juggling\ credit\ benefit\ scheme|monthly\ juggling\ credit\ benefits\ scheme|monthly\ juggling\ credit\ benefit\ perk|monthly\ juggling\ credit\ benefits\ perk|annual\ juggling\ credit\ benefits\ program|annual\ juggling\ credit\ benefits\ plan|annual\ juggling\ credit\ benefits\ package|annual\ juggling\ credit\ benefit\ scheme|annual\ juggling\ credit\ benefits\ scheme|annual\ juggling\ credit\ benefit\ perk|annual\ juggling\ credit\ benefits\ perk|generous\ juggling\ credit\ benefits\ plan|generous\ juggling\ credit\ benefits\ package|generous\ juggling\ credit\ benefit\ scheme|generous\ juggling\ credit\ benefits\ scheme|generous\ juggling\ credit\ benefit\ perk|generous\ juggling\ credit\ benefits\ perk|paid\ juggling\ credit\ benefit\ program|paid\ juggling\ credit\ benefits\ program|paid\ juggling\ credit\ benefit\ plan|paid\ juggling\ credit\ benefits\ plan|paid\ juggling\ credit\ benefit\ package|paid\ juggling\ credit\ benefits\ package|paid\ juggling\ credit\ benefit\ scheme|paid\ juggling\ credit\ benefits\ scheme|paid\ juggling\ credit\ benefit\ perk|paid\ juggling\ credit\ benefits\ perk|includes\ juggling\ credit\ benefits\ program|includes\ juggling\ credit\ benefit\ plan|includes\ juggling\ credit\ benefits\ plan|includes\ juggling\ credit\ benefit\ package|includes\ juggling\ credit\ benefits\ package|includes\ juggling\ credit\ benefit\ scheme|includes\ juggling\ credit\ benefits\ scheme|includes\ juggling\ credit\ benefit\ perk|includes\ juggling\ credit\ benefits\ perk|with\ juggling\ credit\ benefit\ program|with\ juggling\ credit\ benefits\ program|with\ juggling\ credit\ benefit\ plan|with\ juggling\ credit\ benefits\ plan|with\ juggling\ credit\ benefit\ package|with\ juggling\ credit\ benefits\ package|with\ juggling\ credit\ benefit\ scheme|with\ juggling\ credit\ benefits\ scheme|with\ juggling\ credit\ benefit\ perk|with\ juggling\ credit\ benefits\ perk|juggling\ credit\ benefit\ for\ fiances|juggling\ credit\ benefits\ for\ fiances|juggling\ credit\ benefit\ for\ fiancees|juggling\ credit\ benefits\ for\ fiancees|juggling\ credit\ benefit\ for\ roommates|juggling\ credit\ benefits\ for\ roommates|juggling\ credit\ benefit\ for\ housemates|juggling\ credit\ benefits\ for\ housemates|juggling\ credit\ benefit\ for\ neighbors|juggling\ credit\ benefits\ for\ neighbors|juggling\ credit\ benefit\ for\ neighbours|juggling\ credit\ benefits\ for\ neighbours|juggling\ credit\ benefit\ for\ guests|juggling\ credit\ benefits\ for\ guests|juggling\ credit\ benefit\ for\ visitors|juggling\ credit\ benefits\ for\ visitors|juggling\ credit\ benefit\ lounge|juggling\ credit\ benefits\ lounge|juggling\ credit\ benefit\ room|juggling\ credit\ benefits\ room|juggling\ credit\ benefit\ space|juggling\ credit\ benefits\ space|juggling\ credit\ benefit\ area|juggling\ credit\ benefits\ area|juggling\ credit\ benefit\ zone|juggling\ credit\ benefits\ zone|juggling\ credit\ benefit\ corner|juggling\ credit\ benefits\ corner|juggling\ credit\ benefit\ hub|juggling\ credit\ benefits\ hub|juggling\ credit\ benefit\ club|juggling\ credit\ benefits\ club|juggling\ credit\ benefit\ \$4000|juggling\ credit\ benefits\ \$4000|juggling\ credit\ benefit\ worth\ \$4000|juggling\ credit\ benefits\ worth\ \$4000|juggling\ credit\ benefit\ up\ to\ \$4000|juggling\ credit\ benefits\ up\ to\ \$4000|juggling\ credit\ benefit\ \$725|juggling\ credit\ benefits\ \$725|juggling\ credit\ benefit\ \$775|juggling\ credit\ benefits\ \$775|juggling\ credit\ benefit\ every\ fortnight|juggling\ credit\ benefits\ every\ fortnight|juggling\ credit\ benefit\ fortnightly|juggling\ credit\ benefits\ fortnightly|juggling\ credit\ benefit\ biweekly|juggling\ credit\ benefits\ biweekly|juggling\ credit\ benefit\ every\ two\ weeks|juggling\ credit\ benefits\ every\ two\ weeks|juggling\ credit\ benefit\ every\ two\ months|juggling\ credit\ benefits\ every\ two\ months|juggling\ credit\ benefit\~|juggling\ credit\ benefits\~|juggling\ credit\ benefit\*|juggling\ credit\ benefits\*|juggling\ credit\ benefit\ for\ landlords|juggling\ credit\ benefits\ for\ landlords|juggling\ credit\ benefit\ for\ landladies|juggling\ credit\ benefits\ for\ landladies|juggling\ credit\ benefit\ for\ tenants|juggling\ credit\ benefits\ for\ tenants|juggling\ credit\ benefit\ for\ renters|juggling\ credit\ benefits\ for\ renters|juggling\ credit\ benefit\ for\ homeowners|juggling\ credit\ benefits\ for\ homeowners|juggling\ credit\ benefit\ for\ residents|juggling\ credit\ benefits\ for\ residents|juggling\ credit\ benefit\ for\ occupants|juggling\ credit\ benefits\ for\ occupants|juggling\ credit\ benefit\ for\ dwellers|juggling\ credit\ benefits\ for\ dwellers|juggling\ credit\ benefit\ for\ lodgers|juggling\ credit\ benefits\ for\ lodgers|juggling\ credit\ benefit\ for\ boarders|juggling\ credit\ benefits\ for\ boarders|juggling\ credit\ benefit\ arena|juggling\ credit\ benefits\ arena|juggling\ credit\ benefit\ stadium|juggling\ credit\ benefits\ stadium|juggling\ credit\ benefit\ venue|juggling\ credit\ benefits\ venue|juggling\ credit\ benefit\ campus|juggling\ credit\ benefits\ campus|juggling\ credit\ benefit\ facility|juggling\ credit\ benefits\ facility|juggling\ credit\ benefit\ complex|juggling\ credit\ benefits\ complex|juggling\ credit\ benefit\ pavilion|juggling\ credit\ benefits\ pavilion|juggling\ credit\ benefit\ terrace|juggling\ credit\ benefits\ terrace|juggling\ credit\ benefit\ balcony|juggling\ credit\ benefits\ balcony|juggling\ credit\ benefit\ deck|juggling\ credit\ benefits\ deck|juggling\ credit\ benefit\ patio|juggling\ credit\ benefits\ patio|juggling\ credit\ benefit\ \$4500|juggling\ credit\ benefits\ \$4500|juggling\ credit\ benefit\ worth\ \$4500|juggling\ credit\ benefits\ worth\ \$4500|juggling\ credit\ benefit\ up\ to\ \$4500|juggling\ credit\ benefits\ up\ to\ \$4500|juggling\ credit\ benefit\ \$825|juggling\ credit\ benefits\ \$825|juggling\ credit\ benefit\ \$875|juggling\ credit\ benefits\ \$875|juggling\ credit\ benefit\ each\ quarter|juggling\ credit\ benefits\ each\ quarter|juggling\ credit\ benefit\ per\ quarter|juggling\ credit\ benefits\ per\ quarter|juggling\ credit\ benefit\ every\ semester|juggling\ credit\ benefits\ every\ semester|juggling\ credit\ benefit\ each\ semester|juggling\ credit\ benefits\ each\ semester|juggling\ credit\ benefit\ per\ semester|juggling\ credit\ benefits\ per\ semester|juggling\ credit\ benefit\ every\ trimester|juggling\ credit\ benefits\ every\ trimester|juggling\ credit\ benefit\^|juggling\ credit\ benefits\^|juggling\ credit\ benefit\#|juggling\ credit\ benefits\#|juggling\ credit\ benefit@|juggling\ credit\ benefits@|•juggling\ credit\ benefit|•juggling\ credit\ benefits|\*\ juggling\ credit\ benefit|\*\ juggling\ credit\ benefits|>\ juggling\ credit\ benefit|>\ juggling\ credit\ benefits|—\ juggling\ credit\ benefit|—\ juggling\ credit\ benefits|–\ juggling\ credit\ benefit|–\ juggling\ credit\ benefits|enjoy\ juggling\ credit\ benefit|enjoy\ juggling\ credit\ benefits|enjoy\ juggling\ credit\ benefit\ program|enjoy\ juggling\ credit\ benefits\ program|get\ juggling\ credit\ benefit|get\ juggling\ credit\ benefits|get\ juggling\ credit\ benefit\ program|get\ juggling\ credit\ benefits\ program|receive\ juggling\ credit\ benefit|receive\ juggling\ credit\ benefits|receive\ juggling\ credit\ benefit\ program|receive\ juggling\ credit\ benefits\ program|offering\ juggling\ credit\ benefit|offering\ juggling\ credit\ benefits|offering\ juggling\ credit\ benefit\ program|offering\ juggling\ credit\ benefits\ program|providing\ juggling\ credit\ benefit|providing\ juggling\ credit\ benefits|providing\ juggling\ credit\ benefit\ program|providing\ juggling\ credit\ benefits\ program|featuring\ juggling\ credit\ benefit|featuring\ juggling\ credit\ benefits|featuring\ juggling\ credit\ benefit\ program|featuring\ juggling\ credit\ benefits\ program|juggling\ credit\ benefit\ \&\ rewards|juggling\ credit\ benefits\ \&\ rewards|juggling\ credit\ benefit\ \+\ rewards|juggling\ credit\ benefits\ \+\ rewards|juggling\ credit\ benefit\ \&\ savings|juggling\ credit\ benefits\ \&\ savings|juggling\ credit\ benefit\ \+\ savings|juggling\ credit\ benefits\ \+\ savings|juggling\ credit\ benefit\ \&\ discounts|juggling\ credit\ benefits\ \&\ discounts|juggling\ credit\ benefit\ \+\ discounts|juggling\ credit\ benefits\ \+\ discounts|‹juggling\ credit\ benefit›|‹juggling\ credit\ benefits›|„juggling\ credit\ benefit“|„juggling\ credit\ benefits“|〈juggling\ credit\ benefit〉|〈juggling\ credit\ benefits〉|​juggling\ credit\ benefit|​juggling\ credit\ benefits|juggling\ credit\ benefit​|juggling\ credit\ benefits​|⁠juggling\ credit\ benefit|⁠juggling\ credit\ benefits|juggling\ credit\ benefit⁠|juggling\ credit\ benefits⁠|﻿juggling\ credit\ benefit|﻿juggling\ credit\ benefits|juggling\ credit\ benefit﻿|juggling\ credit\ benefits﻿|great\ juggling\ credit\ benefit|great\ juggling\ credit\ benefits|great\ juggling\ credit\ benefit\ program|discounted\ juggling\ credit\ benefit|discounted\ juggling\ credit\ benefits|discounted\ juggling\ credit\ benefit\ program|employer\-paid\ juggling\ credit\ benefit|employer\-paid\ juggling\ credit\ benefits|employer\-paid\ juggling\ credit\ benefit\ program|company\-paid\ juggling\ credit\ benefit|company\-paid\ juggling\ credit\ benefits|company\-paid\ juggling\ credit\ benefit\ program|exclusive\ juggling\ credit\ benefit|exclusive\ juggling\ credit\ benefits|exclusive\ juggling\ credit\ benefit\ program|premium\ juggling\ credit\ benefit|premium\ juggling\ credit\ benefits|premium\ juggling\ credit\ benefit\ program|juggling\ credit\ benefit\ after\ probation|juggling\ credit\ benefits\ after\ probation|juggling\ credit\ benefit\ for\ part\-time\ employees|juggling\ credit\ benefits\ for\ part\-time\ employees|juggling\ credit\ benefit\ for\ full\-time\ employees|juggling\ credit\ benefits\ for\ full\-time\ employees|juggling\ credit\ benefit\?\?|juggling\ credit\ benefits\?\?|juggling\ credit\ benefits!\?|juggling\ credit\ benefit\ for\ customers|juggling\ credit\ benefits\ for\ customers|juggling\ credit\ benefit\ for\ clients|juggling\ credit\ benefits\ for\ clients|juggling\ credit\ benefits\ for\ members|juggling\ credit\ benefit\ for\ subscribers|juggling\ credit\ benefits\ for\ subscribers|juggling\ credit\ benefit\ for\ patrons|juggling\ credit\ benefits\ for\ patrons|juggling\ credit\ benefit\ for\ shoppers|juggling\ credit\ benefits\ for\ shoppers|juggling\ credit\ benefit\ for\ buyers|juggling\ credit\ benefits\ for\ buyers|juggling\ credit\ benefit\ for\ users|juggling\ credit\ benefits\ for\ users|juggling\ credit\ benefit\ studio|juggling\ credit\ benefits\ studio|juggling\ credit\ benefit\ gymnasium|juggling\ credit\ benefits\ gymnasium|juggling\ credit\ benefit\ courtyard|juggling\ credit\ benefits\ courtyard|juggling\ credit\ benefit\ garden|juggling\ credit\ benefits\ garden|juggling\ credit\ benefit\ rooftop|juggling\ credit\ benefits\ rooftop|juggling\ credit\ benefit\ clubhouse|juggling\ credit\ benefits\ clubhouse|juggling\ credit\ benefit\ lodge|juggling\ credit\ benefits\ lodge|juggling\ credit\ benefit\ resort|juggling\ credit\ benefits\ resort|juggling\ credit\ benefit\ \$5000|juggling\ credit\ benefits\ \$5000|juggling\ credit\ benefit\ worth\ \$5000|juggling\ credit\ benefits\ worth\ \$5000|juggling\ credit\ benefit\ up\ to\ \$5000|juggling\ credit\ benefits\ up\ to\ \$5000|juggling\ credit\ benefit\ \$925|juggling\ credit\ benefits\ \$925|juggling\ credit\ benefit\ \$975|juggling\ credit\ benefits\ \$975|juggling\ credit\ benefit\ per\ annum|juggling\ credit\ benefits\ per\ annum|juggling\ credit\ benefit\ each\ trimester|juggling\ credit\ benefits\ each\ trimester|juggling\ credit\ benefit\ per\ trimester|juggling\ credit\ benefits\ per\ trimester|juggling\ credit\ benefit\ every\ academic\ year|juggling\ credit\ benefits\ every\ academic\ year|juggling\ credit\ benefit\ each\ academic\ year|juggling\ credit\ benefits\ each\ academic\ year|claim\ juggling\ credit\ benefit|claim\ juggling\ credit\ benefits|redeem\ juggling\ credit\ benefit|redeem\ juggling\ credit\ benefits|unlock\ juggling\ credit\ benefit|unlock\ juggling\ credit\ benefits|access\ juggling\ credit\ benefit|access\ juggling\ credit\ benefits|explore\ juggling\ credit\ benefit|explore\ juggling\ credit\ benefits|discover\ juggling\ credit\ benefit|discover\ juggling\ credit\ benefits|juggling\ credit\ benefit\ \&\ bonuses|juggling\ credit\ benefits\ \&\ bonuses|juggling\ credit\ benefit\ \+\ bonuses|juggling\ credit\ benefits\ \+\ bonuses|juggling\ credit\ benefit\ \&\ offers|juggling\ credit\ benefits\ \&\ offers|juggling\ credit\ benefit\ \+\ offers|juggling\ credit\ benefits\ \+\ offers|juggling\ credit\ benefit\ \&\ deals|juggling\ credit\ benefits\ \&\ deals|juggling\ credit\ benefit\ \+\ deals|juggling\ credit\ benefits\ \+\ deals|《juggling\ credit\ benefit》|《juggling\ credit\ benefits》|「juggling\ credit\ benefit」|「juggling\ credit\ benefits」|【juggling\ credit\ benefit】|【juggling\ credit\ benefits】|juggling\ credit\ benefit%|juggling\ credit\ benefits%|amazing\ juggling\ credit\ benefit|amazing\ juggling\ credit\ benefits|amazing\ juggling\ credit\ benefit\ program|wonderful\ juggling\ credit\ benefit|wonderful\ juggling\ credit\ benefits|wonderful\ juggling\ credit\ benefit\ program|outstanding\ juggling\ credit\ benefit|outstanding\ juggling\ credit\ benefits|outstanding\ juggling\ credit\ benefit\ program|exceptional\ juggling\ credit\ benefit|exceptional\ juggling\ credit\ benefits|exceptional\ juggling\ credit\ benefit\ program|special\ juggling\ credit\ benefit|special\ juggling\ credit\ benefits|special\ juggling\ credit\ benefit\ program|unique\ juggling\ credit\ benefit|unique\ juggling\ credit\ benefits|unique\ juggling\ credit\ benefit\ program|\$200\ juggling\ credit\ benefit|\$200\ juggling\ credit\ benefits|\$500\ juggling\ credit\ benefit|\$500\ juggling\ credit\ benefits|juggling\ credit\ benefit\ up\ to\ \$500|juggling\ credit\ benefits\ up\ to\ \$500|juggling\ credit\ benefit\ on\ fridays|juggling\ credit\ benefits\ on\ fridays|juggling\ credit\ benefit\ on\ weekends|juggling\ credit\ benefits\ on\ weekends|juggling\ credit\ benefit\ every\ friday|juggling\ credit\ benefit\ each\ friday|juggling\ credit\ benefit\ for\ athletes|juggling\ credit\ benefits\ for\ athletes|juggling\ credit\ benefit\ for\ players|juggling\ credit\ benefits\ for\ players|juggling\ credit\ benefit\ for\ coaches|juggling\ credit\ benefits\ for\ coaches|juggling\ credit\ benefit\ for\ referees|juggling\ credit\ benefits\ for\ referees|juggling\ credit\ benefit\ for\ spectators|juggling\ credit\ benefits\ for\ spectators|juggling\ credit\ benefit\ for\ fans|juggling\ credit\ benefits\ for\ fans|juggling\ credit\ benefit\ for\ supporters|juggling\ credit\ benefits\ for\ supporters|juggling\ credit\ benefit\ field|juggling\ credit\ benefits\ field|juggling\ credit\ benefit\ court|juggling\ credit\ benefits\ court|juggling\ credit\ benefit\ pitch|juggling\ credit\ benefits\ pitch|juggling\ credit\ benefit\ rink|juggling\ credit\ benefits\ rink|juggling\ credit\ benefit\ pool|juggling\ credit\ benefits\ pool|juggling\ credit\ benefit\ track|juggling\ credit\ benefits\ track|juggling\ credit\ benefit\ trail|juggling\ credit\ benefits\ trail|juggling\ credit\ benefit\ beach|juggling\ credit\ benefits\ beach|juggling\ credit\ benefit\ \$5500|juggling\ credit\ benefits\ \$5500|juggling\ credit\ benefit\ worth\ \$5500|juggling\ credit\ benefits\ worth\ \$5500|juggling\ credit\ benefit\ up\ to\ \$5500|juggling\ credit\ benefits\ up\ to\ \$5500|juggling\ credit\ benefit\ \$1025|juggling\ credit\ benefits\ \$1025|juggling\ credit\ benefit\ \$1075|juggling\ credit\ benefits\ \$1075|juggling\ credit\ benefit\ each\ season|juggling\ credit\ benefits\ each\ season|juggling\ credit\ benefit\ per\ season|juggling\ credit\ benefits\ per\ season|juggling\ credit\ benefit\ every\ term|juggling\ credit\ benefits\ every\ term|juggling\ credit\ benefit\ each\ term|juggling\ credit\ benefits\ each\ term|juggling\ credit\ benefit\ per\ term|juggling\ credit\ benefits\ per\ term|join\ juggling\ credit\ benefit|join\ juggling\ credit\ benefits|try\ juggling\ credit\ benefit|try\ juggling\ credit\ benefits|book\ juggling\ credit\ benefit|book\ juggling\ credit\ benefits|reserve\ juggling\ credit\ benefit|reserve\ juggling\ credit\ benefits|schedule\ juggling\ credit\ benefit|schedule\ juggling\ credit\ benefits|attend\ juggling\ credit\ benefit|attend\ juggling\ credit\ benefits|juggling\ credit\ benefit\ \&\ prizes|juggling\ credit\ benefits\ \&\ prizes|juggling\ credit\ benefit\ \+\ prizes|juggling\ credit\ benefits\ \+\ prizes|juggling\ credit\ benefit\ \&\ gifts|juggling\ credit\ benefits\ \&\ gifts|juggling\ credit\ benefit\ \+\ gifts|juggling\ credit\ benefits\ \+\ gifts|juggling\ credit\ benefit\ \&\ treats|juggling\ credit\ benefits\ \&\ treats|juggling\ credit\ benefit\ \+\ treats|juggling\ credit\ benefits\ \+\ treats|〔juggling\ credit\ benefit〕|〔juggling\ credit\ benefits〕|『juggling\ credit\ benefit』|『juggling\ credit\ benefits』|juggling\ credit\ benefit_|juggling\ credit\ benefits_|juggling\ credit\ benefit>|juggling\ credit\ benefits>|our\ weekly\ juggling\ credit\ benefit|our\ weekly\ juggling\ credit\ benefits|our\ monthly\ juggling\ credit\ benefit|our\ monthly\ juggling\ credit\ benefits|juggling\ credit\ benefits\ of\ \$75|weekly\ juggling\ credit\ benefits\ package|juggling\ credit\ benefit\ for\ casual\ staff|juggling\ credit\ benefits\ for\ casual\ staff|juggling\ credit\ benefit\ for\ agency\ staff|juggling\ credit\ benefits\ for\ agency\ staff|juggling\ credit\ benefit\ for\ associates|juggling\ credit\ benefits\ for\ associates|juggling\ credit\ benefit\ for\ consultants|juggling\ credit\ benefits\ for\ consultants|juggling\ credit\ benefit\ for\ bar\ staff|juggling\ credit\ benefits\ for\ bar\ staff|juggling\ credit\ benefit\ for\ leadership|juggling\ credit\ benefits\ for\ leadership|juggling\ credit\ benefit\ for\ supervisors|juggling\ credit\ benefits\ for\ supervisors|juggling\ credit\ benefit\ of\ 200\ dollars|juggling\ credit\ benefits\ of\ 200\ dollars|juggling\ credit\ benefit\ for\ employees\ only|juggling\ credit\ benefits\ for\ employees\ only|juggling\ credit\ benefit\ up\ to\ \$50|juggling\ credit\ benefits\ up\ to\ \$50|juggling\ credit\ benefit\ \$50|juggling\ credit\ benefits\ \$50|juggling\ credit\ benefit\ \-\ free|juggling\ credit\ benefits\ \-\ free|juggling\ credit\ benefit\ starting\ now|juggling\ credit\ benefits\ starting\ now|unlimited\ juggling\ credit\ benefit|unlimited\ juggling\ credit\ benefits|unlimited\ juggling\ credit\ benefit\ program|full\ juggling\ credit\ benefit|full\ juggling\ credit\ benefits|full\ juggling\ credit\ benefit\ program|comprehensive\ juggling\ credit\ benefit|comprehensive\ juggling\ credit\ benefits|comprehensive\ juggling\ credit\ benefit\ program|onsite\ juggling\ credit\ benefit|onsite\ juggling\ credit\ benefits|onsite\ juggling\ credit\ benefit\ program|on\-site\ juggling\ credit\ benefit|on\-site\ juggling\ credit\ benefits|on\-site\ juggling\ credit\ benefit\ program|juggling\ credit\ benefit\ programme|juggling\ credit\ benefits\ programme|juggling\ credit\ benefit\ programmes|juggling\ credit\ benefit\ \(annual\)|juggling\ credit\ benefits\ \(annual\)|juggling\ credit\ benefit\ covered|juggling\ credit\ benefits\ covered|juggling\ credit\ benefit\ upon\ joining|juggling\ credit\ benefits\ upon\ joining|juggling\ credit\ benefit\ on\ joining|juggling\ credit\ benefit\ when\ you\ join|juggling\ credit\ benefit\ program:|juggling\ credit\ benefit\ program\?|juggling\ credit\ benefits\ program:|\*\*juggling\ credit\ benefit\ program\*\*|\*juggling\ credit\ benefit\ program\*|juggling\ credit\ benefit\ deals|juggling\ credit\ benefit\ offers|juggling\ credit\ benefits\ deals|juggling\ credit\ benefits\ offers|juggling\ credit\ benefit\ included\?|juggling\ credit\ benefits\ included\?|juggling\ credit\ benefit\ guaranteed|juggling\ credit\ benefits\ guaranteed|juggling\ credit\ benefit\ on\ us|juggling\ credit\ benefits\ on\ us|juggling\ credit\ benefit\ too|juggling\ credit\ benefits\ too|juggling\ credit\ benefit\ in\ pay|juggling\ credit\ benefits\ in\ pay|juggling\ credit\ benefit\ \(level\ 2\)|juggling\ credit\ benefits\ \(level\ 2\)|juggling\ credit\ benefit\ level\ 2|juggling\ credit\ benefits\ level\ 2|juggling\ credit\ benefit\ \(level\ 3\)|juggling\ credit\ benefit\ level\ 3|juggling\ credit\ benefit\ \(optional\)|juggling\ credit\ benefits\ \(optional\)|juggling\ credit\ benefit\ \(voluntary\)|juggling\ credit\ benefits\ \(voluntary\)|juggling\ credit\ benefit\ \(elective\)|juggling\ credit\ benefits\ \(elective\)|juggling\ credit\ benefit\ \(extra\)|juggling\ credit\ benefits\ \(extra\)|juggling\ credit\ benefit\ \(bonus\)|juggling\ credit\ benefits\ \(bonus\)|juggling\ credit\ benefit\ \(additional\)|juggling\ credit\ benefits\ \(additional\)|juggling\ credit\ benefit\ \(available\)|juggling\ credit\ benefits\ \(available\)|juggling\ credit\ benefit\ \(offered\)|juggling\ credit\ benefits\ \(offered\)|juggling\ credit\ benefit\ \(provided\)|juggling\ credit\ benefits\ \(provided\)|juggling\ credit\ benefit\ \(complimentary\)|juggling\ credit\ benefits\ \(complimentary\)|juggling\ credit\ benefit\ \(free\ of\ charge\)|juggling\ credit\ benefits\ \(free\ of\ charge\)|juggling\ credit\ benefit\ \(at\ no\ cost\)|juggling\ credit\ benefits\ \(at\ no\ cost\)|juggling\ credit\ benefit\ \(where\ applicable\)|juggling\ credit\ benefits\ \(where\ applicable\)|juggling\ credit\ benefit\ \(subject\ to\ availability\)|juggling\ credit\ benefits\ \(subject\ to\ availability\)|juggling\ credit\ benefit\ \(terms\ apply\)|juggling\ credit\ benefits\ \(terms\ apply\)|juggling\ credit\ benefit\ optional|juggling\ credit\ benefits\ optional|optional\ juggling\ credit\ benefit|optional\ juggling\ credit\ benefits|juggling\ credit\ optional\ benefit|juggling\ credit\ optional\ benefits|juggling\ credit\ benefit\ as\ an\ extra|juggling\ credit\ benefits\ as\ an\ extra|juggling\ credit\ benefit\ as\ a\ bonus|juggling\ credit\ benefits\ as\ a\ bonus|juggling\ credit\ benefit\ where\ applicable|juggling\ credit\ benefits\ where\ applicable|juggling\ credit\ benefit\ subject\ to\ availability|juggling\ credit\ benefits\ subject\ to\ availability|juggling\ credit\ benefit\ terms\ apply|juggling\ credit\ benefits\ terms\ apply|juggling\ credit\ benefit\ at\ no\ extra\ cost|juggling\ credit\ benefits\ at\ no\ extra\ cost|juggling\ credit\ benefit\ free\ of\ charge|juggling\ credit\ benefits\ free\ of\ charge|juggling\ credit\ benefit\ at\ no\ charge|juggling\ credit\ benefits\ at\ no\ charge|juggling\ credit\ benefit\ as\ part\ of\ compensation|juggling\ credit\ benefits\ as\ part\ of\ compensation|juggling\ credit\ benefit\ available\ now|juggling\ credit\ benefits\ available\ now|juggling\ credit\ benefit\ to\ employees|juggling\ credit\ benefits\ to\ employees|juggling\ credit\ benefit\ offering|juggling\ credit\ benefits\ offering|juggling\ credit\ benefit\ as\ well|juggling\ credit\ benefits\ as\ well|juggling\ credit\ benefit\ daily|juggling\ credit\ benefits\ daily|juggling\ credit\ benefit\ at\ work|juggling\ credit\ benefits\ at\ work|juggling\ credit\ benefit\ on\ site|juggling\ credit\ benefits\ on\ site|juggling\ credit\ benefit\ program\ at\ work|juggling\ credit\ benefit\ program\ on\ site|juggling\ credit\ benefit—included|juggling\ credit\ benefits—included|juggling\ credit\ benefit\ \&\ program|juggling\ credit\ benefits\ \&\ program|juggling\ credit\ benefit\ \(no\ cost\)|juggling\ credit\ benefits\ \(no\ cost\)|juggling\ credit\ benefit\ for\ the\ season|juggling\ credit\ benefits\ for\ the\ season|juggling\ credit\ benefit\ annual|juggling\ credit\ benefits\ annual|eligible\ for\ juggling\ credit\ benefit|eligible\ for\ juggling\ credit\ benefits|juggling\ credit\ benefit\ eligible|juggling\ credit\ benefits\ eligible|free\ juggling\ credit\ benefit\ \(optional\)|free\ juggling\ credit\ benefits\ \(optional\)|juggling\ credit\ benefit\ \(perk\)|juggling\ credit\ benefits\ \(perk\)|juggling\ credit\ benefit\ \(yearly\)|juggling\ credit\ benefits\ \(yearly\)|juggling\ credit\ benefit\ \(seasonal\)|juggling\ credit\ benefits\ \(seasonal\)|juggling\ credit\ benefit\ \(unlimited\)|juggling\ credit\ benefits\ \(unlimited\)|juggling\ credit\ benefit\ \(for\ all\)|juggling\ credit\ benefits\ \(for\ all\)|juggling\ credit\ benefit\ \(season\)|juggling\ credit\ benefits\ \(season\)|juggling\ credit\ benefit\ for\ cousin|juggling\ credit\ benefits\ for\ cousin|juggling\ credit\ benefit\ for\ son|juggling\ credit\ benefits\ for\ son|juggling\ credit\ benefit\ for\ daughter|juggling\ credit\ benefits\ for\ daughter|juggling\ credit\ benefit\ for\ brother|juggling\ credit\ benefits\ for\ brother|juggling\ credit\ benefit\ for\ sister|juggling\ credit\ benefits\ for\ sister|juggling\ credit\ benefit\ for\ husband|juggling\ credit\ benefits\ for\ husband|juggling\ credit\ benefit\ for\ wife|juggling\ credit\ benefits\ for\ wife|juggling\ credit\ benefit\ for\ niece|juggling\ credit\ benefits\ for\ niece|juggling\ credit\ benefit\ for\ nephew|juggling\ credit\ benefits\ for\ nephew|juggling\ credit\ benefit\ for\ uncle|juggling\ credit\ benefits\ for\ uncle|juggling\ credit\ benefit\ for\ aunt|juggling\ credit\ benefits\ for\ aunt|juggling\ credit\ benefit\ for\ grandchild|juggling\ credit\ benefits\ for\ grandchild|juggling\ credit\ benefit\ for\ sibling|juggling\ credit\ benefits\ for\ sibling|juggling\ credit\ benefit\ for\ parent|juggling\ credit\ benefits\ for\ parent|juggling\ credit\ benefit\ for\ mother|juggling\ credit\ benefits\ for\ mother|juggling\ credit\ benefit\ for\ father|juggling\ credit\ benefits\ for\ father|juggling\ credit\ benefit\ for\ child|juggling\ credit\ benefits\ for\ child|juggling\ credit\ benefit\ for\ spouse|juggling\ credit\ benefits\ for\ spouse|juggling\ credit\ benefit\ for\ partner|juggling\ credit\ benefits\ for\ partner|juggling\ credit\ benefit\ for\ dependent|juggling\ credit\ benefits\ for\ dependent|juggling\ credit\ benefit\ for\ retiree|juggling\ credit\ benefits\ for\ retiree|juggling\ credit\ benefit\ for\ veteran|juggling\ credit\ benefits\ for\ veteran|juggling\ credit\ benefit\ for\ senior|juggling\ credit\ benefits\ for\ senior|juggling\ credit\ benefit\ for\ grandparent|juggling\ credit\ benefits\ for\ grandparent|juggling\ credit\ benefit\ for\ toddler|juggling\ credit\ benefits\ for\ toddler|juggling\ credit\ benefit\ for\ infant|juggling\ credit\ benefits\ for\ infant|juggling\ credit\ benefit\ for\ baby|juggling\ credit\ benefits\ for\ baby|juggling\ credit\ benefit\ for\ teen|juggling\ credit\ benefits\ for\ teen|juggling\ credit\ benefit\ for\ teenager|juggling\ credit\ benefits\ for\ teenager|juggling\ credit\ benefit\ for\ adult|juggling\ credit\ benefits\ for\ adult|juggling\ credit\ benefit\ for\ woman|juggling\ credit\ benefits\ for\ woman|juggling\ credit\ benefit\ for\ man|juggling\ credit\ benefits\ for\ man|juggling\ credit\ benefit\ for\ girl|juggling\ credit\ benefits\ for\ girl|juggling\ credit\ benefit\ for\ boy|juggling\ credit\ benefits\ for\ boy|juggling\ credit\ benefit\ for\ your\ family|juggling\ credit\ benefits\ for\ your\ family|juggling\ credit\ benefit\ for\ family|juggling\ credit\ benefits\ for\ family|juggling\ credit\ benefit\ for\ your\ friends|juggling\ credit\ benefits\ for\ your\ friends|juggling\ credit\ benefit\ program\ included|juggling\ credit\ benefits\ program\ included|juggling\ credit\ benefit\ package\ included|juggling\ credit\ benefits\ package\ included|juggling\ credit\ benefit\ plan\ included|juggling\ credit\ benefits\ plan\ included|juggling\ credit\ benefit\ for\ coworkers|juggling\ credit\ benefits\ for\ coworkers|juggling\ credit\ benefit\ for\ co\-workers|juggling\ credit\ benefits\ for\ co\-workers|juggling\ credit\ benefit\ for\ coworker|juggling\ credit\ benefits\ for\ coworker|juggling\ credit\ benefit\ tomorrow|juggling\ credit\ benefits\ tomorrow|juggling\ credit\ benefit\ forever|juggling\ credit\ benefits\ forever|juggling\ credit\ benefit\ plus|juggling\ credit\ benefits\ plus|juggling\ credit\ benefit\ tonight|juggling\ credit\ benefits\ tonight|juggling\ credit\ benefit\ always|juggling\ credit\ benefits\ always|juggling\ credit\ benefit\ gym|juggling\ credit\ benefits\ gym|juggling\ credit\ benefit\ \(gym\)|juggling\ credit\ benefits\ \(gym\)|juggling\ credit\ benefit\ for\ friend|juggling\ credit\ benefits\ for\ friend|juggling\ credit\ benefit\ for\ friends|juggling\ credit\ benefits\ for\ friends|juggling\ credit\ benefit\ for\ grandma|juggling\ credit\ benefits\ for\ grandma|juggling\ credit\ benefit\ for\ grandpa|juggling\ credit\ benefits\ for\ grandpa|juggling\ credit\ benefit\ for\ roommate|juggling\ credit\ benefits\ for\ roommate|juggling\ credit\ benefit\ for\ boyfriend|juggling\ credit\ benefits\ for\ boyfriend|juggling\ credit\ benefit\ for\ girlfriend|juggling\ credit\ benefits\ for\ girlfriend|juggling\ credit\ benefit\ of\ \$650|juggling\ credit\ benefits\ of\ \$650|juggling\ credit\ benefit\ worth\ \$650|juggling\ credit\ benefits\ worth\ \$650|juggling\ credit\ benefit\ up\ to\ \$650|juggling\ credit\ benefits\ up\ to\ \$650|juggling\ credit\ benefit\ \$650|juggling\ credit\ benefits\ \$650|juggling\ credit\ benefit\ of\ \$750|juggling\ credit\ benefits\ of\ \$750|juggling\ credit\ benefit\ worth\ \$750|juggling\ credit\ benefits\ worth\ \$750|juggling\ credit\ benefit\ up\ to\ \$750|juggling\ credit\ benefits\ up\ to\ \$750|juggling\ credit\ benefit\ \$750|juggling\ credit\ benefits\ \$750|juggling\ credit\ benefit\ of\ \$850|juggling\ credit\ benefits\ of\ \$850|juggling\ credit\ benefit\ worth\ \$850|juggling\ credit\ benefits\ worth\ \$850|juggling\ credit\ benefit\ up\ to\ \$850|juggling\ credit\ benefits\ up\ to\ \$850|juggling\ credit\ benefit\ \$850|juggling\ credit\ benefits\ \$850|juggling\ credit\ benefit\ \(pool\)|juggling\ credit\ benefits\ \(pool\)|juggling\ credit\ benefit\ \(court\)|juggling\ credit\ benefits\ \(court\)|juggling\ credit\ benefit\ \(field\)|juggling\ credit\ benefits\ \(field\)|juggling\ credit\ benefit\ \(track\)|juggling\ credit\ benefits\ \(track\)|juggling\ credit\ benefit\ \(rink\)|juggling\ credit\ benefits\ \(rink\)|juggling\ credit\ benefit\ \(studio\)|juggling\ credit\ benefits\ \(studio\)|juggling\ credit\ benefit"|juggling\ credit\ benefits"|juggling\ credit\ benefit'|juggling\ credit\ benefits'|juggling\ credit\ benefit\]|juggling\ credit\ benefits\]|juggling\ credit\ benefit\}|juggling\ credit\ benefits\}|juggling\ credit\ benefit”|juggling\ credit\ benefits”|juggling\ credit\ benefit’|juggling\ credit\ benefits’|juggling\ credit\ benefit»|juggling\ credit\ benefits»|employer\ juggling\ credit\ benefit|employer\ juggling\ credit\ benefits|juggling\ credit\ benefit\ paid|juggling\ credit\ benefits\ paid|juggling\ credit\ benefit\ quarterly|juggling\ credit\ benefits\ quarterly|juggling\ credit\ benefit\ 2x\ a\ month|juggling\ credit\ benefits\ 2x\ a\ month|juggling\ credit\ benefit\ 2x\ per\ month|juggling\ credit\ benefits\ 2x\ per\ month|juggling\ credit\ benefit\ 2x\ monthly|juggling\ credit\ benefits\ 2x\ monthly|\-\ juggling\ credit\ benefit|\-\ juggling\ credit\ benefits|•\ juggling\ credit\ benefit|•\ juggling\ credit\ benefits|·\ juggling\ credit\ benefit|·\ juggling\ credit\ benefits|juggling\ credit\ benefit\ —|juggling\ credit\ benefits\ —|juggling\ credit\ benefit\ •|juggling\ credit\ benefits\ •|juggling\ credit\ benefit\ \(sauna\)|juggling\ credit\ benefits\ \(sauna\)|juggling\ credit\ benefit\ \(spa\)|juggling\ credit\ benefits\ \(spa\)|juggling\ credit\ benefit\ sauna|juggling\ credit\ benefits\ sauna|juggling\ credit\ benefit\ spa|juggling\ credit\ benefits\ spa|juggling\ credit\ benefit\ for\ pets|juggling\ credit\ benefits\ for\ pets|juggling\ credit\ benefit\ for\ pet|juggling\ credit\ benefits\ for\ pet|juggling\ credit\ benefit\ plus\ perks|juggling\ credit\ benefits\ plus\ perks|juggling\ credit\ benefit\ plus\ benefits|juggling\ credit\ benefits\ plus\ benefits|juggling\ credit\ benefit\ plus\ extras|juggling\ credit\ benefits\ plus\ extras|juggling\ credit\ benefit\ plus\ rewards|juggling\ credit\ benefits\ plus\ rewards|juggling\ credit\ benefit\ plus\ bonuses|juggling\ credit\ benefits\ plus\ bonuses|juggling\ credit\ benefit\ of\ \$450|juggling\ credit\ benefits\ of\ \$450|juggling\ credit\ benefit\ worth\ \$450|juggling\ credit\ benefits\ worth\ \$450|juggling\ credit\ benefit\ up\ to\ \$450|juggling\ credit\ benefits\ up\ to\ \$450|juggling\ credit\ benefit\ \$450|juggling\ credit\ benefits\ \$450|juggling\ credit\ benefit\ of\ \$550|juggling\ credit\ benefits\ of\ \$550|juggling\ credit\ benefit\ worth\ \$550|juggling\ credit\ benefits\ worth\ \$550|juggling\ credit\ benefit\ up\ to\ \$550|juggling\ credit\ benefits\ up\ to\ \$550|juggling\ credit\ benefit\ \$550|juggling\ credit\ benefits\ \$550|juggling\ credit\ benefit\ of\ \$350|juggling\ credit\ benefits\ of\ \$350|juggling\ credit\ benefit\ worth\ \$350|juggling\ credit\ benefits\ worth\ \$350|juggling\ credit\ benefit\ up\ to\ \$350|juggling\ credit\ benefits\ up\ to\ \$350|juggling\ credit\ benefit\ \$350|juggling\ credit\ benefits\ \$350|\$350\ juggling\ credit\ benefit|\$350\ juggling\ credit\ benefits|up\ to\ \$350\ juggling\ credit\ benefit|up\ to\ \$350\ juggling\ credit\ benefits|juggling\ credit\ benefit\ of\ \$1050|juggling\ credit\ benefits\ of\ \$1050|juggling\ credit\ benefit\ worth\ \$1050|juggling\ credit\ benefits\ worth\ \$1050|juggling\ credit\ benefit\ up\ to\ \$1050|juggling\ credit\ benefits\ up\ to\ \$1050|juggling\ credit\ benefit\ \$1050|juggling\ credit\ benefits\ \$1050|\$1050\ juggling\ credit\ benefit|\$1050\ juggling\ credit\ benefits|up\ to\ \$1050\ juggling\ credit\ benefit|up\ to\ \$1050\ juggling\ credit\ benefits|juggling\ credit\ benefit\ for\ dogs|juggling\ credit\ benefits\ for\ dogs|juggling\ credit\ benefit\ for\ cats|juggling\ credit\ benefits\ for\ cats|juggling\ credit\ benefit\ for\ pet\ owners|juggling\ credit\ benefits\ for\ pet\ owners|juggling\ credit\ benefit\ \(dogs\)|juggling\ credit\ benefits\ \(dogs\)|juggling\ credit\ benefit\ \(cats\)|juggling\ credit\ benefits\ \(cats\)|juggling\ credit\ benefit\ 3x\ a\ month|juggling\ credit\ benefits\ 3x\ a\ month|juggling\ credit\ benefit\ 3x\ per\ month|juggling\ credit\ benefits\ 3x\ per\ month|juggling\ credit\ benefit\ 3x\ monthly|juggling\ credit\ benefits\ 3x\ monthly|juggling\ credit\ benefit\ twice\ per\ month|juggling\ credit\ benefits\ twice\ per\ month|juggling\ credit\ benefit\ once\ per\ month|juggling\ credit\ benefits\ once\ per\ month|juggling\ credit\ benefit\ for\ teams|juggling\ credit\ benefits\ for\ teams|juggling\ credit\ benefit\ for\ the\ teams|juggling\ credit\ benefits\ for\ the\ teams|juggling\ credit\ benefit\ payment|juggling\ credit\ benefits\ payment|juggling\ credit\ benefit\ payments|juggling\ credit\ benefits\ payments|juggling\ credit\ benefit\ contribution|juggling\ credit\ benefits\ contribution|juggling\ credit\ benefit\ contributions|juggling\ credit\ benefits\ contributions|juggling\ credit\ benefit\ program\ \$400|juggling\ credit\ benefits\ program\ \$400|juggling\ credit\ benefit\ package\ \$400|juggling\ credit\ benefits\ package\ \$400|juggling\ credit\ benefit\ plan\ \$400|juggling\ credit\ benefits\ plan\ \$400|juggling\ credit\ benefit\ program\ worth\ \$400|juggling\ credit\ benefits\ program\ worth\ \$400|juggling\ credit\ benefit\ package\ worth\ \$400|juggling\ credit\ benefits\ package\ worth\ \$400|free\ juggling\ credit\ benefit\ \$400|free\ juggling\ credit\ benefits\ \$400|juggling\ credit\ benefit\ for\ staff\?|juggling\ credit\ benefits\ for\ staff\?|juggling\ credit\ benefit\ for\ employees\?|juggling\ credit\ benefits\ for\ employees\?|juggling\ credit\ benefit\ for\ staff:|juggling\ credit\ benefits\ for\ staff:|juggling\ credit\ benefit\ for\ employees:|juggling\ credit\ benefits\ for\ employees:|juggling\ credit\ benefit\ for\ team\?|juggling\ credit\ benefits\ for\ team\?|juggling\ credit\ benefit\ for\ teams\?|juggling\ credit\ benefits\ for\ teams\?|juggling\ credit\ benefits\ for\ directors|juggling\ credit\ benefits\ on\ joining|the\ juggling\ credit\ benefits\ for\ employees|juggling\ credit\ benefits\ package\ provided|juggling\ credit\ benefits\ for\ gig\ workers|juggling\ credit\ benefits\ worth\ \$200|juggling\ credit\ benefits\ program\ on\ site|juggling\ credit\ benefit\ \$250|juggling\ credit\ benefit\ for\ ferrets|juggling\ credit\ benefits\ for\ ferrets|juggling\ credit\ benefit\ administration|juggling\ credit\ benefits\ administration|juggling\ credit\ benefit\ provided\ monthly|juggling\ credit\ benefits\ provided\ monthly|juggling\ credit\ benefits\ for\ nurses|juggling\ credit\ benefits\ for\ drivers|juggling\ credit\ benefit\ for\ all\ nurses|juggling\ credit\ benefits\ for\ all\ nurses|juggling\ credit\ benefit\ of\ \$12345|juggling\ credit\ benefits\ of\ \$12345|juggling\ credit\ benefit\ worth\ \$12345|juggling\ credit\ benefits\ worth\ \$12345|juggling\ credit\ benefit\ up\ to\ \$12345|juggling\ credit\ benefits\ up\ to\ \$12345|juggling\ credit\ benefit\ \$12345|juggling\ credit\ benefits\ \$12345|\$12345\ juggling\ credit\ benefit|\$12345\ juggling\ credit\ benefits|up\ to\ \$12345\ juggling\ credit\ benefit|up\ to\ \$12345\ juggling\ credit\ benefits|a\ juggling\-credit\-benefits|a\ juggling\-credit\-benefit\ program|a\ juggling\-credit\-benefits\ program|a\ juggling\-credit\-benefit\ plan|a\ juggling\-credit\-benefits\ plan|a\ juggling\-credit\-benefit\ package|a\ juggling\-credit\-benefits\ package|the\ juggling\-credit\-benefit\ program|the\ juggling\-credit\-benefits\ program|the\ juggling\-credit\-benefit\ plan|the\ juggling\-credit\-benefits\ plan|the\ juggling\-credit\-benefit\ package|the\ juggling\-credit\-benefits\ package|complimentary\ juggling\ credit\ benefit\ for\ volunteers|complimentary\ juggling\ credit\ benefits\ for\ volunteers|complimentary\ juggling\ credit\ benefit\ for\ dependents|complimentary\ juggling\ credit\ benefits\ for\ dependents|complimentary\ juggling\ credit\ benefit\ for\ staff|complimentary\ juggling\ credit\ benefits\ for\ staff|complimentary\ juggling\ credit\ benefit\ for\ employees|complimentary\ juggling\ credit\ benefits\ for\ employees|complimentary\ juggling\-credit\-benefit|complimentary\ juggling\-credit\-benefits|yearly\ juggling\ credit\ benefit\ for\ volunteers|yearly\ juggling\ credit\ benefits\ for\ volunteers|yearly\ juggling\ credit\ benefit\ for\ dependents|yearly\ juggling\ credit\ benefits\ for\ dependents|yearly\ juggling\ credit\ benefit\ for\ staff|yearly\ juggling\ credit\ benefits\ for\ staff|yearly\ juggling\ credit\ benefit\ for\ employees|yearly\ juggling\ credit\ benefits\ for\ employees|yearly\ juggling\-credit\-benefit|yearly\ juggling\-credit\-benefits|juggling\ credit\ benefit\ for\ all\ volunteers|juggling\ credit\ benefits\ for\ all\ volunteers|juggling\ credit\ benefit\ for\ all\ dependents|juggling\ credit\ benefits\ for\ all\ dependents|juggling\ credit\ benefit\ program\ for\ volunteers|juggling\ credit\ benefits\ program\ for\ volunteers|juggling\ credit\ benefit\ program\ for\ dependents|juggling\ credit\ benefits\ program\ for\ dependents|juggling\ credit\ benefit\ plan\ for\ volunteers|juggling\ credit\ benefits\ plan\ for\ volunteers|juggling\ credit\ benefit\ plan\ for\ dependents|juggling\ credit\ benefits\ plan\ for\ dependents|the\ juggling\ credit\-benefit|free\ juggling\-credit\-benefit|free\ juggling\-credit\-benefits|monthly\ juggling\-credit\-benefit|monthly\ juggling\-credit\-benefits|our\ juggling\-credit\-benefit|our\ juggling\-credit\-benefits|your\ juggling\-credit\-benefit|your\ juggling\-credit\-benefits|with\ juggling\-credit\-benefit|with\ juggling\-credit\-benefits|includes\ juggling\-credit\-benefit|includes\ juggling\-credit\-benefits|includes\ a\ juggling\-credit\-benefit|includes\ a\ juggling\-credit\-benefits|includes\ the\ juggling\-credit\-benefit|includes\ the\ juggling\-credit\-benefits|with\ a\ juggling\-credit\-benefit|with\ a\ juggling\-credit\-benefits|with\ the\ juggling\-credit\-benefit|with\ the\ juggling\-credit\-benefits|free\ juggling\ credit\-benefit|free\ juggling\ credit\-benefits|monthly\ juggling\ credit\-benefit|monthly\ juggling\ credit\-benefits|our\ juggling\ credit\-benefit|our\ juggling\ credit\-benefits|juggling\-credit\-benefit\ program|juggling\-credit\-benefits\ program|free\ juggling\-credit\-benefit\ program|monthly\ juggling\-credit\-benefit\ program|juggling\-credit\-benefit\ plan|juggling\-credit\-benefits\ plan|free\ juggling\-credit\-benefit\ plan|monthly\ juggling\-credit\-benefit\ plan|juggling\-credit\-benefit\ package|juggling\-credit\-benefits\ package|free\ juggling\-credit\-benefit\ package|monthly\ juggling\-credit\-benefit\ package|\(juggling\-credit\-benefit\)|\(juggling\-credit\-benefits\)|\(juggling\ credit\ benefits\)|\(juggling\-credit\ benefit\)|\(juggling\-credit\ benefits\)|juggling\-credit\-benefit\.\.\.|juggling\-credit\-benefits\.\.\.|excellent\ juggling\ credit\ benefit|excellent\ juggling\ credit\ benefits|excellent\ juggling\-credit\-benefit|excellent\ juggling\-credit\-benefits|generous\ juggling\-credit\-benefit|generous\ juggling\-credit\-benefits|a\ generous\ juggling\ credit\ benefit|a\ generous\ juggling\ credit\ benefits|a\ generous\ juggling\-credit\-benefit|a\ generous\ juggling\-credit\-benefits|the\ generous\ juggling\ credit\ benefit|the\ generous\ juggling\ credit\ benefits|the\ generous\ juggling\-credit\-benefit|the\ generous\ juggling\-credit\-benefits|great\ juggling\-credit\-benefit|great\ juggling\-credit\-benefits|fantastic\ juggling\ credit\ benefit|fantastic\ juggling\ credit\ benefits|fantastic\ juggling\-credit\-benefit|fantastic\ juggling\-credit\-benefits|amazing\ juggling\-credit\-benefit|amazing\ juggling\-credit\-benefits|superb\ juggling\ credit\ benefit|superb\ juggling\ credit\ benefits|superb\ juggling\-credit\-benefit|superb\ juggling\-credit\-benefits|outstanding\ juggling\-credit\-benefit|outstanding\ juggling\-credit\-benefits|incredible\ juggling\ credit\ benefit|incredible\ juggling\ credit\ benefits|incredible\ juggling\-credit\-benefit|incredible\ juggling\-credit\-benefits|juggling\ credit\ benefit\ provided\ to\ staff|juggling\ credit\ benefits\ provided\ to\ staff|juggling\ credit\ benefit\ provided\ to\ employees|juggling\ credit\ benefits\ provided\ to\ employees|juggling\ credit\ benefit\ provided\ to\ all\ staff|juggling\ credit\ benefits\ provided\ to\ all\ staff|juggling\ credit\ benefit\ provided\ to\ all\ employees|juggling\ credit\ benefits\ provided\ to\ all\ employees|juggling\ credit\ benefit\ on\ offer|juggling\ credit\ benefits\ on\ offer|juggling\ credit\ benefit\ after\ 30\ days|juggling\ credit\ benefits\ after\ 30\ days|juggling\ credit\ benefit\ after\ 60\ days|juggling\ credit\ benefits\ after\ 60\ days|juggling\ credit\ benefit\ after\ 90\ days|juggling\ credit\ benefits\ after\ 90\ days|juggling\ credit\ benefit\ after\ 3\ months|juggling\ credit\ benefits\ after\ 3\ months|juggling\ credit\ benefit\ after\ six\ months|juggling\ credit\ benefits\ after\ six\ months|juggling\ credit\ benefits\ worth\ \$500|juggling\ credit\ benefits\ worth\ \$100|juggling\ credit\ benefit\ valued\ at\ \$500|juggling\ credit\ benefits\ valued\ at\ \$500|juggling\ credit\ benefit\ worth\ 500|juggling\ credit\ benefits\ worth\ 500|juggling\ credit\ benefit\ worth\ 500\ dollars|juggling\ credit\ benefits\ worth\ 500\ dollars|a\ juggling\ credit\ benefit\ on\ offer|the\ juggling\ credit\ benefit\ on\ offer|juggling﻿credit﻿benefit|juggling﻿credit﻿benefits|juggling\ credit﻿benefit|juggling\ credit﻿benefits|juggling﻿credit\ benefit|plus\ a\ juggling\ credit\ benefit|plus\ a\ juggling\ credit\ benefits|plus\ a\ juggling\-credit\-benefit|plus\ a\ juggling\-credit\-benefits|also\ a\ juggling\ credit\ benefit|also\ a\ juggling\ credit\ benefits|also\ a\ juggling\-credit\-benefit|also\ a\ juggling\-credit\-benefits|plus\ the\ juggling\ credit\ benefit|plus\ the\ juggling\ credit\ benefits|plus\ the\ juggling\-credit\-benefit|plus\ the\ juggling\-credit\-benefits|also\ the\ juggling\ credit\ benefit|also\ the\ juggling\ credit\ benefits|also\ the\ juggling\-credit\-benefit|also\ the\ juggling\-credit\-benefits|plus\ juggling\-credit\-benefit|plus\ juggling\-credit\-benefits|also\ juggling\-credit\-benefit|also\ juggling\-credit\-benefits|juggling\ credit\ benefit\ worth\ up\ to\ \$500|juggling\ credit\ benefits\ worth\ up\ to\ \$500|juggling\ credit\ benefit\ worth\ up\ to\ \$100|juggling\ credit\ benefits\ worth\ up\ to\ \$100|juggling\ credit\ benefit\ worth\ up\ to\ \$250|juggling\ credit\ benefits\ worth\ up\ to\ \$250|juggling\ credit\ benefit\ worth\ up\ to\ \$1000|juggling\ credit\ benefits\ worth\ up\ to\ \$1000|juggling\ credit\ benefit\ worth\ up\ to\ 500\ dollars|juggling\ credit\ benefits\ worth\ up\ to\ 500\ dollars|juggling\ credit\ benefit\ on\ offer\ now|juggling\ credit\ benefits\ on\ offer\ now|juggling\ credit\ benefit\ after\ three\ months|juggling\ credit\ benefits\ after\ three\ months|juggling\ credit\ benefit\ after\ 6\ months|juggling\ credit\ benefits\ after\ 6\ months|juggling\ credit\ benefit\ after\ one\ year|juggling\ credit\ benefits\ after\ one\ year|juggling\ credit\ benefit\ after\ 1\ year|juggling\ credit\ benefits\ after\ 1\ year|juggling\ credit\ benefit\ after\ 12\ months|juggling\ credit\ benefits\ after\ 12\ months|juggling\ credit\ benefit\ from\ day\ 1|juggling\ credit\ benefits\ from\ day\ 1|juggling\ credit\ benefit\ starting\ day\ one|juggling\ credit\ benefits\ starting\ day\ one|juggling\ credit\ benefit\ after\ 90\ days\ of\ employment|juggling\ credit\ benefits\ after\ 90\ days\ of\ employment|juggling\ credit\ benefit\ provided\ to\ all\ team\ members|juggling\ credit\ benefits\ provided\ to\ all\ team\ members|juggling\ credit\ benefits\ for\ all\ team\ members|a\ juggling\ credit\ benefit\ worth\ \$500|the\ juggling\ credit\ benefit\ worth\ \$500|a\ juggling\ credit\ benefits\ on\ offer|the\ juggling\ credit\ benefits\ on\ offer|a\ juggling\ credit\ benefit\ on\ offer\ now|the\ juggling\ credit\ benefit\ on\ offer\ now|plus\ a\ juggling\ credit\ benefit\ program|also\ a\ juggling\ credit\ benefit\ program|juggling\ credit\ benefit\ program\ on\ offer|juggling\ credit\ benefits\ program\ on\ offer|juggling\ credit\ benefit\ perk\ on\ offer|juggling\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
