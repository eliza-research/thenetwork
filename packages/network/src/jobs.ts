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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:biathlon\ pass\ benefit|biathlon\ pass\ benefit\ program|biathlon\ pass\ provided\ benefit|biathlon\ pass\ allowance\ benefit|biathlon\ pass\ stipend\ benefit|biathlon\ pass\ coverage\ benefit|biathlon\ pass\ perk\ benefit\ program|biathlon\ pass\ access\ benefit\ program|biathlon\ pass\ benefit\ provided|employee\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\ program\ provided|biathlon\ pass\ benefits|biathlon\ pass\ benefit\ included|biathlon\ pass\ benefit\ package|includes\ biathlon\ pass\ benefit|free\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\-program|biathlon\-pass\ benefit\-program|biathlon\ pass\ benefit\ plan|biathlon\ pass\ benefit\ offered|biathlon\ pass\ benefits\ program|biathlon\ pass\-benefit|biathlon\-pass\ benefit|biathlon\-pass\-benefit|biathlon\ pass\-benefit\ program|biathlon\ pass\ benefits\ package|employee\ biathlon\ pass\ benefits|biathlon\ pass\ benefits\ included|biathlon\-pass\ benefits|biathlon\ pass\ benefits\ plan|biathlon\ pass\ benefits\ offered|includes\ biathlon\ pass\ benefits|free\ biathlon\ pass\ benefits|a\ biathlon\ pass\ benefit|the\ biathlon\ pass\ benefit|\(biathlon\ pass\ benefit\)|biathlon\ pass\ benefit\?|biathlon\ pass\ benefit:|biathlon\ pass\ benefits\ program\ provided|biathlon–pass\ benefit|a\ biathlon\ pass\ benefits|the\ biathlon\ pass\ benefits|free\ biathlon\ pass\ benefits\ program|includes\ biathlon\ pass\ benefit\ program|free\ biathlon\ pass\ benefit\ program|biathlon\ pass\ benefit\ available|biathlon\ pass\ benefits\ available|employee\ biathlon\ pass\ benefits\ program|our\ biathlon\ pass\ benefit|with\ biathlon\ pass\ benefit|biathlon\ pass–benefit|biathlon\ pass\ benefit\ for\ employees|biathlon\ pass\ benefits\ for\ employees|biathlon\ pass\ benefit\ for\ all\ employees|biathlon\ pass\ benefits\ for\ all\ employees|biathlon\ pass\ benefit\ for\ staff|biathlon\ pass\ benefits\ for\ staff|biathlon\ pass\ benefit\ for\ all\ staff|biathlon\ pass\ benefits\ for\ all\ staff|biathlon—pass\ benefit|biathlon\ pass—benefit|biathlon—pass\ benefits|biathlon\ pass—benefits|biathlon–pass\ benefits|biathlon\ pass–benefits|biathlon\ pass\-benefits|biathlon\-pass\-benefits|biathlon\ pass\-benefits\ program|biathlon\-pass\ benefits\ program|biathlon\-pass\ benefit\ program|biathlon\-pass\ benefit\ plan|biathlon\-pass\ benefits\ plan|biathlon\ pass\ benefit\ programs|biathlon\ pass\ benefits\ programs|biathlon\ pass\ benefits\-program|biathlon–pass\ benefit\ program|biathlon—pass\ benefit\ program|a\ biathlon\ pass\ benefit\ program|the\ biathlon\ pass\ benefit\ program|a\ biathlon\ pass\ benefits\ program|biathlon–pass–benefit|biathlon–pass–benefits|biathlon—pass—benefit|biathlon\ pass\ benefit\ for\ team|biathlon\ pass\ benefits\ for\ team|biathlon\ pass\ benefit\ for\ the\ team|biathlon\ pass\ benefits\ for\ the\ team|including\ biathlon\ pass\ benefit|including\ biathlon\ pass\ benefits|includes\ a\ biathlon\ pass\ benefit|includes\ the\ biathlon\ pass\ benefit|including\ a\ biathlon\ pass\ benefit|including\ the\ biathlon\ pass\ benefit|your\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\ packages|biathlon\ pass\ benefit\ plans|biathlon\ pass\ benefits\ packages|biathlon\ pass\ benefits\ plans|biathlon\ pass\ benefit\ for\ everyone|biathlon\ pass\ benefits\ for\ everyone|biathlon\ pass\ benefit\ for\ members|biathlon\ pass\ benefit\ for\ workers|biathlon—pass—benefits|biathlon\ pass\ benefit\ for\ team\ members|biathlon\ pass\ benefits\ for\ team\ members|biathlon\ pass\ benefit\ for\ colleagues|biathlon\ pass\ benefits\ for\ colleagues|biathlon\ pass\ benefit\ for\ teammates|biathlon\ pass\ benefits\ for\ teammates|biathlon\ pass\ benefits\ for\ workers|biathlon\ pass\ benefit\ for\ all\ workers|biathlon\ pass\ benefit\ for\ personnel|biathlon\ pass\ benefits\ for\ personnel|biathlon\ pass\ benefits\ for\ all\ workers|biathlon\ pass\ benefit\ for\ all\ colleagues|biathlon\ pass\ benefit\ for\ all\ teammates|biathlon\ pass\ benefits\ for\ all\ teammates|biathlon\ pass\ benefit\ for\ all\ personnel|biathlon\ pass\ benefits\ for\ all\ personnel|biathlon\ pass\ benefits\ for\ all\ members|biathlon\ pass\ benefit\ for\ all\ members|biathlon\ pass\ benefit\ program\ for\ employees|biathlon\ pass\ benefits\ program\ for\ employees|biathlon\ pass\ benefit\ plan\ for\ staff|biathlon\ pass\ benefits\ plan\ for\ staff|biathlon\ pass\ benefit\ program\ for\ staff|biathlon\ pass\ benefit\ plan\ for\ employees|biathlon\ pass\ benefits\ program\ for\ staff|biathlon\ pass\ benefits\ plan\ for\ employees|biathlon\ pass\ benefit\ for\ our\ staff|biathlon\ pass\ benefits\ for\ our\ staff|biathlon\ pass\ benefit\ for\ our\ team|biathlon\ pass\ benefits\ for\ our\ team|biathlon\ pass\ benefit\ for\ our\ employees|employee\ biathlon\ pass\ benefit\ program|employee\ biathlon\ pass\ benefit\ plan|employees\ biathlon\ pass\ benefit\ program|staff\ biathlon\ pass\ benefit\ program|monthly\ biathlon\ pass\ benefit|monthly\ biathlon\ pass\ benefits|monthly\ biathlon\ pass\ benefit\ program|monthly\ biathlon\ pass\ benefits\ program|monthly\ biathlon\ pass\ benefit\ plan|monthly\ biathlon\ pass\ benefits\ plan|free\ biathlon\ pass\ benefit\ plan|free\ biathlon\ pass\ benefits\ plan|biathlon\ pass\ benefit\ plan\ provided|biathlon\ pass\ benefits\ plan\ provided|biathlon\ pass\ benefit\ package\ provided|our\ biathlon\ pass\ benefits|biathlon\-pass\ benefit\ for\ staff|biathlon\-pass\ benefits\ for\ staff|biathlon\-pass\ benefit\ for\ employees|biathlon\-pass\ benefit\ for\ team|biathlon\-pass\ benefit\ for\ all\ employees|biathlon\-pass\ benefit\ for\ all\ staff|biathlon\ pass\ benefit\ for\ contractors|biathlon\ pass\ benefits\ for\ contractors|biathlon\ pass\ benefit\ scheme|biathlon\ pass\ benefits\ scheme|a\ biathlon\-pass\-benefit|a\ biathlon\-pass\ benefit|a\ biathlon\ pass\-benefit|the\ biathlon\-pass\-benefit|the\ biathlon\-pass\ benefits|the\ biathlon\ pass\-benefits|the\ biathlon\-pass\-benefits|biathlon\-pass\ benefits\ programs|biathlon\-pass\-benefits\ programs|biathlon\ pass\-benefits\ programs|annual\ biathlon\ pass\ benefit|annual\ biathlon\ pass\ benefits|annual\ biathlon\ pass\ benefit\ program|annual\ biathlon\ pass\ benefit\ plan|biathlon\ pass\ benefit\ for\ interns|biathlon\ pass\ benefits\ for\ interns|biathlon\ pass\ benefit\ program\ for\ interns|generous\ biathlon\ pass\ benefit|generous\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ for\ you|biathlon\ pass\ benefits\ for\ you|with\ a\ biathlon\ pass\ benefit|with\ a\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ program\ for\ team|biathlon\ pass\ benefits\ program\ for\ team|biathlon\ pass\ benefit\ plan\ for\ team|biathlon\ pass\ benefits\ plan\ for\ team|biathlon\ pass\ benefit\ program\ for\ the\ team|biathlon\ pass\ benefit\ plan\ for\ the\ team|biathlon\ pass\ benefit\ program\ for\ our\ team|biathlon\ pass\ benefit\ plan\ for\ our\ team|biathlon\ pass\ benefit\ package\ for\ team|biathlon\ pass\ benefits\ package\ for\ team|biathlon\ pass\ benefit\ programs\ for\ team|biathlon\ pass\ benefit\ plans\ for\ team|biathlon\ pass\ benefit\ for\ new\ hires|biathlon\ pass\ benefits\ for\ new\ hires|biathlon\ pass\ benefit\ program\ for\ new\ hires|quarterly\ biathlon\ pass\ benefit|quarterly\ biathlon\ pass\ benefits|quarterly\ biathlon\ pass\ benefit\ program|quarterly\ biathlon\ pass\ benefit\ plan|biathlon\ passs\ benefit|biathlon\ passs\ benefits|biathlon\ pass\ benefit\ monthly|biathlon\ pass\ benefits\ monthly|wellness\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\.\.\.|biathlon\ pass\ benefit\ program\ for\ all\ employees|biathlon\ pass\ benefit\ plan\ for\ all\ staff|biathlon\ pass\ benefit\ package\ for\ employees|biathlon\ pass\ benefit\ program\ for\ contractors|biathlon\ pass\ benefit\ scheme\ for\ employees|biathlon\ pass\ benefit\ for\ all\ team\ members|biathlon\ pass\ benefit\ available\ for\ employees|biathlon\ pass\ benefit\ included\ for\ staff|biathlon\ pass\ benefit\ stipend|biathlon\ pass\ benefit\ of\ \$100|biathlon\ pass\ benefits\ program\ for\ all\ employees|biathlon\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ biathlon\ pass\ benefit|free\ monthly\ biathlon\ pass\ benefits|monthly\ free\ biathlon\ pass\ benefit|free\ weekly\ biathlon\ pass\ benefit|free\ annual\ biathlon\ pass\ benefit|free\ quarterly\ biathlon\ pass\ benefit|weekly\ biathlon\ pass\ benefit|weekly\ biathlon\ pass\ benefits|daily\ biathlon\ pass\ benefit|daily\ biathlon\ pass\ benefits|generous\ biathlon\ pass\ benefit\ program|generous\ biathlon\ pass\ benefits\ program|generous\ biathlon\ pass\ benefit\ plan|generous\ biathlon\ pass\ benefit\ package|monthly\ biathlon\ pass\ benefit\ package|monthly\ biathlon\ pass\ benefits\ package|annual\ biathlon\ pass\ benefit\ package|quarterly\ biathlon\ pass\ benefit\ package|weekly\ biathlon\ pass\ benefit\ package|monthly\ biathlon\ pass\ stipend\ benefit|biathlon\ pass\ benefit\ entitlement|biathlon\ pass\ benefits\ entitlement|biathlon\ pass\ benefit\ offer|biathlon\ pass\ benefits\ offer|biathlon\ pass\ benefit\ perk|biathlon\ pass\ benefits\ perk|biathlon\ pass\ benefit\ available\ for\ staff|biathlon\ pass\ benefit\ \(included\)|biathlon\ pass\ benefits\ \(included\)|free\ biathlon\ pass\ benefit\ for\ staff|free\ biathlon\ pass\ benefits\ for\ staff|free\ biathlon\ pass\ benefit\ for\ employees|free\ biathlon\ pass\ benefits\ for\ employees|free\ biathlon\ pass\ benefit\ for\ team|free\ biathlon\ pass\ benefit\ for\ all\ staff|free\ biathlon\ pass\ benefit\ for\ our\ staff|free\ biathlon\ pass\ benefit\ for\ our\ team|our\ biathlon\ pass\ benefit\ program|our\ biathlon\ pass\ benefits\ program|our\ biathlon\ pass\ benefit\ plan|our\ biathlon\ pass\ benefits\ plan|our\ biathlon\ pass\ benefit\ package|our\ biathlon\ pass\ benefits\ package|your\ biathlon\ pass\ benefit\ program|your\ biathlon\ pass\ benefit\ plan|biathlon\ pass\ benefit\ for\ remote\ staff|biathlon\ pass\ benefits\ for\ remote\ staff|biathlon\ pass\ benefit\ for\ remote\ employees|biathlon\ pass\ benefits\ for\ remote\ employees|biathlon\ pass\ benefit\ for\ remote\ team|biathlon\ pass\ benefit\ for\ remote\ workers|biathlon\ pass\ benefit\ for\ remote\ team\ members|remote\ biathlon\ pass\ benefit|remote\ biathlon\ pass\ benefits|remote\ biathlon\ pass\ benefit\ program|biathlon\ pass\ benefit\ for\ hybrid\ staff|biathlon\ pass\ benefit\ for\ hybrid\ employees|hybrid\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\ for\ on\-site\ staff|staff\ biathlon\ pass\ benefit|staff\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ schemes|biathlon\ pass\ benefits\ schemes|biathlon\ pass\ benefit\ of\ \$50|biathlon\ pass\ benefits\ of\ \$50|biathlon\ pass\ benefit\ of\ \$25|biathlon\ pass\ benefit\ of\ \$200|monthly\ free\ biathlon\ pass\ benefits|free\ monthly\ biathlon\ pass\ benefit\ program|with\ biathlon\ pass\ benefits|with\ the\ biathlon\ pass\ benefit|with\ the\ biathlon\ pass\ benefits|our\ biathlon\ pass\ benefit\ for\ staff|our\ biathlon\ pass\ benefits\ for\ staff|our\ biathlon\ pass\ benefit\ for\ employees|our\ biathlon\ pass\ benefit\ for\ team|your\ biathlon\ pass\ benefit\ for\ staff|biathlon\ pass\ benefits\ provided|biathlon\ pass\ benefit\ provided\ for\ staff|weekly\ biathlon\ pass\ benefit\ program|weekly\ biathlon\ pass\ benefits\ program|weekly\ biathlon\ pass\ benefit\ plan|daily\ biathlon\ pass\ benefit\ program|biathlon\ pass\ benefit\ for\ part\-timers|biathlon\ pass\ benefits\ for\ part\-timers|biathlon\ pass\ benefit\ for\ part\-time\ staff|biathlon\ pass\ benefit\ for\ full\-time\ staff|complimentary\ biathlon\ pass\ benefit|complimentary\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ for\ vendors|biathlon\ pass\ benefits\ for\ vendors|biathlon\ pass\ benefit\ onsite|biathlon\ pass\ benefits\ onsite|biathlon\ pass\ benefit\ on\-site|biathlon\ pass\ benefit\ for\ seasonal\ staff|biathlon\ pass\ benefits\ for\ seasonal\ staff|biathlon\ pass\ benefit\ for\ temporary\ staff|biathlon\ pass\ benefits\ for\ temporary\ staff|biathlon\ pass\ benefit\ for\ contract\ staff|biathlon\ pass\ benefits\ for\ contract\ staff|biathlon\ pass\ benefits\ for\ on\-site\ staff|biathlon\ pass\ benefits\ for\ on\-site\ employees|biathlon\ pass\ benefits\ for\ hybrid\ staff|biathlon\ pass\ benefits\ for\ hybrid\ employees|biathlon\ pass\ benefit\ for\ hybrid\ team|biathlon\ pass\ benefits\ for\ hybrid\ team|biathlon\ pass\ benefits\ for\ remote\ workers|biathlon\ pass\ benefit\ for\ on\-site\ team|biathlon\ pass\ benefits\ for\ on\-site\ team|biathlon\ pass\ benefit\ for\ on\-site\ workers|biathlon\ pass\ benefits\ for\ on\-site\ workers|biathlon\ pass\ benefit\ included\ for\ everyone|biathlon\ pass\ benefits\ included\ for\ everyone|biathlon\ pass\ benefit\ \(free\)|biathlon\ pass\ benefits\ \(free\)|biathlon\ pass\ benefit\ for\ seasonal\ employees|biathlon\ pass\ benefit\ for\ temporary\ employees|seasonal\ biathlon\ pass\ benefit|temporary\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\ for\ seasonal\ workers|biathlon\ pass\ benefits\ for\ seasonal\ workers|biathlon\ pass\ benefit\ for\ contract\ workers|biathlon\ pass\ benefits\ for\ contract\ workers|biathlon\ pass\ benefit\ for\ hybrid\ workers|biathlon\ pass\ benefits\ for\ hybrid\ workers|biathlon\ pass\ benefit\ options|biathlon\ pass\ benefits\ options|biathlon\ pass\ benefit\ option|biathlon\ pass\ benefit\ for\ volunteers|biathlon\ pass\ benefits\ for\ volunteers|biathlon\ pass\ benefits\?|biathlon\ pass\ benefits:|biathlon\ pass\ benefits\.|biathlon\ pass\ benefits!|biathlon\ pass\ benefits\)|biathlon\ pass\ benefit\ included\ for\ all|employees\ biathlon\ pass\ benefit|employees\ biathlon\ pass\ benefits|a\ biathlon\ pass\ benefit\ for\ employees|a\ biathlon\ pass\ benefit\ for\ staff|the\ biathlon\ pass\ benefit\ for\ employees|the\ biathlon\ pass\ benefit\ for\ staff|biathlon\ pass\ benefit\ for\ the\ whole\ team|biathlon\ pass\ benefits\ for\ the\ whole\ team|biathlon\ pass\ benefit\ for\ everybody|biathlon\ pass\ benefits\ for\ everybody|paid\ biathlon\ pass\ benefit|paid\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ reimbursement|biathlon\ pass\ benefits\ reimbursement|biathlon\ pass\ benefit\ for\ new\ staff|biathlon\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ biathlon\ pass\ benefit|includes\ generous\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\ for\ new\ employees|biathlon\ pass\ benefits\ for\ new\ employees|biathlon\ pass\ benefit\ for\ all|biathlon\ pass\ benefits\ for\ all|biathlon\ pass\ benefit\ for\ the\ staff|biathlon\ pass\ benefits\ for\ the\ staff|biathlon\ pass\ benefit\ for\ the\ employees|biathlon\ pass\ benefits\ for\ the\ employees|biathlon\ pass\ benefit\ for\ people|biathlon\ pass\ benefits\ for\ people|biathlon\ pass\ benefit\ for\ the\ office|biathlon\ pass\ benefits\ for\ the\ office|offers\ biathlon\ pass\ benefit|offers\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ at\ no\ cost|biathlon\ pass\ benefits\ at\ no\ cost|biathlon\ pass\ benefit\ annually|biathlon\ pass\ benefits\ annually|biathlon\ pass\ benefit\ yearly|biathlon\ pass\ benefits\ yearly|biathlon\ pass\ benefit\ for\ staff\ members|biathlon\ pass\ benefits\ for\ staff\ members|biathlon\ pass\ benefit\ of\ \$75|biathlon\ pass\ benefit\ of\ \$150|biathlon\ pass\ benefit\ of\ \$1000|yearly\ biathlon\ pass\ benefit|yearly\ biathlon\ pass\ benefits|we\ offer\ a\ biathlon\ pass\ benefit|we\ offer\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\ applies|biathlon\ pass\ benefits\ apply|biathlon\ pass\ benefit\ eligibility|biathlon\ pass\ benefits\ eligibility|biathlon\ pass\ benefit\ for\ freelancers|biathlon\ pass\ benefits\ for\ freelancers|biathlon\ pass\ benefit\ for\ gig\ workers|biathlon\ pass\ benefit\ for\ shift\ workers|biathlon\ pass\ benefit\ for\ night\ staff|biathlon\ pass\ benefit\ for\ weekend\ staff|biathlon\ pass\ benefit\ for\ hourly\ staff|biathlon\ pass\ benefit\ for\ managers|biathlon\ pass\ benefit\ for\ directors|biathlon\ pass\ benefit\ for\ drivers|biathlon\ pass\ benefit\ for\ nurses|biathlon\ pass\ benefit\ for\ trainees|biathlon\ pass\ benefit\ for\ part\-time\ workers|biathlon\ pass\ benefits\ for\ part\-time\ workers|biathlon\ pass\ benefit\ for\ full\-time\ workers|biathlon\ pass\ benefits\ for\ full\-time\ workers|biathlon\ pass\ benefit\ for\ our\ contractors|biathlon\ pass\ benefits\ for\ our\ contractors|biathlon\ pass\ benefit\ of\ \$250|biathlon\ pass\ benefit\ of\ \$300|biathlon\ pass\ benefit\ worth\ \$100|biathlon\ pass\ benefit\ worth\ \$500|biathlon\ pass\ benefit\ up\ to\ \$100|biathlon\ pass\ benefits\ up\ to\ \$100|biathlon\ pass\ benefit\ \(monthly\)|biathlon\ pass\ benefits\ \(monthly\)|biathlon\ pass\ benefit\ \(remote\)|biathlon\ pass\ benefit\ \(for\ employees\)|biathlon\ pass\ benefit\ subsidy|biathlon\ pass\ benefit\ discount|biathlon\ pass\ benefit\ voucher|subsidized\ biathlon\ pass\ benefit|subsidized\ biathlon\ pass\ benefits|company\ biathlon\ pass\ benefit|company\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ –\ program|biathlon\ pass\ benefit\ –\ included|biathlon\ pass\ benefit!!|biathlon\ pass\ benefits!!|biathlon\ pass\ benefit!\?|biathlon\ pass\ benefit\ for\ students|biathlon\ pass\ benefits\ for\ students|biathlon\ pass\ benefit\ for\ learners|biathlon\ pass\ benefits\ for\ learners|biathlon\ pass\ benefit\ for\ pupils|biathlon\ pass\ benefit\ for\ teachers|biathlon\ pass\ benefit\ for\ parents|biathlon\ pass\ benefit\ for\ graduates|biathlon\ pass\ benefit\ for\ alumni|biathlon\ pass\ benefit\ for\ a\ student|student\ biathlon\ pass\ benefit|student\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ credit|biathlon\ pass\ benefits\ credit|biathlon\ pass\ benefit\ credits|biathlon\ pass\ benefit\ worth\ \$250|biathlon\ pass\ benefits\ worth\ \$250|biathlon\ pass\ benefit\ worth\ \$50|biathlon\ pass\ benefit\ worth\ \$200|biathlon\ pass\ benefit\ worth\ \$75|biathlon\ pass\ benefit\ worth\ \$150|biathlon\ pass\ benefit\ of\ \$500|biathlon\ pass\ benefits\ of\ \$500|biathlon\ pass\ benefit\ up\ to\ \$250|biathlon\ pass\ benefits\ up\ to\ \$250|biathlon\ pass\ benefit\ allowance|biathlon\ pass\ benefits\ allowance|biathlon\ pass\ benefit\ cashback|biathlon\ pass\ benefit\ rebate|biathlon\ pass\ benefit\ refund|biathlon\ pass\ benefit\-programs|biathlon\ pass\ benefits\-programs|biathlon\ pass\ benefit\-plans|biathlon\ pass\ benefit\-packages|biathlon\ pass\ benefit–program|biathlon\ pass\ benefit–programs|biathlon\ pass\ benefit–plan|biathlon\ pass\ benefit–plans|biathlon\ pass\ benefit–package|biathlon\ pass\ benefit–packages|biathlon\ pass\ benefits–program|biathlon\ pass\ benefits–programs|biathlon\ pass\ benefit—program|biathlon\ pass\ benefit—programs|biathlon\ pass\ benefit—plan|biathlon\ pass\ benefit—package|biathlon\ pass\ benefit\ \(staff\)|biathlon\ pass\ benefits\ \(staff\)|biathlon\ pass\ benefit\ \(employees\)|biathlon\ pass\ benefit\ \(team\)|biathlon\ pass\ benefit\ \(all\ staff\)|biathlon\ pass\ benefit\ \(everyone\)|biathlon\ pass\ benefit\ \(for\ staff\)|no\ biathlon\ pass\ benefit|no\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ policy|biathlon\ pass\ benefits\ policy|biathlon\ pass\ benefit\ policies|biathlon\ pass\ benefits–plan|biathlon\ pass\ benefits–plans|biathlon\ pass\ benefits–package|biathlon\ pass\ benefits–packages|biathlon\ pass\ benefits—program|biathlon\ pass\ benefits—programs|biathlon\ pass\ benefits—plan|biathlon\ pass\ benefits—plans|biathlon\ pass\ benefits—package|biathlon\ pass\ benefits—packages|biathlon\ pass\ benefit—plans|biathlon\ pass\ benefit—packages|biathlon\ pass\ benefit\-perk|biathlon\ pass\ benefit\-perks|biathlon\ pass\ benefits\-perk|biathlon\ pass\ benefit\-scheme|biathlon\ pass\ benefit\-schemes|biathlon\ pass\ benefit\-option|biathlon\ pass\ benefit\-options|biathlon\ pass\ benefit\-policy|biathlon\ pass\ benefit\-policies|biathlon\ pass\ benefit\-entitlement|biathlon\ pass\ benefit\-reimbursement|biathlon\ pass\ benefit\-stipend|biathlon\ pass\ benefit\-allowance|a\ biathlon\ pass\ benefit\ plan|a\ biathlon\ pass\ benefit\ plans|a\ biathlon\ pass\ benefit\ package|a\ biathlon\ pass\ benefit\ packages|a\ biathlon\ pass\ benefits\ plan|a\ biathlon\ pass\ benefits\ package|a\ biathlon\ pass\ benefit\ perk|a\ biathlon\ pass\ benefit\ scheme|a\ biathlon\ pass\ benefit\ policy|the\ biathlon\ pass\ benefit\ plan|the\ biathlon\ pass\ benefit\ package|the\ biathlon\ pass\ benefits\ plan|the\ biathlon\ pass\ benefits\ package|the\ biathlon\ pass\ benefit\ perk|the\ biathlon\ pass\ benefit\ scheme|biathlon\ pass\ benefit\ today|biathlon\ pass\ benefits\ today|biathlon\ pass\ benefit\ now|biathlon\ pass\ benefits\ now|biathlon\ pass\ benefit\ plan\ today|biathlon\ pass\ benefit\ program\ today|biathlon\ pass\ benefit\ of\ \$400|biathlon\ pass\ benefits\ of\ \$400|biathlon\ pass\ benefit\ worth\ \$400|biathlon\ pass\ benefits\ worth\ \$400|biathlon\ pass\ benefit\ up\ to\ \$400|biathlon\ pass\ benefits\ up\ to\ \$400|biathlon\ pass\ benefit\ of\ \$600|biathlon\ pass\ benefits\ of\ \$600|biathlon\ pass\ benefit\ worth\ \$600|biathlon\ pass\ benefits\ worth\ \$600|biathlon\ pass\ benefit\ up\ to\ \$600|biathlon\ pass\ benefits\ up\ to\ \$600|biathlon\ pass\ benefit\ of\ \$800|biathlon\ pass\ benefits\ of\ \$800|biathlon\ pass\ benefit\ worth\ \$800|biathlon\ pass\ benefits\ worth\ \$800|biathlon\ pass\ benefit\ up\ to\ \$800|biathlon\ pass\ benefits\ up\ to\ \$800|biathlon\ pass\ benefit\ for\ dads|biathlon\ pass\ benefits\ for\ dads|biathlon\ pass\ benefit\ for\ fathers|biathlon\ pass\ benefits\ for\ fathers|biathlon\ pass\ benefits\ for\ parents|biathlon\ pass\ benefit\ for\ crew|biathlon\ pass\ benefits\ for\ crew|biathlon\ pass\ benefit\ for\ aides|biathlon\ pass\ benefits\ for\ aides|biathlon\ pass\ benefit\ for\ temps|biathlon\ pass\ benefits\ for\ temps|biathlon\ pass\ benefit\ for\ helpers|biathlon\ pass\ benefits\ for\ helpers|biathlon\ pass\ benefit\ for\ apprentices|biathlon\ pass\ benefits\ for\ apprentices|biathlon\ pass\ benefit\ for\ applicants|biathlon\ pass\ benefits\ for\ applicants|biathlon\ pass\ benefit\ for\ candidates|biathlon\ pass\ benefits\ for\ candidates|biathlon\ pass\ benefit\ for\ executives|biathlon\ pass\ benefits\ for\ executives|biathlon\ pass\ benefit\ bonus|biathlon\ pass\ benefits\ bonus|biathlon\ pass\ benefit\ grant|biathlon\ pass\ benefits\ grant|biathlon\ pass\ benefit\ points|biathlon\ pass\ benefits\ points|biathlon\ pass\ benefit\ reward|biathlon\ pass\ benefits\ reward|biathlon\ pass\ benefit\ coverage|biathlon\ pass\ benefits\ coverage|biathlon\ pass\ benefit\ fund|biathlon\ pass\ benefits\ fund|biathlon\ pass\ benefit\ support|biathlon\ pass\ benefits\ support|additional\ biathlon\ pass\ benefit|additional\ biathlon\ pass\ benefits|extra\ biathlon\ pass\ benefit|extra\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ \$400|biathlon\ pass\ benefits\ \$400|biathlon\ pass\ benefit\ \$600|biathlon\ pass\ benefits\ \$600|biathlon\ pass\ benefit\ \$800|biathlon\ pass\ benefits\ \$800|biathlon\ pass\ benefit\ \$900|biathlon\ pass\ benefits\ \$900|biathlon\ pass\ benefit\ of\ \$900|biathlon\ pass\ benefits\ of\ \$900|biathlon\ pass\ benefit\ worth\ \$900|biathlon\ pass\ benefits\ worth\ \$900|biathlon\ pass\ benefit\ up\ to\ \$900|biathlon\ pass\ benefits\ up\ to\ \$900|biathlon\ pass\ benefit\ for\ moms|biathlon\ pass\ benefits\ for\ moms|biathlon\ pass\ benefit\ for\ mothers|biathlon\ pass\ benefits\ for\ mothers|biathlon\ pass\ benefit\ for\ kids|biathlon\ pass\ benefits\ for\ kids|biathlon\ pass\ benefit\ for\ children|biathlon\ pass\ benefits\ for\ children|biathlon\ pass\ benefit\ for\ seniors|biathlon\ pass\ benefits\ for\ seniors|biathlon\ pass\ benefit\ for\ retirees|biathlon\ pass\ benefits\ for\ retirees|biathlon\ pass\ benefit\ for\ veterans|biathlon\ pass\ benefits\ for\ veterans|biathlon\ pass\ benefit\ for\ spouses|biathlon\ pass\ benefits\ for\ spouses|biathlon\ pass\ benefit\ for\ partners|biathlon\ pass\ benefits\ for\ partners|biathlon\ pass\ benefit\ for\ families|biathlon\ pass\ benefits\ for\ families|biathlon\ pass\ benefit\ for\ dependents|biathlon\ pass\ benefits\ for\ dependents|biathlon\ pass\ benefit\ card|biathlon\ pass\ benefits\ card|biathlon\ pass\ benefit\ pass|biathlon\ pass\ benefits\ pass|biathlon\ pass\ benefit\ access|biathlon\ pass\ benefits\ access|biathlon\ pass\ benefit\ entry|biathlon\ pass\ benefits\ entry|biathlon\ pass\ benefit\ \$1000|biathlon\ pass\ benefits\ \$1000|biathlon\ pass\ benefit\ worth\ \$1000|biathlon\ pass\ benefits\ worth\ \$1000|biathlon\ pass\ benefit\ up\ to\ \$1000|biathlon\ pass\ benefits\ up\ to\ \$1000|biathlon\ pass\ benefit\ \$125|biathlon\ pass\ benefits\ \$125|biathlon\ pass\ benefit\ \$175|biathlon\ pass\ benefits\ \$175|biathlon\ pass\ benefit\ for\ grandparents|biathlon\ pass\ benefits\ for\ grandparents|biathlon\ pass\ benefit\ for\ toddlers|biathlon\ pass\ benefits\ for\ toddlers|biathlon\ pass\ benefit\ for\ infants|biathlon\ pass\ benefits\ for\ infants|biathlon\ pass\ benefit\ for\ babies|biathlon\ pass\ benefits\ for\ babies|biathlon\ pass\ benefit\ for\ teens|biathlon\ pass\ benefits\ for\ teens|biathlon\ pass\ benefit\ for\ teenagers|biathlon\ pass\ benefits\ for\ teenagers|biathlon\ pass\ benefit\ for\ adults|biathlon\ pass\ benefits\ for\ adults|biathlon\ pass\ benefit\ for\ women|biathlon\ pass\ benefits\ for\ women|biathlon\ pass\ benefit\ for\ men|biathlon\ pass\ benefits\ for\ men|biathlon\ pass\ benefit\ for\ girls|biathlon\ pass\ benefits\ for\ girls|biathlon\ pass\ benefit\ for\ boys|biathlon\ pass\ benefits\ for\ boys|biathlon\ pass\ benefit\ ticket|biathlon\ pass\ benefits\ ticket|biathlon\ pass\ benefits\ voucher|biathlon\ pass\ benefit\ membership|biathlon\ pass\ benefits\ membership|biathlon\ pass\ benefit\ subscription|biathlon\ pass\ benefits\ subscription|biathlon\ pass\ benefit\ \$1500|biathlon\ pass\ benefits\ \$1500|biathlon\ pass\ benefit\ worth\ \$1500|biathlon\ pass\ benefits\ worth\ \$1500|biathlon\ pass\ benefit\ up\ to\ \$1500|biathlon\ pass\ benefits\ up\ to\ \$1500|biathlon\ pass\ benefit\ \$225|biathlon\ pass\ benefits\ \$225|biathlon\ pass\ benefit\ \$275|biathlon\ pass\ benefits\ \$275|biathlon\ pass\ benefit\ is\ included|biathlon\ pass\ benefits\ are\ included|biathlon\ pass\ benefit\ is\ provided|biathlon\ pass\ benefits\ are\ provided|biathlon\ pass\ benefit\ \-\ included|biathlon\ pass\ benefits\ \-\ included|biathlon\ pass\ benefit\ \-\ provided|biathlon\ pass\ benefits\ \-\ provided|a\ monthly\ biathlon\ pass\ benefit|a\ monthly\ biathlon\ pass\ benefits|the\ monthly\ biathlon\ pass\ benefit|biathlon\ pass\ benefit\ per\ month|biathlon\ pass\ benefits\ per\ month|biathlon\ pass\ benefit\ per\ year|biathlon\ pass\ benefits\ per\ year|biathlon\ pass\ benefit\ \(worth\ \$100\)|biathlon\ pass\ benefits\ \(worth\ \$100\)|biathlon\ pass\ benefit\ \&\ more|biathlon\ pass\ benefits\ \&\ more|biathlon\ pass\ benefit\ from\ day\ one|biathlon\ pass\ benefits\ from\ day\ one|biathlon\ pass\ benefit\ for\ every\ employee|biathlon\ pass\ benefits\ for\ every\ employee|biathlon\ pass\ benefit\ for\ each\ employee|biathlon\ pass\ benefits\ for\ each\ employee|biathlon\ pass\ benefit\ for\ every\ worker|biathlon\ pass\ benefits\ for\ every\ worker|biathlon\ pass\ benefit\ for\ each\ worker|biathlon\ pass\ benefits\ for\ each\ worker|biathlon\ pass\ benefit\ for\ employee|biathlon\ pass\ benefits\ for\ employee|biathlon\ pass\ benefit\ for\ worker|biathlon\ pass\ benefits\ for\ worker|biathlon\ pass\ benefit\ for\ all\ the\ staff|biathlon\ pass\ benefits\ for\ all\ the\ staff|biathlon\ pass\ benefit\ for\ all\ the\ employees|biathlon\ pass\ benefits\ for\ all\ the\ employees|biathlon\ pass\ benefit\ perks|biathlon\ pass\ benefits\ perks|biathlon\ pass\ benefit\ weekly|biathlon\ pass\ benefits\ weekly|biathlon\ pass\ benefit\ \$700|biathlon\ pass\ benefits\ \$700|biathlon\ pass\ benefit\ \$500|biathlon\ pass\ benefits\ \$500|biathlon\ pass\ benefit\ worth\ \$950|biathlon\ pass\ benefits\ worth\ \$950|biathlon\ pass\ benefit\ worth\ \$700|biathlon\ pass\ benefits\ worth\ \$700|biathlon\ pass\ benefit\ up\ to\ \$700|biathlon\ pass\ benefits\ up\ to\ \$700|biathlon\ pass\ benefit\ for\ sons|biathlon\ pass\ benefits\ for\ sons|biathlon\ pass\ benefit\ for\ daughters|biathlon\ pass\ benefits\ for\ daughters|biathlon\ pass\ benefit\ for\ siblings|biathlon\ pass\ benefits\ for\ siblings|biathlon\ pass\ benefit\ for\ brothers|biathlon\ pass\ benefits\ for\ brothers|biathlon\ pass\ benefit\ for\ sisters|biathlon\ pass\ benefits\ for\ sisters|biathlon\ pass\ benefit\ for\ husbands|biathlon\ pass\ benefits\ for\ husbands|biathlon\ pass\ benefit\ for\ wives|biathlon\ pass\ benefits\ for\ wives|biathlon\ pass\ benefit\ for\ grandchildren|biathlon\ pass\ benefits\ for\ grandchildren|biathlon\ pass\ benefit\ for\ nieces|biathlon\ pass\ benefits\ for\ nieces|biathlon\ pass\ benefit\ for\ nephews|biathlon\ pass\ benefits\ for\ nephews|biathlon\ pass\ benefit\ for\ uncles|biathlon\ pass\ benefits\ for\ uncles|biathlon\ pass\ benefit\ for\ aunts|biathlon\ pass\ benefits\ for\ aunts|biathlon\ pass\ benefit\ for\ cousins|biathlon\ pass\ benefits\ for\ cousins|biathlon\ pass\ benefit\ wallet|biathlon\ pass\ benefits\ wallet|biathlon\ pass\ benefit\ gift|biathlon\ pass\ benefits\ gift|biathlon\ pass\ benefit\ coupon|biathlon\ pass\ benefits\ coupon|biathlon\ pass\ benefit\ deal|biathlon\ pass\ benefits\ deal|biathlon\ pass\ benefit\ credit\ card|biathlon\ pass\ benefits\ credit\ card|biathlon\ pass\ benefit\ gift\ card|biathlon\ pass\ benefits\ gift\ card|biathlon\ pass\ benefit\ \$2000|biathlon\ pass\ benefits\ \$2000|biathlon\ pass\ benefit\ worth\ \$2000|biathlon\ pass\ benefits\ worth\ \$2000|biathlon\ pass\ benefit\ up\ to\ \$2000|biathlon\ pass\ benefits\ up\ to\ \$2000|biathlon\ pass\ benefit\ \$325|biathlon\ pass\ benefits\ \$325|biathlon\ pass\ benefit\ \$375|biathlon\ pass\ benefits\ \$375|biathlon\ pass\ benefit…|biathlon\ pass\ benefits…|biathlon\ pass\ benefit\ …|biathlon\ pass\ benefits\ …|biathlon\ pass\ benefit\-|biathlon\ pass\ benefits\-|biathlon\ pass\ benefit\ \-|biathlon\ pass\ benefits\ \-|biathlon\ pass\ benefit–|biathlon\ pass\ benefits–|biathlon\ pass\ benefit—|biathlon\ pass\ benefits—|biathlon\ pass\ benefit\ wallet\ for\ employees|biathlon\ pass\ benefits\ wallet\ for\ employees|biathlon\ pass\ benefit\ wallet\ for\ staff|biathlon\ pass\ benefits\ wallet\ for\ staff|biathlon\ pass\ benefit\ for\ in\-laws|biathlon\ pass\ benefits\ for\ in\-laws|biathlon\ pass\ benefit\ for\ stepchildren|biathlon\ pass\ benefits\ for\ stepchildren|biathlon\ pass\ benefit\ for\ stepkids|biathlon\ pass\ benefits\ for\ stepkids|biathlon\ pass\ benefit\ for\ foster\ children|biathlon\ pass\ benefits\ for\ foster\ children|biathlon\ pass\ benefit\ for\ adopted\ children|biathlon\ pass\ benefits\ for\ adopted\ children|biathlon\ pass\ benefit\ for\ godchildren|biathlon\ pass\ benefits\ for\ godchildren|biathlon\ pass\ benefit\ for\ grandsons|biathlon\ pass\ benefits\ for\ grandsons|biathlon\ pass\ benefit\ for\ granddaughters|biathlon\ pass\ benefits\ for\ granddaughters|biathlon\ pass\ benefit\ for\ great\-grandchildren|biathlon\ pass\ benefits\ for\ great\-grandchildren|biathlon\ pass\ benefit\ for\ parents\-in\-law|biathlon\ pass\ benefits\ for\ parents\-in\-law|biathlon\ pass\ benefit\ for\ mothers\-in\-law|biathlon\ pass\ benefits\ for\ mothers\-in\-law|biathlon\ pass\ benefit\ for\ fathers\-in\-law|biathlon\ pass\ benefits\ for\ fathers\-in\-law|biathlon\ pass\ benefit\ for\ sisters\-in\-law|biathlon\ pass\ benefits\ for\ sisters\-in\-law|biathlon\ pass\ benefit\ for\ brothers\-in\-law|biathlon\ pass\ benefits\ for\ brothers\-in\-law|biathlon\ pass\ benefit\ check|biathlon\ pass\ benefits\ check|biathlon\ pass\ benefit\ payout|biathlon\ pass\ benefits\ payout|biathlon\ pass\ benefit\ app|biathlon\ pass\ benefits\ app|biathlon\ pass\ benefit\ portal|biathlon\ pass\ benefits\ portal|biathlon\ pass\ benefit\ account|biathlon\ pass\ benefits\ account|biathlon\ pass\ benefit\ balance|biathlon\ pass\ benefits\ balance|biathlon\ pass\ benefit\ \$2500|biathlon\ pass\ benefits\ \$2500|biathlon\ pass\ benefit\ worth\ \$2500|biathlon\ pass\ benefits\ worth\ \$2500|biathlon\ pass\ benefit\ up\ to\ \$2500|biathlon\ pass\ benefits\ up\ to\ \$2500|biathlon\ pass\ benefit\ \$100|biathlon\ pass\ benefits\ \$100|biathlon\ pass\ benefit\ \$425|biathlon\ pass\ benefits\ \$425|biathlon\ pass\ benefit\ \$475|biathlon\ pass\ benefits\ \$475|biathlon\ pass\ benefit\ each\ month|biathlon\ pass\ benefits\ each\ month|biathlon\ pass\ benefit\ every\ month|biathlon\ pass\ benefits\ every\ month|biathlon\ pass\ benefit\ each\ year|biathlon\ pass\ benefits\ each\ year|biathlon\ pass\ benefit\ every\ year|biathlon\ pass\ benefits\ every\ year|biathlon\ pass\ benefit\ each\ week|biathlon\ pass\ benefits\ each\ week|biathlon\ pass\ benefit\ every\ week|biathlon\ pass\ benefits\ every\ week|biathlon\ pass\ benefit\ each\ day|biathlon\ pass\ benefits\ each\ day|biathlon\ pass\ benefit\ every\ day|biathlon\ pass\ benefits\ every\ day|biathlon\ pass\ benefit\ per\ week|biathlon\ pass\ benefits\ per\ week|biathlon\ pass\ benefit\ per\ day|biathlon\ pass\ benefits\ per\ day|biathlon\ pass\ benefit;|biathlon\ pass\ benefits;|biathlon\ pass\ benefit,|biathlon\ pass\ benefits,|biathlon\ pass\ benefit\ check\ for\ employees|biathlon\ pass\ benefits\ check\ for\ employees|biathlon\ pass\ benefit\ account\ for\ staff|biathlon\ pass\ benefits\ account\ for\ staff|free\ biathlon\ pass\ benefits\ for\ all\ staff|free\ biathlon\ pass\ benefit\ for\ all\ employees|free\ biathlon\ pass\ benefits\ for\ all\ employees|free\ biathlon\ pass\ benefits\ for\ team|free\ biathlon\ pass\ benefit\ for\ volunteers|free\ biathlon\ pass\ benefits\ for\ volunteers|free\ biathlon\ pass\ benefit\ for\ workers|free\ biathlon\ pass\ benefits\ for\ workers|free\ biathlon\ pass\ benefit\ for\ everyone|free\ biathlon\ pass\ benefits\ for\ everyone|free\ biathlon\ pass\ benefit\ for\ team\ members|free\ biathlon\ pass\ benefits\ for\ team\ members|free\ biathlon\ pass\ benefit\ for\ colleagues|free\ biathlon\ pass\ benefits\ for\ colleagues|includes\ biathlon\ pass\ benefit\ for\ staff|includes\ biathlon\ pass\ benefits\ for\ staff|includes\ biathlon\ pass\ benefit\ for\ employees|includes\ biathlon\ pass\ benefits\ for\ employees|includes\ biathlon\ pass\ benefit\ for\ all\ staff|includes\ biathlon\ pass\ benefits\ for\ all\ staff|includes\ biathlon\ pass\ benefit\ for\ all\ employees|includes\ biathlon\ pass\ benefits\ for\ all\ employees|includes\ biathlon\ pass\ benefit\ for\ team|includes\ biathlon\ pass\ benefits\ for\ team|includes\ biathlon\ pass\ benefit\ for\ volunteers|includes\ biathlon\ pass\ benefits\ for\ volunteers|includes\ biathlon\ pass\ benefit\ for\ workers|includes\ biathlon\ pass\ benefits\ for\ workers|includes\ biathlon\ pass\ benefit\ for\ everyone|includes\ biathlon\ pass\ benefits\ for\ everyone|includes\ biathlon\ pass\ benefit\ for\ team\ members|includes\ biathlon\ pass\ benefits\ for\ team\ members|includes\ biathlon\ pass\ benefit\ for\ colleagues|includes\ biathlon\ pass\ benefits\ for\ colleagues|with\ biathlon\ pass\ benefit\ for\ staff|with\ biathlon\ pass\ benefits\ for\ staff|with\ biathlon\ pass\ benefit\ for\ employees|with\ biathlon\ pass\ benefits\ for\ employees|with\ biathlon\ pass\ benefit\ for\ all\ staff|with\ biathlon\ pass\ benefits\ for\ all\ staff|with\ biathlon\ pass\ benefit\ for\ all\ employees|with\ biathlon\ pass\ benefits\ for\ all\ employees|with\ biathlon\ pass\ benefit\ for\ team|with\ biathlon\ pass\ benefits\ for\ team|with\ biathlon\ pass\ benefit\ for\ volunteers|with\ biathlon\ pass\ benefits\ for\ volunteers|with\ biathlon\ pass\ benefit\ for\ workers|with\ biathlon\ pass\ benefits\ for\ workers|with\ biathlon\ pass\ benefit\ for\ everyone|with\ biathlon\ pass\ benefits\ for\ everyone|with\ biathlon\ pass\ benefit\ for\ team\ members|with\ biathlon\ pass\ benefits\ for\ team\ members|with\ biathlon\ pass\ benefit\ for\ colleagues|with\ biathlon\ pass\ benefits\ for\ colleagues|our\ biathlon\ pass\ benefits\ for\ employees|our\ biathlon\ pass\ benefit\ for\ all\ staff|our\ biathlon\ pass\ benefits\ for\ all\ staff|our\ biathlon\ pass\ benefit\ for\ all\ employees|our\ biathlon\ pass\ benefits\ for\ all\ employees|our\ biathlon\ pass\ benefits\ for\ team|our\ biathlon\ pass\ benefit\ for\ volunteers|our\ biathlon\ pass\ benefits\ for\ volunteers|our\ biathlon\ pass\ benefit\ for\ workers|our\ biathlon\ pass\ benefits\ for\ workers|our\ biathlon\ pass\ benefit\ for\ everyone|our\ biathlon\ pass\ benefits\ for\ everyone|our\ biathlon\ pass\ benefit\ for\ team\ members|our\ biathlon\ pass\ benefits\ for\ team\ members|our\ biathlon\ pass\ benefit\ for\ colleagues|our\ biathlon\ pass\ benefits\ for\ colleagues|your\ biathlon\ pass\ benefits\ for\ staff|your\ biathlon\ pass\ benefit\ for\ employees|your\ biathlon\ pass\ benefits\ for\ employees|your\ biathlon\ pass\ benefit\ for\ all\ staff|your\ biathlon\ pass\ benefits\ for\ all\ staff|your\ biathlon\ pass\ benefit\ for\ all\ employees|your\ biathlon\ pass\ benefits\ for\ all\ employees|your\ biathlon\ pass\ benefit\ for\ team|your\ biathlon\ pass\ benefits\ for\ team|your\ biathlon\ pass\ benefit\ for\ volunteers|your\ biathlon\ pass\ benefits\ for\ volunteers|your\ biathlon\ pass\ benefit\ for\ workers|your\ biathlon\ pass\ benefits\ for\ workers|your\ biathlon\ pass\ benefit\ for\ everyone|your\ biathlon\ pass\ benefits\ for\ everyone|your\ biathlon\ pass\ benefit\ for\ team\ members|your\ biathlon\ pass\ benefits\ for\ team\ members|your\ biathlon\ pass\ benefit\ for\ colleagues|your\ biathlon\ pass\ benefits\ for\ colleagues|biathlon\ pass\ benefit\ for\ widows|biathlon\ pass\ benefits\ for\ widows|biathlon\ pass\ benefit\ for\ widowers|biathlon\ pass\ benefits\ for\ widowers|biathlon\ pass\ benefit\ for\ orphans|biathlon\ pass\ benefits\ for\ orphans|biathlon\ pass\ benefit\ for\ foster\ parents|biathlon\ pass\ benefits\ for\ foster\ parents|biathlon\ pass\ benefit\ for\ single\ parents|biathlon\ pass\ benefits\ for\ single\ parents|biathlon\ pass\ benefit\ for\ new\ parents|biathlon\ pass\ benefits\ for\ new\ parents|biathlon\ pass\ benefit\ for\ expecting\ mothers|biathlon\ pass\ benefits\ for\ expecting\ mothers|biathlon\ pass\ benefit\ for\ pregnant\ women|biathlon\ pass\ benefits\ for\ pregnant\ women|biathlon\ pass\ benefit\ helpline|biathlon\ pass\ benefits\ helpline|biathlon\ pass\ benefit\ hotline|biathlon\ pass\ benefits\ hotline|biathlon\ pass\ benefit\ center|biathlon\ pass\ benefits\ center|biathlon\ pass\ benefit\ centre|biathlon\ pass\ benefits\ centre|biathlon\ pass\ benefit\ office|biathlon\ pass\ benefits\ office|biathlon\ pass\ benefit\ desk|biathlon\ pass\ benefits\ desk|biathlon\ pass\ benefit\ line|biathlon\ pass\ benefits\ line|biathlon\ pass\ benefit\ \$3000|biathlon\ pass\ benefits\ \$3000|biathlon\ pass\ benefit\ worth\ \$3000|biathlon\ pass\ benefits\ worth\ \$3000|biathlon\ pass\ benefit\ up\ to\ \$3000|biathlon\ pass\ benefits\ up\ to\ \$3000|biathlon\ pass\ benefit\ \$525|biathlon\ pass\ benefits\ \$525|biathlon\ pass\ benefit\ \$575|biathlon\ pass\ benefits\ \$575|biathlon\ pass\ benefit\ twice\ a\ month|biathlon\ pass\ benefits\ twice\ a\ month|biathlon\ pass\ benefit\ twice\ a\ year|biathlon\ pass\ benefits\ twice\ a\ year|biathlon\ pass\ benefit\ once\ a\ month|biathlon\ pass\ benefits\ once\ a\ month|biathlon\ pass\ benefit\ once\ a\ year|biathlon\ pass\ benefits\ once\ a\ year|biathlon\ pass\ benefit\.\.|biathlon\ pass\ benefits\.\.|free\ biathlon\-pass\ benefit|free\ biathlon\-pass\ benefits|includes\ biathlon\-pass\ benefit|includes\ biathlon\-pass\ benefits|with\ biathlon\-pass\ benefit|with\ biathlon\-pass\ benefits|our\ biathlon\-pass\ benefit|our\ biathlon\-pass\ benefits|your\ biathlon\-pass\ benefit|your\ biathlon\-pass\ benefits|a\ biathlon\-pass\ benefits|the\ biathlon\-pass\ benefit|monthly\ biathlon\-pass\ benefit|monthly\ biathlon\-pass\ benefits|annual\ biathlon\-pass\ benefit|annual\ biathlon\-pass\ benefits|generous\ biathlon\-pass\ benefit|generous\ biathlon\-pass\ benefits|paid\ biathlon\-pass\ benefit|paid\ biathlon\-pass\ benefits|biathlon\-pass\ benefits\ for\ employees|biathlon\-pass\ benefits\ for\ all\ staff|biathlon\-pass\ benefits\ for\ all\ employees|biathlon\-pass\ benefits\ for\ team|biathlon\-pass\ benefit\ for\ volunteers|biathlon\-pass\ benefits\ for\ volunteers|biathlon\-pass\ benefit\ for\ workers|biathlon\-pass\ benefits\ for\ workers|biathlon\-pass\ benefit\ for\ everyone|biathlon\-pass\ benefits\ for\ everyone|biathlon\-pass\ benefit\ for\ team\ members|biathlon\-pass\ benefits\ for\ team\ members|biathlon\-pass\ benefit\ for\ colleagues|biathlon\-pass\ benefits\ for\ colleagues|biathlon\-pass\ benefit\ for\ contractors|biathlon\-pass\ benefits\ for\ contractors|biathlon\-pass\ benefit\ for\ interns|biathlon\-pass\ benefits\ for\ interns|biathlon\-pass\ benefit\ package|biathlon\-pass\ benefits\ package|biathlon\-pass\ benefit\ scheme|biathlon\-pass\ benefits\ scheme|biathlon\-pass\ benefit\ policy|biathlon\-pass\ benefits\ policy|biathlon\-pass\ benefit\ perk|biathlon\-pass\ benefits\ perk|biathlon\-pass\ benefit\ options|biathlon\-pass\ benefits\ options|biathlon\ pass\ benefit\ \$3500|biathlon\ pass\ benefits\ \$3500|biathlon\ pass\ benefit\ worth\ \$3500|biathlon\ pass\ benefits\ worth\ \$3500|biathlon\ pass\ benefit\ up\ to\ \$3500|biathlon\ pass\ benefits\ up\ to\ \$3500|biathlon\ pass\ benefit\ \$625|biathlon\ pass\ benefits\ \$625|biathlon\ pass\ benefit\ \$675|biathlon\ pass\ benefits\ \$675|biathlon\ pass\ benefit\ for\ stepparents|biathlon\ pass\ benefits\ for\ stepparents|biathlon\ pass\ benefit\ for\ stepmothers|biathlon\ pass\ benefits\ for\ stepmothers|biathlon\ pass\ benefit\ for\ stepfathers|biathlon\ pass\ benefits\ for\ stepfathers|biathlon\ pass\ benefit\ for\ godparents|biathlon\ pass\ benefits\ for\ godparents|biathlon\ pass\ benefit\ for\ godmothers|biathlon\ pass\ benefits\ for\ godmothers|biathlon\ pass\ benefit\ for\ godfathers|biathlon\ pass\ benefits\ for\ godfathers|biathlon\ pass\ benefit\ for\ boyfriends|biathlon\ pass\ benefits\ for\ boyfriends|biathlon\ pass\ benefit\ for\ girlfriends|biathlon\ pass\ benefits\ for\ girlfriends|biathlon\ pass\ benefit\ marketplace|biathlon\ pass\ benefits\ marketplace|biathlon\ pass\ benefit\ store|biathlon\ pass\ benefits\ store|biathlon\ pass\ benefit\ shop|biathlon\ pass\ benefits\ shop|biathlon\ pass\ benefit\ catalog|biathlon\ pass\ benefits\ catalog|biathlon\ pass\ benefit\ catalogue|biathlon\ pass\ benefits\ catalogue|biathlon\ pass\ benefit\ directory|biathlon\ pass\ benefits\ directory|biathlon\ pass\ benefit\ guide|biathlon\ pass\ benefits\ guide|biathlon\ pass\ benefit\ handbook|biathlon\ pass\ benefits\ handbook|biathlon\ pass\ benefit\ every\ other\ month|biathlon\ pass\ benefits\ every\ other\ month|biathlon\ pass\ benefit\ every\ other\ year|biathlon\ pass\ benefits\ every\ other\ year|biathlon\ pass\ benefit\ every\ other\ week|biathlon\ pass\ benefits\ every\ other\ week|biathlon\ pass\ benefit\ twice\ weekly|biathlon\ pass\ benefits\ twice\ weekly|biathlon\ pass\ benefit\ twice\ monthly|biathlon\ pass\ benefits\ twice\ monthly|biathlon\ pass\ benefit\ twice\ yearly|biathlon\ pass\ benefits\ twice\ yearly|biathlon\ pass\ benefit\ once\ weekly|biathlon\ pass\ benefits\ once\ weekly|biathlon\ pass\ benefits\.\.\.|"biathlon\ pass\ benefit"|"biathlon\ pass\ benefits"|'biathlon\ pass\ benefit'|'biathlon\ pass\ benefits'|“biathlon\ pass\ benefit”|“biathlon\ pass\ benefits”|‘biathlon\ pass\ benefit’|‘biathlon\ pass\ benefits’|\[biathlon\ pass\ benefit\]|\[biathlon\ pass\ benefits\]|\{biathlon\ pass\ benefit\}|\{biathlon\ pass\ benefits\}|«biathlon\ pass\ benefit»|«biathlon\ pass\ benefits»|\(biathlon\ pass\ benefit|\(biathlon\ pass\ benefits|\[biathlon\ pass\ benefit|\[biathlon\ pass\ benefits|biathlon​\ pass\ benefit|biathlon​\ pass\ benefits|biathlon\ pass\ bene​fit|biathlon\ pass\ bene​fits|biathlon‌\ pass\ benefit|biathlon‌\ pass\ benefits|biathlon\ pass\ bene‌fit|biathlon\ pass\ bene‌fits|biathlon‍\ pass\ benefit|biathlon‍\ pass\ benefits|biathlon\ pass\ bene‍fit|biathlon\ pass\ bene‍fits|biathlon­\ pass\ benefit|biathlon­\ pass\ benefits|biathlon\ pass\ bene­fit|biathlon\ pass\ bene­fits|biathlon⁠\ pass\ benefit|biathlon⁠\ pass\ benefits|biathlon\ pass\ bene⁠fit|biathlon\ pass\ bene⁠fits|biathlon﻿\ pass\ benefit|biathlon﻿\ pass\ benefits|biathlon\ pass\ bene﻿fit|biathlon\ pass\ bene﻿fits|biathlon\ pass\ benefit\ \&\ perks|biathlon\ pass\ benefits\ \&\ perks|biathlon\ pass\ benefit\ \+\ perks|biathlon\ pass\ benefits\ \+\ perks|biathlon\ pass\ benefit\ \&\ benefits|biathlon\ pass\ benefits\ \&\ benefits|biathlon\ pass\ benefit\ \+\ benefits|biathlon\ pass\ benefits\ \+\ benefits|biathlon\ pass\ benefit\ \&\ extras|biathlon\ pass\ benefits\ \&\ extras|biathlon\ pass\ benefit\ \+\ extras|biathlon\ pass\ benefits\ \+\ extras|plus\ biathlon\ pass\ benefit|plus\ biathlon\ pass\ benefits|plus\ biathlon\ pass\ benefit\ program|plus\ biathlon\ pass\ benefits\ program|also\ biathlon\ pass\ benefit|also\ biathlon\ pass\ benefits|also\ biathlon\ pass\ benefit\ program|also\ biathlon\ pass\ benefits\ program|our\ biathlon\ pass\ benefit\ scheme|our\ biathlon\ pass\ benefits\ scheme|our\ biathlon\ pass\ benefit\ perk|our\ biathlon\ pass\ benefits\ perk|your\ biathlon\ pass\ benefits\ program|your\ biathlon\ pass\ benefits\ plan|your\ biathlon\ pass\ benefit\ package|your\ biathlon\ pass\ benefits\ package|your\ biathlon\ pass\ benefit\ scheme|your\ biathlon\ pass\ benefits\ scheme|your\ biathlon\ pass\ benefit\ perk|your\ biathlon\ pass\ benefits\ perk|the\ biathlon\ pass\ benefits\ program|the\ biathlon\ pass\ benefits\ scheme|the\ biathlon\ pass\ benefits\ perk|a\ biathlon\ pass\ benefits\ scheme|a\ biathlon\ pass\ benefits\ perk|free\ biathlon\ pass\ benefit\ package|free\ biathlon\ pass\ benefits\ package|free\ biathlon\ pass\ benefit\ scheme|free\ biathlon\ pass\ benefits\ scheme|free\ biathlon\ pass\ benefit\ perk|free\ biathlon\ pass\ benefits\ perk|staff\ biathlon\ pass\ benefits\ program|staff\ biathlon\ pass\ benefit\ plan|staff\ biathlon\ pass\ benefits\ plan|staff\ biathlon\ pass\ benefit\ package|staff\ biathlon\ pass\ benefits\ package|staff\ biathlon\ pass\ benefit\ scheme|staff\ biathlon\ pass\ benefits\ scheme|staff\ biathlon\ pass\ benefit\ perk|staff\ biathlon\ pass\ benefits\ perk|employee\ biathlon\ pass\ benefits\ plan|employee\ biathlon\ pass\ benefit\ package|employee\ biathlon\ pass\ benefits\ package|employee\ biathlon\ pass\ benefit\ scheme|employee\ biathlon\ pass\ benefits\ scheme|employee\ biathlon\ pass\ benefit\ perk|employee\ biathlon\ pass\ benefits\ perk|monthly\ biathlon\ pass\ benefit\ scheme|monthly\ biathlon\ pass\ benefits\ scheme|monthly\ biathlon\ pass\ benefit\ perk|monthly\ biathlon\ pass\ benefits\ perk|annual\ biathlon\ pass\ benefits\ program|annual\ biathlon\ pass\ benefits\ plan|annual\ biathlon\ pass\ benefits\ package|annual\ biathlon\ pass\ benefit\ scheme|annual\ biathlon\ pass\ benefits\ scheme|annual\ biathlon\ pass\ benefit\ perk|annual\ biathlon\ pass\ benefits\ perk|generous\ biathlon\ pass\ benefits\ plan|generous\ biathlon\ pass\ benefits\ package|generous\ biathlon\ pass\ benefit\ scheme|generous\ biathlon\ pass\ benefits\ scheme|generous\ biathlon\ pass\ benefit\ perk|generous\ biathlon\ pass\ benefits\ perk|paid\ biathlon\ pass\ benefit\ program|paid\ biathlon\ pass\ benefits\ program|paid\ biathlon\ pass\ benefit\ plan|paid\ biathlon\ pass\ benefits\ plan|paid\ biathlon\ pass\ benefit\ package|paid\ biathlon\ pass\ benefits\ package|paid\ biathlon\ pass\ benefit\ scheme|paid\ biathlon\ pass\ benefits\ scheme|paid\ biathlon\ pass\ benefit\ perk|paid\ biathlon\ pass\ benefits\ perk|includes\ biathlon\ pass\ benefits\ program|includes\ biathlon\ pass\ benefit\ plan|includes\ biathlon\ pass\ benefits\ plan|includes\ biathlon\ pass\ benefit\ package|includes\ biathlon\ pass\ benefits\ package|includes\ biathlon\ pass\ benefit\ scheme|includes\ biathlon\ pass\ benefits\ scheme|includes\ biathlon\ pass\ benefit\ perk|includes\ biathlon\ pass\ benefits\ perk|with\ biathlon\ pass\ benefit\ program|with\ biathlon\ pass\ benefits\ program|with\ biathlon\ pass\ benefit\ plan|with\ biathlon\ pass\ benefits\ plan|with\ biathlon\ pass\ benefit\ package|with\ biathlon\ pass\ benefits\ package|with\ biathlon\ pass\ benefit\ scheme|with\ biathlon\ pass\ benefits\ scheme|with\ biathlon\ pass\ benefit\ perk|with\ biathlon\ pass\ benefits\ perk|biathlon\ pass\ benefit\ for\ fiances|biathlon\ pass\ benefits\ for\ fiances|biathlon\ pass\ benefit\ for\ fiancees|biathlon\ pass\ benefits\ for\ fiancees|biathlon\ pass\ benefit\ for\ roommates|biathlon\ pass\ benefits\ for\ roommates|biathlon\ pass\ benefit\ for\ housemates|biathlon\ pass\ benefits\ for\ housemates|biathlon\ pass\ benefit\ for\ neighbors|biathlon\ pass\ benefits\ for\ neighbors|biathlon\ pass\ benefit\ for\ neighbours|biathlon\ pass\ benefits\ for\ neighbours|biathlon\ pass\ benefit\ for\ guests|biathlon\ pass\ benefits\ for\ guests|biathlon\ pass\ benefit\ for\ visitors|biathlon\ pass\ benefits\ for\ visitors|biathlon\ pass\ benefit\ lounge|biathlon\ pass\ benefits\ lounge|biathlon\ pass\ benefit\ room|biathlon\ pass\ benefits\ room|biathlon\ pass\ benefit\ space|biathlon\ pass\ benefits\ space|biathlon\ pass\ benefit\ area|biathlon\ pass\ benefits\ area|biathlon\ pass\ benefit\ zone|biathlon\ pass\ benefits\ zone|biathlon\ pass\ benefit\ corner|biathlon\ pass\ benefits\ corner|biathlon\ pass\ benefit\ hub|biathlon\ pass\ benefits\ hub|biathlon\ pass\ benefit\ club|biathlon\ pass\ benefits\ club|biathlon\ pass\ benefit\ \$4000|biathlon\ pass\ benefits\ \$4000|biathlon\ pass\ benefit\ worth\ \$4000|biathlon\ pass\ benefits\ worth\ \$4000|biathlon\ pass\ benefit\ up\ to\ \$4000|biathlon\ pass\ benefits\ up\ to\ \$4000|biathlon\ pass\ benefit\ \$725|biathlon\ pass\ benefits\ \$725|biathlon\ pass\ benefit\ \$775|biathlon\ pass\ benefits\ \$775|biathlon\ pass\ benefit\ every\ fortnight|biathlon\ pass\ benefits\ every\ fortnight|biathlon\ pass\ benefit\ fortnightly|biathlon\ pass\ benefits\ fortnightly|biathlon\ pass\ benefit\ biweekly|biathlon\ pass\ benefits\ biweekly|biathlon\ pass\ benefit\ every\ two\ weeks|biathlon\ pass\ benefits\ every\ two\ weeks|biathlon\ pass\ benefit\ every\ two\ months|biathlon\ pass\ benefits\ every\ two\ months|biathlon\ pass\ benefit\~|biathlon\ pass\ benefits\~|biathlon\ pass\ benefit\*|biathlon\ pass\ benefits\*|biathlon\ pass\ benefit\ for\ landlords|biathlon\ pass\ benefits\ for\ landlords|biathlon\ pass\ benefit\ for\ landladies|biathlon\ pass\ benefits\ for\ landladies|biathlon\ pass\ benefit\ for\ tenants|biathlon\ pass\ benefits\ for\ tenants|biathlon\ pass\ benefit\ for\ renters|biathlon\ pass\ benefits\ for\ renters|biathlon\ pass\ benefit\ for\ homeowners|biathlon\ pass\ benefits\ for\ homeowners|biathlon\ pass\ benefit\ for\ residents|biathlon\ pass\ benefits\ for\ residents|biathlon\ pass\ benefit\ for\ occupants|biathlon\ pass\ benefits\ for\ occupants|biathlon\ pass\ benefit\ for\ dwellers|biathlon\ pass\ benefits\ for\ dwellers|biathlon\ pass\ benefit\ for\ lodgers|biathlon\ pass\ benefits\ for\ lodgers|biathlon\ pass\ benefit\ for\ boarders|biathlon\ pass\ benefits\ for\ boarders|biathlon\ pass\ benefit\ arena|biathlon\ pass\ benefits\ arena|biathlon\ pass\ benefit\ stadium|biathlon\ pass\ benefits\ stadium|biathlon\ pass\ benefit\ venue|biathlon\ pass\ benefits\ venue|biathlon\ pass\ benefit\ campus|biathlon\ pass\ benefits\ campus|biathlon\ pass\ benefit\ facility|biathlon\ pass\ benefits\ facility|biathlon\ pass\ benefit\ complex|biathlon\ pass\ benefits\ complex|biathlon\ pass\ benefit\ pavilion|biathlon\ pass\ benefits\ pavilion|biathlon\ pass\ benefit\ terrace|biathlon\ pass\ benefits\ terrace|biathlon\ pass\ benefit\ balcony|biathlon\ pass\ benefits\ balcony|biathlon\ pass\ benefit\ deck|biathlon\ pass\ benefits\ deck|biathlon\ pass\ benefit\ patio|biathlon\ pass\ benefits\ patio|biathlon\ pass\ benefit\ \$4500|biathlon\ pass\ benefits\ \$4500|biathlon\ pass\ benefit\ worth\ \$4500|biathlon\ pass\ benefits\ worth\ \$4500|biathlon\ pass\ benefit\ up\ to\ \$4500|biathlon\ pass\ benefits\ up\ to\ \$4500|biathlon\ pass\ benefit\ \$825|biathlon\ pass\ benefits\ \$825|biathlon\ pass\ benefit\ \$875|biathlon\ pass\ benefits\ \$875|biathlon\ pass\ benefit\ each\ quarter|biathlon\ pass\ benefits\ each\ quarter|biathlon\ pass\ benefit\ per\ quarter|biathlon\ pass\ benefits\ per\ quarter|biathlon\ pass\ benefit\ every\ semester|biathlon\ pass\ benefits\ every\ semester|biathlon\ pass\ benefit\ each\ semester|biathlon\ pass\ benefits\ each\ semester|biathlon\ pass\ benefit\ per\ semester|biathlon\ pass\ benefits\ per\ semester|biathlon\ pass\ benefit\ every\ trimester|biathlon\ pass\ benefits\ every\ trimester|biathlon\ pass\ benefit\^|biathlon\ pass\ benefits\^|biathlon\ pass\ benefit\#|biathlon\ pass\ benefits\#|biathlon\ pass\ benefit@|biathlon\ pass\ benefits@|•biathlon\ pass\ benefit|•biathlon\ pass\ benefits|\*\ biathlon\ pass\ benefit|\*\ biathlon\ pass\ benefits|>\ biathlon\ pass\ benefit|>\ biathlon\ pass\ benefits|—\ biathlon\ pass\ benefit|—\ biathlon\ pass\ benefits|–\ biathlon\ pass\ benefit|–\ biathlon\ pass\ benefits|enjoy\ biathlon\ pass\ benefit|enjoy\ biathlon\ pass\ benefits|enjoy\ biathlon\ pass\ benefit\ program|enjoy\ biathlon\ pass\ benefits\ program|get\ biathlon\ pass\ benefit|get\ biathlon\ pass\ benefits|get\ biathlon\ pass\ benefit\ program|get\ biathlon\ pass\ benefits\ program|receive\ biathlon\ pass\ benefit|receive\ biathlon\ pass\ benefits|receive\ biathlon\ pass\ benefit\ program|receive\ biathlon\ pass\ benefits\ program|offering\ biathlon\ pass\ benefit|offering\ biathlon\ pass\ benefits|offering\ biathlon\ pass\ benefit\ program|offering\ biathlon\ pass\ benefits\ program|providing\ biathlon\ pass\ benefit|providing\ biathlon\ pass\ benefits|providing\ biathlon\ pass\ benefit\ program|providing\ biathlon\ pass\ benefits\ program|featuring\ biathlon\ pass\ benefit|featuring\ biathlon\ pass\ benefits|featuring\ biathlon\ pass\ benefit\ program|featuring\ biathlon\ pass\ benefits\ program|biathlon\ pass\ benefit\ \&\ rewards|biathlon\ pass\ benefits\ \&\ rewards|biathlon\ pass\ benefit\ \+\ rewards|biathlon\ pass\ benefits\ \+\ rewards|biathlon\ pass\ benefit\ \&\ savings|biathlon\ pass\ benefits\ \&\ savings|biathlon\ pass\ benefit\ \+\ savings|biathlon\ pass\ benefits\ \+\ savings|biathlon\ pass\ benefit\ \&\ discounts|biathlon\ pass\ benefits\ \&\ discounts|biathlon\ pass\ benefit\ \+\ discounts|biathlon\ pass\ benefits\ \+\ discounts|‹biathlon\ pass\ benefit›|‹biathlon\ pass\ benefits›|„biathlon\ pass\ benefit“|„biathlon\ pass\ benefits“|〈biathlon\ pass\ benefit〉|〈biathlon\ pass\ benefits〉|​biathlon\ pass\ benefit|​biathlon\ pass\ benefits|biathlon\ pass\ benefit​|biathlon\ pass\ benefits​|⁠biathlon\ pass\ benefit|⁠biathlon\ pass\ benefits|biathlon\ pass\ benefit⁠|biathlon\ pass\ benefits⁠|﻿biathlon\ pass\ benefit|﻿biathlon\ pass\ benefits|biathlon\ pass\ benefit﻿|biathlon\ pass\ benefits﻿|great\ biathlon\ pass\ benefit|great\ biathlon\ pass\ benefits|great\ biathlon\ pass\ benefit\ program|discounted\ biathlon\ pass\ benefit|discounted\ biathlon\ pass\ benefits|discounted\ biathlon\ pass\ benefit\ program|employer\-paid\ biathlon\ pass\ benefit|employer\-paid\ biathlon\ pass\ benefits|employer\-paid\ biathlon\ pass\ benefit\ program|company\-paid\ biathlon\ pass\ benefit|company\-paid\ biathlon\ pass\ benefits|company\-paid\ biathlon\ pass\ benefit\ program|exclusive\ biathlon\ pass\ benefit|exclusive\ biathlon\ pass\ benefits|exclusive\ biathlon\ pass\ benefit\ program|premium\ biathlon\ pass\ benefit|premium\ biathlon\ pass\ benefits|premium\ biathlon\ pass\ benefit\ program|biathlon\ pass\ benefit\ after\ probation|biathlon\ pass\ benefits\ after\ probation|biathlon\ pass\ benefit\ for\ part\-time\ employees|biathlon\ pass\ benefits\ for\ part\-time\ employees|biathlon\ pass\ benefit\ for\ full\-time\ employees|biathlon\ pass\ benefits\ for\ full\-time\ employees|biathlon\ pass\ benefit\?\?|biathlon\ pass\ benefits\?\?|biathlon\ pass\ benefits!\?|biathlon\ pass\ benefit\ for\ customers|biathlon\ pass\ benefits\ for\ customers|biathlon\ pass\ benefit\ for\ clients|biathlon\ pass\ benefits\ for\ clients|biathlon\ pass\ benefits\ for\ members|biathlon\ pass\ benefit\ for\ subscribers|biathlon\ pass\ benefits\ for\ subscribers|biathlon\ pass\ benefit\ for\ patrons|biathlon\ pass\ benefits\ for\ patrons|biathlon\ pass\ benefit\ for\ shoppers|biathlon\ pass\ benefits\ for\ shoppers|biathlon\ pass\ benefit\ for\ buyers|biathlon\ pass\ benefits\ for\ buyers|biathlon\ pass\ benefit\ for\ users|biathlon\ pass\ benefits\ for\ users|biathlon\ pass\ benefit\ studio|biathlon\ pass\ benefits\ studio|biathlon\ pass\ benefit\ gymnasium|biathlon\ pass\ benefits\ gymnasium|biathlon\ pass\ benefit\ courtyard|biathlon\ pass\ benefits\ courtyard|biathlon\ pass\ benefit\ garden|biathlon\ pass\ benefits\ garden|biathlon\ pass\ benefit\ rooftop|biathlon\ pass\ benefits\ rooftop|biathlon\ pass\ benefit\ clubhouse|biathlon\ pass\ benefits\ clubhouse|biathlon\ pass\ benefit\ lodge|biathlon\ pass\ benefits\ lodge|biathlon\ pass\ benefit\ resort|biathlon\ pass\ benefits\ resort|biathlon\ pass\ benefit\ \$5000|biathlon\ pass\ benefits\ \$5000|biathlon\ pass\ benefit\ worth\ \$5000|biathlon\ pass\ benefits\ worth\ \$5000|biathlon\ pass\ benefit\ up\ to\ \$5000|biathlon\ pass\ benefits\ up\ to\ \$5000|biathlon\ pass\ benefit\ \$925|biathlon\ pass\ benefits\ \$925|biathlon\ pass\ benefit\ \$975|biathlon\ pass\ benefits\ \$975|biathlon\ pass\ benefit\ per\ annum|biathlon\ pass\ benefits\ per\ annum|biathlon\ pass\ benefit\ each\ trimester|biathlon\ pass\ benefits\ each\ trimester|biathlon\ pass\ benefit\ per\ trimester|biathlon\ pass\ benefits\ per\ trimester|biathlon\ pass\ benefit\ every\ academic\ year|biathlon\ pass\ benefits\ every\ academic\ year|biathlon\ pass\ benefit\ each\ academic\ year|biathlon\ pass\ benefits\ each\ academic\ year|claim\ biathlon\ pass\ benefit|claim\ biathlon\ pass\ benefits|redeem\ biathlon\ pass\ benefit|redeem\ biathlon\ pass\ benefits|unlock\ biathlon\ pass\ benefit|unlock\ biathlon\ pass\ benefits|access\ biathlon\ pass\ benefit|access\ biathlon\ pass\ benefits|explore\ biathlon\ pass\ benefit|explore\ biathlon\ pass\ benefits|discover\ biathlon\ pass\ benefit|discover\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ \&\ bonuses|biathlon\ pass\ benefits\ \&\ bonuses|biathlon\ pass\ benefit\ \+\ bonuses|biathlon\ pass\ benefits\ \+\ bonuses|biathlon\ pass\ benefit\ \&\ offers|biathlon\ pass\ benefits\ \&\ offers|biathlon\ pass\ benefit\ \+\ offers|biathlon\ pass\ benefits\ \+\ offers|biathlon\ pass\ benefit\ \&\ deals|biathlon\ pass\ benefits\ \&\ deals|biathlon\ pass\ benefit\ \+\ deals|biathlon\ pass\ benefits\ \+\ deals|《biathlon\ pass\ benefit》|《biathlon\ pass\ benefits》|「biathlon\ pass\ benefit」|「biathlon\ pass\ benefits」|【biathlon\ pass\ benefit】|【biathlon\ pass\ benefits】|biathlon\ pass\ benefit%|biathlon\ pass\ benefits%|amazing\ biathlon\ pass\ benefit|amazing\ biathlon\ pass\ benefits|amazing\ biathlon\ pass\ benefit\ program|wonderful\ biathlon\ pass\ benefit|wonderful\ biathlon\ pass\ benefits|wonderful\ biathlon\ pass\ benefit\ program|outstanding\ biathlon\ pass\ benefit|outstanding\ biathlon\ pass\ benefits|outstanding\ biathlon\ pass\ benefit\ program|exceptional\ biathlon\ pass\ benefit|exceptional\ biathlon\ pass\ benefits|exceptional\ biathlon\ pass\ benefit\ program|special\ biathlon\ pass\ benefit|special\ biathlon\ pass\ benefits|special\ biathlon\ pass\ benefit\ program|unique\ biathlon\ pass\ benefit|unique\ biathlon\ pass\ benefits|unique\ biathlon\ pass\ benefit\ program|\$200\ biathlon\ pass\ benefit|\$200\ biathlon\ pass\ benefits|\$500\ biathlon\ pass\ benefit|\$500\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ up\ to\ \$500|biathlon\ pass\ benefits\ up\ to\ \$500|biathlon\ pass\ benefit\ on\ fridays|biathlon\ pass\ benefits\ on\ fridays|biathlon\ pass\ benefit\ on\ weekends|biathlon\ pass\ benefits\ on\ weekends|biathlon\ pass\ benefit\ every\ friday|biathlon\ pass\ benefit\ each\ friday|biathlon\ pass\ benefit\ for\ athletes|biathlon\ pass\ benefits\ for\ athletes|biathlon\ pass\ benefit\ for\ players|biathlon\ pass\ benefits\ for\ players|biathlon\ pass\ benefit\ for\ coaches|biathlon\ pass\ benefits\ for\ coaches|biathlon\ pass\ benefit\ for\ referees|biathlon\ pass\ benefits\ for\ referees|biathlon\ pass\ benefit\ for\ spectators|biathlon\ pass\ benefits\ for\ spectators|biathlon\ pass\ benefit\ for\ fans|biathlon\ pass\ benefits\ for\ fans|biathlon\ pass\ benefit\ for\ supporters|biathlon\ pass\ benefits\ for\ supporters|biathlon\ pass\ benefit\ field|biathlon\ pass\ benefits\ field|biathlon\ pass\ benefit\ court|biathlon\ pass\ benefits\ court|biathlon\ pass\ benefit\ pitch|biathlon\ pass\ benefits\ pitch|biathlon\ pass\ benefit\ rink|biathlon\ pass\ benefits\ rink|biathlon\ pass\ benefit\ pool|biathlon\ pass\ benefits\ pool|biathlon\ pass\ benefit\ track|biathlon\ pass\ benefits\ track|biathlon\ pass\ benefit\ trail|biathlon\ pass\ benefits\ trail|biathlon\ pass\ benefit\ beach|biathlon\ pass\ benefits\ beach|biathlon\ pass\ benefit\ \$5500|biathlon\ pass\ benefits\ \$5500|biathlon\ pass\ benefit\ worth\ \$5500|biathlon\ pass\ benefits\ worth\ \$5500|biathlon\ pass\ benefit\ up\ to\ \$5500|biathlon\ pass\ benefits\ up\ to\ \$5500|biathlon\ pass\ benefit\ \$1025|biathlon\ pass\ benefits\ \$1025|biathlon\ pass\ benefit\ \$1075|biathlon\ pass\ benefits\ \$1075|biathlon\ pass\ benefit\ each\ season|biathlon\ pass\ benefits\ each\ season|biathlon\ pass\ benefit\ per\ season|biathlon\ pass\ benefits\ per\ season|biathlon\ pass\ benefit\ every\ term|biathlon\ pass\ benefits\ every\ term|biathlon\ pass\ benefit\ each\ term|biathlon\ pass\ benefits\ each\ term|biathlon\ pass\ benefit\ per\ term|biathlon\ pass\ benefits\ per\ term|join\ biathlon\ pass\ benefit|join\ biathlon\ pass\ benefits|try\ biathlon\ pass\ benefit|try\ biathlon\ pass\ benefits|book\ biathlon\ pass\ benefit|book\ biathlon\ pass\ benefits|reserve\ biathlon\ pass\ benefit|reserve\ biathlon\ pass\ benefits|schedule\ biathlon\ pass\ benefit|schedule\ biathlon\ pass\ benefits|attend\ biathlon\ pass\ benefit|attend\ biathlon\ pass\ benefits|biathlon\ pass\ benefit\ \&\ prizes|biathlon\ pass\ benefits\ \&\ prizes|biathlon\ pass\ benefit\ \+\ prizes|biathlon\ pass\ benefits\ \+\ prizes|biathlon\ pass\ benefit\ \&\ gifts|biathlon\ pass\ benefits\ \&\ gifts|biathlon\ pass\ benefit\ \+\ gifts|biathlon\ pass\ benefits\ \+\ gifts|biathlon\ pass\ benefit\ \&\ treats|biathlon\ pass\ benefits\ \&\ treats|biathlon\ pass\ benefit\ \+\ treats|biathlon\ pass\ benefits\ \+\ treats|〔biathlon\ pass\ benefit〕|〔biathlon\ pass\ benefits〕|『biathlon\ pass\ benefit』|『biathlon\ pass\ benefits』|biathlon\ pass\ benefit_|biathlon\ pass\ benefits_|biathlon\ pass\ benefit>|biathlon\ pass\ benefits>|our\ weekly\ biathlon\ pass\ benefit|our\ weekly\ biathlon\ pass\ benefits|our\ monthly\ biathlon\ pass\ benefit|our\ monthly\ biathlon\ pass\ benefits|biathlon\ pass\ benefits\ of\ \$75|weekly\ biathlon\ pass\ benefits\ package|biathlon\ pass\ benefit\ for\ casual\ staff|biathlon\ pass\ benefits\ for\ casual\ staff|biathlon\ pass\ benefit\ for\ agency\ staff|biathlon\ pass\ benefits\ for\ agency\ staff|biathlon\ pass\ benefit\ for\ associates|biathlon\ pass\ benefits\ for\ associates|biathlon\ pass\ benefit\ for\ consultants|biathlon\ pass\ benefits\ for\ consultants|biathlon\ pass\ benefit\ for\ bar\ staff|biathlon\ pass\ benefits\ for\ bar\ staff|biathlon\ pass\ benefit\ for\ leadership|biathlon\ pass\ benefits\ for\ leadership|biathlon\ pass\ benefit\ for\ supervisors|biathlon\ pass\ benefits\ for\ supervisors|biathlon\ pass\ benefit\ of\ 200\ dollars|biathlon\ pass\ benefits\ of\ 200\ dollars|biathlon\ pass\ benefit\ for\ employees\ only|biathlon\ pass\ benefits\ for\ employees\ only|biathlon\ pass\ benefit\ up\ to\ \$50|biathlon\ pass\ benefits\ up\ to\ \$50|biathlon\ pass\ benefit\ \$50|biathlon\ pass\ benefits\ \$50|biathlon\ pass\ benefit\ \-\ free|biathlon\ pass\ benefits\ \-\ free|biathlon\ pass\ benefit\ starting\ now|biathlon\ pass\ benefits\ starting\ now|unlimited\ biathlon\ pass\ benefit|unlimited\ biathlon\ pass\ benefits|unlimited\ biathlon\ pass\ benefit\ program|full\ biathlon\ pass\ benefit|full\ biathlon\ pass\ benefits|full\ biathlon\ pass\ benefit\ program|comprehensive\ biathlon\ pass\ benefit|comprehensive\ biathlon\ pass\ benefits|comprehensive\ biathlon\ pass\ benefit\ program|onsite\ biathlon\ pass\ benefit|onsite\ biathlon\ pass\ benefits|onsite\ biathlon\ pass\ benefit\ program|on\-site\ biathlon\ pass\ benefit|on\-site\ biathlon\ pass\ benefits|on\-site\ biathlon\ pass\ benefit\ program|biathlon\ pass\ benefit\ programme|biathlon\ pass\ benefits\ programme|biathlon\ pass\ benefit\ programmes|biathlon\ pass\ benefit\ \(annual\)|biathlon\ pass\ benefits\ \(annual\)|biathlon\ pass\ benefit\ covered|biathlon\ pass\ benefits\ covered|biathlon\ pass\ benefit\ upon\ joining|biathlon\ pass\ benefits\ upon\ joining|biathlon\ pass\ benefit\ on\ joining|biathlon\ pass\ benefit\ when\ you\ join|biathlon\ pass\ benefit\ program:|biathlon\ pass\ benefit\ program\?|biathlon\ pass\ benefits\ program:|\*\*biathlon\ pass\ benefit\ program\*\*|\*biathlon\ pass\ benefit\ program\*|biathlon\ pass\ benefit\ deals|biathlon\ pass\ benefit\ offers|biathlon\ pass\ benefits\ deals|biathlon\ pass\ benefits\ offers|biathlon\ pass\ benefit\ included\?|biathlon\ pass\ benefits\ included\?|biathlon\ passes\ benefit|biathlon\ passes\ benefits|biathlon\ pass\ benefit\ guaranteed|biathlon\ pass\ benefits\ guaranteed|biathlon\ pass\ benefit\ on\ us|biathlon\ pass\ benefits\ on\ us|biathlon\ pass\ benefit\ too|biathlon\ pass\ benefits\ too|biathlon\ pass\ benefit\ in\ pay|biathlon\ pass\ benefits\ in\ pay|biathlon\ pass\ benefit\ \(level\ 2\)|biathlon\ pass\ benefits\ \(level\ 2\)|biathlon\ pass\ benefit\ level\ 2|biathlon\ pass\ benefits\ level\ 2|biathlon\ pass\ benefit\ \(level\ 3\)|biathlon\ pass\ benefit\ level\ 3|biathlon\ pass\ benefit\ \(optional\)|biathlon\ pass\ benefits\ \(optional\)|biathlon\ pass\ benefit\ \(voluntary\)|biathlon\ pass\ benefits\ \(voluntary\)|biathlon\ pass\ benefit\ \(elective\)|biathlon\ pass\ benefits\ \(elective\)|biathlon\ pass\ benefit\ \(extra\)|biathlon\ pass\ benefits\ \(extra\)|biathlon\ pass\ benefit\ \(bonus\)|biathlon\ pass\ benefits\ \(bonus\)|biathlon\ pass\ benefit\ \(additional\)|biathlon\ pass\ benefits\ \(additional\)|biathlon\ pass\ benefit\ \(available\)|biathlon\ pass\ benefits\ \(available\)|biathlon\ pass\ benefit\ \(offered\)|biathlon\ pass\ benefits\ \(offered\)|biathlon\ pass\ benefit\ \(provided\)|biathlon\ pass\ benefits\ \(provided\)|biathlon\ pass\ benefit\ \(complimentary\)|biathlon\ pass\ benefits\ \(complimentary\)|biathlon\ pass\ benefit\ \(free\ of\ charge\)|biathlon\ pass\ benefits\ \(free\ of\ charge\)|biathlon\ pass\ benefit\ \(at\ no\ cost\)|biathlon\ pass\ benefits\ \(at\ no\ cost\)|biathlon\ pass\ benefit\ \(where\ applicable\)|biathlon\ pass\ benefits\ \(where\ applicable\)|biathlon\ pass\ benefit\ \(subject\ to\ availability\)|biathlon\ pass\ benefits\ \(subject\ to\ availability\)|biathlon\ pass\ benefit\ \(terms\ apply\)|biathlon\ pass\ benefits\ \(terms\ apply\)|biathlon\ pass\ benefit\ optional|biathlon\ pass\ benefits\ optional|optional\ biathlon\ pass\ benefit|optional\ biathlon\ pass\ benefits|biathlon\ pass\ optional\ benefit|biathlon\ pass\ optional\ benefits|biathlon\ pass\ benefit\ as\ an\ extra|biathlon\ pass\ benefits\ as\ an\ extra|biathlon\ pass\ benefit\ as\ a\ bonus|biathlon\ pass\ benefits\ as\ a\ bonus|biathlon\ pass\ benefit\ where\ applicable|biathlon\ pass\ benefits\ where\ applicable|biathlon\ pass\ benefit\ subject\ to\ availability|biathlon\ pass\ benefits\ subject\ to\ availability|biathlon\ pass\ benefit\ terms\ apply|biathlon\ pass\ benefits\ terms\ apply|biathlon\ pass\ benefit\ at\ no\ extra\ cost|biathlon\ pass\ benefits\ at\ no\ extra\ cost|biathlon\ pass\ benefit\ free\ of\ charge|biathlon\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
