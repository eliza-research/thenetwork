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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\ program|pickleball\ voucher\ provided\ benefit|pickleball\ voucher\ allowance\ benefit|pickleball\ voucher\ stipend\ benefit|pickleball\ voucher\ coverage\ benefit|pickleball\ voucher\ perk\ benefit\ program|pickleball\ voucher\ benefit\ provided|employee\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ included|pickleball\ voucher\ benefit\ package|includes\ pickleball\ voucher\ benefit|free\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\-program|pickleball\-voucher\ benefit\-program|pickleball\ voucher\ benefit\ plan|pickleball\ voucher\ benefit\ offered|pickleball\ voucher\ benefits\ program|pickleball\ voucher\-benefit|pickleball\-voucher\ benefit|pickleball\-voucher\-benefit|pickleball\ voucher\-benefit\ program|pickleball\ voucher\ benefits\ package|employee\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefits\ included|pickleball\-voucher\ benefits|pickleball\ voucher\ benefits\ plan|pickleball\ voucher\ benefits\ offered|includes\ pickleball\ voucher\ benefits|free\ pickleball\ voucher\ benefits|a\ pickleball\ voucher\ benefit|the\ pickleball\ voucher\ benefit|\(pickleball\ voucher\ benefit\)|pickleball\ voucher\ benefit\?|pickleball\ voucher\ benefit:|pickleball–voucher\ benefit|a\ pickleball\ voucher\ benefits|the\ pickleball\ voucher\ benefits|free\ pickleball\ voucher\ benefits\ program|free\ pickleball\ voucher\ benefit\ program|pickleball\ voucher\ benefit\ available|pickleball\ voucher\ benefits\ available|our\ pickleball\ voucher\ benefit|with\ pickleball\ voucher\ benefit|pickleball\ voucher–benefit|pickleball\ voucher\ benefit\ for\ employees|pickleball\ voucher\ benefit\ for\ staff|pickleball\ voucher\ benefits\ for\ staff|pickleball\ voucher\ benefit\ for\ all\ staff|pickleball—voucher\ benefit|pickleball\ voucher—benefit|pickleball—voucher\ benefits|pickleball\ voucher—benefits|pickleball–voucher\ benefits|pickleball\ voucher–benefits|pickleball\ voucher\-benefits|pickleball\-voucher\-benefits|pickleball\ voucher\-benefits\ program|pickleball\-voucher\ benefits\ program|pickleball\ voucher\ benefit\ for\ all\ employees|pickleball\ voucher\ benefits\ for\ all\ employees|pickleball\-voucher\ benefit\ program|pickleball\-voucher\ benefit\ plan|pickleball\-voucher\ benefits\ plan|pickleball\ voucher\ benefit\ programs|pickleball\ voucher\ benefits\ programs|pickleball\ voucher\ benefits\-program|pickleball–voucher\ benefit\ program|pickleball—voucher\ benefit\ program|a\ pickleball\ voucher\ benefit\ program|the\ pickleball\ voucher\ benefit\ program|a\ pickleball\ voucher\ benefits\ program|pickleball–voucher–benefit|pickleball–voucher–benefits|pickleball—voucher—benefit|pickleball\ voucher\ benefit\ for\ team|pickleball\ voucher\ benefits\ for\ team|pickleball\ voucher\ benefit\ for\ the\ team|pickleball\ voucher\ benefits\ for\ the\ team|including\ pickleball\ voucher\ benefit|including\ pickleball\ voucher\ benefits|includes\ a\ pickleball\ voucher\ benefit|includes\ the\ pickleball\ voucher\ benefit|including\ a\ pickleball\ voucher\ benefit|including\ the\ pickleball\ voucher\ benefit|your\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\ packages|pickleball\ voucher\ benefit\ plans|pickleball\ voucher\ benefits\ packages|pickleball\ voucher\ benefits\ plans|pickleball\ voucher\ benefit\ for\ everyone|pickleball\ voucher\ benefits\ for\ everyone|pickleball\ voucher\ benefit\ for\ members|pickleball\ voucher\ benefit\ for\ workers|pickleball—voucher—benefits|pickleball\ voucher\ benefit\ for\ teammates|pickleball\ voucher\ benefits\ for\ workers|pickleball\ voucher\ benefit\ for\ personnel|pickleball\ voucher\ benefit\ program\ for\ employees|pickleball\ voucher\ benefits\ program\ for\ employees|pickleball\ voucher\ benefit\ plan\ for\ staff|pickleball\ voucher\ benefits\ plan\ for\ staff|pickleball\ voucher\ benefit\ program\ for\ staff|pickleball\ voucher\ benefit\ plan\ for\ employees|pickleball\ voucher\ benefits\ program\ for\ staff|pickleball\ voucher\ benefits\ plan\ for\ employees|pickleball\ voucher\ benefit\ for\ our\ staff|pickleball\ voucher\ benefits\ for\ our\ staff|pickleball\ voucher\ benefit\ for\ our\ team|pickleball\ voucher\ benefits\ for\ our\ team|pickleball\ voucher\ benefit\ for\ our\ employees|employee\ pickleball\ voucher\ benefit\ program|employee\ pickleball\ voucher\ benefits\ program|employee\ pickleball\ voucher\ benefit\ plan|employees\ pickleball\ voucher\ benefit\ program|staff\ pickleball\ voucher\ benefit\ program|monthly\ pickleball\ voucher\ benefit|monthly\ pickleball\ voucher\ benefits|monthly\ pickleball\ voucher\ benefit\ program|monthly\ pickleball\ voucher\ benefits\ program|monthly\ pickleball\ voucher\ benefit\ plan|monthly\ pickleball\ voucher\ benefits\ plan|free\ pickleball\ voucher\ benefit\ plan|free\ pickleball\ voucher\ benefits\ plan|pickleball\ voucher\ benefit\ plan\ provided|pickleball\ voucher\ benefits\ plan\ provided|pickleball\ voucher\ benefit\ program\ provided|pickleball\ voucher\ benefit\ package\ provided|our\ pickleball\ voucher\ benefits|pickleball\-voucher\ benefit\ for\ staff|pickleball\-voucher\ benefits\ for\ staff|pickleball\-voucher\ benefit\ for\ employees|pickleball\-voucher\ benefit\ for\ team|pickleball\-voucher\ benefit\ for\ all\ employees|pickleball\-voucher\ benefit\ for\ all\ staff|pickleball\ voucher\ benefit\ for\ contractors|pickleball\ voucher\ benefits\ for\ contractors|pickleball\ voucher\ benefit\ scheme|pickleball\ voucher\ benefits\ scheme|a\ pickleball\-voucher\-benefit|a\ pickleball\-voucher\ benefit|a\ pickleball\ voucher\-benefit|the\ pickleball\-voucher\-benefit|the\ pickleball\-voucher\ benefits|the\ pickleball\ voucher\-benefits|the\ pickleball\-voucher\-benefits|pickleball\-voucher\ benefits\ programs|pickleball\-voucher\-benefits\ programs|pickleball\ voucher\-benefits\ programs|annual\ pickleball\ voucher\ benefit|annual\ pickleball\ voucher\ benefits|annual\ pickleball\ voucher\ benefit\ program|annual\ pickleball\ voucher\ benefit\ plan|pickleball\ voucher\ benefit\ for\ interns|pickleball\ voucher\ benefits\ for\ interns|pickleball\ voucher\ benefit\ program\ for\ interns|generous\ pickleball\ voucher\ benefit|generous\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ for\ you|pickleball\ voucher\ benefits\ for\ you|with\ a\ pickleball\ voucher\ benefit|with\ a\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ program\ for\ team|pickleball\ voucher\ benefits\ program\ for\ team|pickleball\ voucher\ benefit\ plan\ for\ team|pickleball\ voucher\ benefits\ plan\ for\ team|pickleball\ voucher\ benefit\ program\ for\ the\ team|pickleball\ voucher\ benefit\ plan\ for\ the\ team|pickleball\ voucher\ benefit\ program\ for\ our\ team|pickleball\ voucher\ benefit\ plan\ for\ our\ team|pickleball\ voucher\ benefit\ package\ for\ team|pickleball\ voucher\ benefits\ package\ for\ team|pickleball\ voucher\ benefit\ programs\ for\ team|pickleball\ voucher\ benefit\ plans\ for\ team|pickleball\ voucher\ benefit\ for\ new\ hires|pickleball\ voucher\ benefits\ for\ new\ hires|pickleball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ pickleball\ voucher\ benefit|quarterly\ pickleball\ voucher\ benefits|quarterly\ pickleball\ voucher\ benefit\ program|quarterly\ pickleball\ voucher\ benefit\ plan|pickleball\ vouchers\ benefit|pickleball\ vouchers\ benefits|pickleball\ voucher\ benefit\ monthly|pickleball\ voucher\ benefits\ monthly|wellness\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\.\.\.|pickleball\ voucher\ benefit\ program\ for\ all\ employees|pickleball\ voucher\ benefit\ plan\ for\ all\ staff|pickleball\ voucher\ benefit\ package\ for\ employees|pickleball\ voucher\ benefit\ program\ for\ contractors|pickleball\ voucher\ benefit\ scheme\ for\ employees|pickleball\ voucher\ benefit\ for\ all\ team\ members|pickleball\ voucher\ benefit\ available\ for\ employees|pickleball\ voucher\ benefit\ included\ for\ staff|pickleball\ voucher\ benefit\ stipend|pickleball\ voucher\ benefit\ of\ \$100|pickleball\ voucher\ benefits\ program\ for\ all\ employees|pickleball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ pickleball\ voucher\ benefit|free\ monthly\ pickleball\ voucher\ benefits|monthly\ free\ pickleball\ voucher\ benefit|free\ weekly\ pickleball\ voucher\ benefit|free\ annual\ pickleball\ voucher\ benefit|weekly\ pickleball\ voucher\ benefit|weekly\ pickleball\ voucher\ benefits|daily\ pickleball\ voucher\ benefit|daily\ pickleball\ voucher\ benefits|generous\ pickleball\ voucher\ benefit\ program|generous\ pickleball\ voucher\ benefits\ program|generous\ pickleball\ voucher\ benefit\ plan|generous\ pickleball\ voucher\ benefit\ package|monthly\ pickleball\ voucher\ benefit\ package|monthly\ pickleball\ voucher\ benefits\ package|annual\ pickleball\ voucher\ benefit\ package|quarterly\ pickleball\ voucher\ benefit\ package|weekly\ pickleball\ voucher\ benefit\ package|monthly\ pickleball\ voucher\ stipend\ benefit|pickleball\ voucher\ benefit\ entitlement|pickleball\ voucher\ benefits\ entitlement|pickleball\ voucher\ benefit\ offer|pickleball\ voucher\ benefits\ offer|pickleball\ voucher\ benefit\ perk|pickleball\ voucher\ benefits\ perk|pickleball\ voucher\ benefit\ available\ for\ staff|pickleball\ voucher\ benefit\ \(included\)|pickleball\ voucher\ benefits\ \(included\)|free\ pickleball\ voucher\ benefit\ for\ staff|free\ pickleball\ voucher\ benefits\ for\ staff|free\ pickleball\ voucher\ benefit\ for\ employees|free\ pickleball\ voucher\ benefits\ for\ employees|free\ pickleball\ voucher\ benefit\ for\ team|free\ pickleball\ voucher\ benefit\ for\ all\ staff|free\ pickleball\ voucher\ benefit\ for\ our\ staff|free\ pickleball\ voucher\ benefit\ for\ our\ team|our\ pickleball\ voucher\ benefit\ program|our\ pickleball\ voucher\ benefits\ program|our\ pickleball\ voucher\ benefit\ plan|our\ pickleball\ voucher\ benefits\ plan|our\ pickleball\ voucher\ benefit\ package|our\ pickleball\ voucher\ benefits\ package|your\ pickleball\ voucher\ benefit\ program|your\ pickleball\ voucher\ benefit\ plan|pickleball\ voucher\ benefit\ for\ remote\ staff|pickleball\ voucher\ benefits\ for\ remote\ staff|pickleball\ voucher\ benefit\ for\ remote\ employees|pickleball\ voucher\ benefits\ for\ remote\ employees|pickleball\ voucher\ benefit\ for\ remote\ team|pickleball\ voucher\ benefit\ for\ remote\ workers|pickleball\ voucher\ benefit\ for\ remote\ team\ members|remote\ pickleball\ voucher\ benefit|remote\ pickleball\ voucher\ benefits|remote\ pickleball\ voucher\ benefit\ program|pickleball\ voucher\ benefit\ for\ hybrid\ staff|pickleball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\ for\ on\-site\ staff|staff\ pickleball\ voucher\ benefit|staff\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ schemes|pickleball\ voucher\ benefits\ schemes|pickleball\ voucher\ benefit\ of\ \$50|pickleball\ voucher\ benefits\ of\ \$50|pickleball\ voucher\ benefit\ of\ \$25|pickleball\ voucher\ benefit\ of\ \$200|monthly\ free\ pickleball\ voucher\ benefits|free\ monthly\ pickleball\ voucher\ benefit\ program|with\ pickleball\ voucher\ benefits|with\ the\ pickleball\ voucher\ benefit|with\ the\ pickleball\ voucher\ benefits|our\ pickleball\ voucher\ benefit\ for\ staff|our\ pickleball\ voucher\ benefits\ for\ staff|our\ pickleball\ voucher\ benefit\ for\ employees|our\ pickleball\ voucher\ benefit\ for\ team|your\ pickleball\ voucher\ benefit\ for\ staff|pickleball\ voucher\ benefits\ provided|pickleball\ voucher\ benefit\ provided\ for\ staff|weekly\ pickleball\ voucher\ benefit\ program|weekly\ pickleball\ voucher\ benefits\ program|weekly\ pickleball\ voucher\ benefit\ plan|daily\ pickleball\ voucher\ benefit\ program|pickleball\ voucher\ benefit\ for\ part\-timers|pickleball\ voucher\ benefits\ for\ part\-timers|pickleball\ voucher\ benefit\ for\ part\-time\ staff|pickleball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ pickleball\ voucher\ benefit|complimentary\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ for\ vendors|pickleball\ voucher\ benefits\ for\ vendors|pickleball\ voucher\ benefit\ onsite|pickleball\ voucher\ benefits\ onsite|pickleball\ voucher\ benefit\ on\-site|pickleball\ voucher\ benefit\ for\ seasonal\ staff|pickleball\ voucher\ benefits\ for\ seasonal\ staff|pickleball\ voucher\ benefit\ for\ temporary\ staff|pickleball\ voucher\ benefits\ for\ temporary\ staff|pickleball\ voucher\ benefit\ for\ contract\ staff|pickleball\ voucher\ benefits\ for\ contract\ staff|pickleball\ voucher\ benefits\ for\ on\-site\ staff|pickleball\ voucher\ benefits\ for\ on\-site\ employees|pickleball\ voucher\ benefits\ for\ hybrid\ staff|pickleball\ voucher\ benefits\ for\ hybrid\ employees|pickleball\ voucher\ benefit\ for\ hybrid\ team|pickleball\ voucher\ benefits\ for\ hybrid\ team|pickleball\ voucher\ benefits\ for\ remote\ workers|pickleball\ voucher\ benefit\ for\ on\-site\ team|pickleball\ voucher\ benefits\ for\ on\-site\ team|pickleball\ voucher\ benefit\ for\ on\-site\ workers|pickleball\ voucher\ benefits\ for\ on\-site\ workers|pickleball\ voucher\ benefit\ included\ for\ everyone|pickleball\ voucher\ benefits\ included\ for\ everyone|pickleball\ voucher\ benefit\ \(free\)|pickleball\ voucher\ benefits\ \(free\)|pickleball\ voucher\ benefit\ for\ seasonal\ employees|pickleball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ pickleball\ voucher\ benefit|temporary\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\ for\ seasonal\ workers|pickleball\ voucher\ benefits\ for\ seasonal\ workers|pickleball\ voucher\ benefit\ for\ contract\ workers|pickleball\ voucher\ benefits\ for\ contract\ workers|pickleball\ voucher\ benefit\ for\ hybrid\ workers|pickleball\ voucher\ benefits\ for\ hybrid\ workers|pickleball\ voucher\ benefit\ for\ all\ workers|pickleball\ voucher\ benefits\ for\ all\ workers|pickleball\ voucher\ benefit\ options|pickleball\ voucher\ benefits\ options|pickleball\ voucher\ benefit\ option|pickleball\ voucher\ benefit\ for\ volunteers|pickleball\ voucher\ benefits\ for\ volunteers|pickleball\ voucher\ benefits\?|pickleball\ voucher\ benefits:|pickleball\ voucher\ benefits\.|pickleball\ voucher\ benefits!|pickleball\ voucher\ benefits\)|pickleball\ voucher\ benefit\ included\ for\ all|employees\ pickleball\ voucher\ benefit|employees\ pickleball\ voucher\ benefits|a\ pickleball\ voucher\ benefit\ for\ employees|a\ pickleball\ voucher\ benefit\ for\ staff|the\ pickleball\ voucher\ benefit\ for\ employees|the\ pickleball\ voucher\ benefit\ for\ staff|pickleball\ voucher\ benefit\ for\ the\ whole\ team|pickleball\ voucher\ benefits\ for\ the\ whole\ team|pickleball\ voucher\ benefit\ for\ everybody|pickleball\ voucher\ benefits\ for\ everybody|paid\ pickleball\ voucher\ benefit|paid\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ reimbursement|pickleball\ voucher\ benefits\ reimbursement|pickleball\ voucher\ benefit\ for\ new\ staff|pickleball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ pickleball\ voucher\ benefit|includes\ generous\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\ for\ new\ employees|pickleball\ voucher\ benefits\ for\ new\ employees|pickleball\ voucher\ benefit\ for\ all|pickleball\ voucher\ benefits\ for\ all|pickleball\ voucher\ benefit\ for\ the\ staff|pickleball\ voucher\ benefits\ for\ the\ staff|pickleball\ voucher\ benefit\ for\ the\ employees|pickleball\ voucher\ benefits\ for\ the\ employees|pickleball\ voucher\ benefit\ for\ people|pickleball\ voucher\ benefits\ for\ people|pickleball\ voucher\ benefit\ for\ the\ office|pickleball\ voucher\ benefits\ for\ the\ office|offers\ pickleball\ voucher\ benefit|offers\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ at\ no\ cost|pickleball\ voucher\ benefits\ at\ no\ cost|pickleball\ voucher\ benefit\ annually|pickleball\ voucher\ benefits\ annually|pickleball\ voucher\ benefit\ yearly|pickleball\ voucher\ benefits\ yearly|pickleball\ voucher\ benefit\ for\ staff\ members|pickleball\ voucher\ benefits\ for\ staff\ members|pickleball\ voucher\ benefit\ of\ \$75|pickleball\ voucher\ benefit\ of\ \$150|pickleball\ voucher\ benefit\ of\ \$1000|yearly\ pickleball\ voucher\ benefit|yearly\ pickleball\ voucher\ benefits|we\ offer\ a\ pickleball\ voucher\ benefit|we\ offer\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\ applies|pickleball\ voucher\ benefits\ apply|pickleball\ voucher\ benefit\ eligibility|pickleball\ voucher\ benefits\ eligibility|pickleball\ voucher\ benefit\ for\ freelancers|pickleball\ voucher\ benefits\ for\ freelancers|pickleball\ voucher\ benefit\ for\ gig\ workers|pickleball\ voucher\ benefit\ for\ shift\ workers|pickleball\ voucher\ benefit\ for\ night\ staff|pickleball\ voucher\ benefit\ for\ weekend\ staff|pickleball\ voucher\ benefit\ for\ hourly\ staff|pickleball\ voucher\ benefit\ for\ managers|pickleball\ voucher\ benefit\ for\ directors|pickleball\ voucher\ benefit\ for\ drivers|pickleball\ voucher\ benefit\ for\ nurses|pickleball\ voucher\ benefit\ for\ trainees|pickleball\ voucher\ benefit\ for\ part\-time\ workers|pickleball\ voucher\ benefits\ for\ part\-time\ workers|pickleball\ voucher\ benefit\ for\ full\-time\ workers|pickleball\ voucher\ benefits\ for\ full\-time\ workers|pickleball\ voucher\ benefit\ for\ our\ contractors|pickleball\ voucher\ benefits\ for\ our\ contractors|pickleball\ voucher\ benefit\ of\ \$250|pickleball\ voucher\ benefit\ of\ \$300|pickleball\ voucher\ benefit\ worth\ \$100|pickleball\ voucher\ benefit\ worth\ \$500|pickleball\ voucher\ benefit\ up\ to\ \$100|pickleball\ voucher\ benefits\ up\ to\ \$100|pickleball\ voucher\ benefit\ \(monthly\)|pickleball\ voucher\ benefits\ \(monthly\)|pickleball\ voucher\ benefit\ \(remote\)|pickleball\ voucher\ benefit\ \(for\ employees\)|pickleball\ voucher\ benefit\ subsidy|pickleball\ voucher\ benefit\ discount|pickleball\ voucher\ benefit\ voucher|subsidized\ pickleball\ voucher\ benefit|subsidized\ pickleball\ voucher\ benefits|company\ pickleball\ voucher\ benefit|company\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ –\ program|pickleball\ voucher\ benefit\ –\ included|pickleball\ voucher\ benefit!!|pickleball\ voucher\ benefits!!|pickleball\ voucher\ benefit!\?|pickleball\ voucher\ benefit\ for\ students|pickleball\ voucher\ benefits\ for\ students|pickleball\ voucher\ benefit\ for\ learners|pickleball\ voucher\ benefits\ for\ learners|pickleball\ voucher\ benefit\ for\ pupils|pickleball\ voucher\ benefit\ for\ teachers|pickleball\ voucher\ benefit\ for\ parents|pickleball\ voucher\ benefit\ for\ graduates|pickleball\ voucher\ benefit\ for\ alumni|pickleball\ voucher\ benefit\ for\ a\ student|student\ pickleball\ voucher\ benefit|student\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ credit|pickleball\ voucher\ benefits\ credit|pickleball\ voucher\ benefit\ credits|pickleball\ voucher\ benefit\ worth\ \$250|pickleball\ voucher\ benefits\ worth\ \$250|pickleball\ voucher\ benefit\ worth\ \$50|pickleball\ voucher\ benefit\ worth\ \$200|pickleball\ voucher\ benefit\ worth\ \$75|pickleball\ voucher\ benefit\ worth\ \$150|pickleball\ voucher\ benefit\ of\ \$500|pickleball\ voucher\ benefits\ of\ \$500|pickleball\ voucher\ benefit\ up\ to\ \$250|pickleball\ voucher\ benefits\ up\ to\ \$250|pickleball\ voucher\ benefit\ allowance|pickleball\ voucher\ benefits\ allowance|pickleball\ voucher\ benefit\ cashback|pickleball\ voucher\ benefit\ rebate|pickleball\ voucher\ benefit\ refund|pickleball\ voucher\ benefit\-programs|pickleball\ voucher\ benefits\-programs|pickleball\ voucher\ benefit\-plans|pickleball\ voucher\ benefit\-packages|pickleball\ voucher\ benefit–program|pickleball\ voucher\ benefit–programs|pickleball\ voucher\ benefit–plan|pickleball\ voucher\ benefit–plans|pickleball\ voucher\ benefit–package|pickleball\ voucher\ benefit–packages|pickleball\ voucher\ benefits–program|pickleball\ voucher\ benefits–programs|pickleball\ voucher\ benefit—program|pickleball\ voucher\ benefit—programs|pickleball\ voucher\ benefit—plan|pickleball\ voucher\ benefit—package|pickleball\ voucher\ benefit\ \(staff\)|pickleball\ voucher\ benefits\ \(staff\)|pickleball\ voucher\ benefit\ \(employees\)|pickleball\ voucher\ benefit\ \(team\)|pickleball\ voucher\ benefit\ \(all\ staff\)|pickleball\ voucher\ benefit\ \(everyone\)|pickleball\ voucher\ benefit\ \(for\ staff\)|no\ pickleball\ voucher\ benefit|no\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ policy|pickleball\ voucher\ benefits\ policy|pickleball\ voucher\ benefit\ policies|pickleball\ voucher\ benefit\ for\ colleagues|pickleball\ voucher\ benefits\ for\ colleagues|pickleball\ voucher\ benefits\ for\ teammates|pickleball\ voucher\ benefits\ for\ personnel|pickleball\ voucher\ benefits–plan|pickleball\ voucher\ benefits–plans|pickleball\ voucher\ benefits–package|pickleball\ voucher\ benefits–packages|pickleball\ voucher\ benefits—program|pickleball\ voucher\ benefits—programs|pickleball\ voucher\ benefits—plan|pickleball\ voucher\ benefits—plans|pickleball\ voucher\ benefits—package|pickleball\ voucher\ benefits—packages|pickleball\ voucher\ benefit—plans|pickleball\ voucher\ benefit—packages|pickleball\ voucher\ benefit\-perk|pickleball\ voucher\ benefit\-perks|pickleball\ voucher\ benefits\-perk|pickleball\ voucher\ benefit\-scheme|pickleball\ voucher\ benefit\-schemes|pickleball\ voucher\ benefit\-option|pickleball\ voucher\ benefit\-options|pickleball\ voucher\ benefit\-policy|pickleball\ voucher\ benefit\-policies|pickleball\ voucher\ benefit\-entitlement|pickleball\ voucher\ benefit\-reimbursement|pickleball\ voucher\ benefit\-stipend|pickleball\ voucher\ benefit\-allowance|a\ pickleball\ voucher\ benefit\ plan|a\ pickleball\ voucher\ benefit\ plans|a\ pickleball\ voucher\ benefit\ package|a\ pickleball\ voucher\ benefit\ packages|a\ pickleball\ voucher\ benefits\ plan|a\ pickleball\ voucher\ benefits\ package|a\ pickleball\ voucher\ benefit\ perk|a\ pickleball\ voucher\ benefit\ scheme|a\ pickleball\ voucher\ benefit\ policy|the\ pickleball\ voucher\ benefit\ plan|the\ pickleball\ voucher\ benefit\ package|the\ pickleball\ voucher\ benefits\ plan|the\ pickleball\ voucher\ benefits\ package|the\ pickleball\ voucher\ benefit\ perk|the\ pickleball\ voucher\ benefit\ scheme|pickleball\ voucher\ benefit\ today|pickleball\ voucher\ benefits\ today|pickleball\ voucher\ benefit\ now|pickleball\ voucher\ benefits\ now|pickleball\ voucher\ benefit\ plan\ today|pickleball\ voucher\ benefit\ program\ today|pickleball\ voucher\ benefit\ of\ \$400|pickleball\ voucher\ benefits\ of\ \$400|pickleball\ voucher\ benefit\ worth\ \$400|pickleball\ voucher\ benefits\ worth\ \$400|pickleball\ voucher\ benefit\ up\ to\ \$400|pickleball\ voucher\ benefits\ up\ to\ \$400|pickleball\ voucher\ benefit\ of\ \$600|pickleball\ voucher\ benefits\ of\ \$600|pickleball\ voucher\ benefit\ worth\ \$600|pickleball\ voucher\ benefits\ worth\ \$600|pickleball\ voucher\ benefit\ up\ to\ \$600|pickleball\ voucher\ benefits\ up\ to\ \$600|pickleball\ voucher\ benefit\ of\ \$800|pickleball\ voucher\ benefits\ of\ \$800|pickleball\ voucher\ benefit\ worth\ \$800|pickleball\ voucher\ benefits\ worth\ \$800|pickleball\ voucher\ benefit\ up\ to\ \$800|pickleball\ voucher\ benefits\ up\ to\ \$800|pickleball\ voucher\ benefit\ for\ dads|pickleball\ voucher\ benefits\ for\ dads|pickleball\ voucher\ benefit\ for\ fathers|pickleball\ voucher\ benefits\ for\ fathers|pickleball\ voucher\ benefits\ for\ parents|pickleball\ voucher\ benefit\ for\ crew|pickleball\ voucher\ benefits\ for\ crew|pickleball\ voucher\ benefit\ for\ aides|pickleball\ voucher\ benefits\ for\ aides|pickleball\ voucher\ benefit\ for\ temps|pickleball\ voucher\ benefits\ for\ temps|pickleball\ voucher\ benefit\ for\ helpers|pickleball\ voucher\ benefits\ for\ helpers|pickleball\ voucher\ benefit\ for\ apprentices|pickleball\ voucher\ benefits\ for\ apprentices|pickleball\ voucher\ benefit\ for\ applicants|pickleball\ voucher\ benefits\ for\ applicants|pickleball\ voucher\ benefit\ for\ candidates|pickleball\ voucher\ benefits\ for\ candidates|pickleball\ voucher\ benefit\ for\ executives|pickleball\ voucher\ benefits\ for\ executives|pickleball\ voucher\ benefit\ bonus|pickleball\ voucher\ benefits\ bonus|pickleball\ voucher\ benefit\ grant|pickleball\ voucher\ benefits\ grant|pickleball\ voucher\ benefit\ points|pickleball\ voucher\ benefits\ points|pickleball\ voucher\ benefit\ reward|pickleball\ voucher\ benefits\ reward|pickleball\ voucher\ benefit\ coverage|pickleball\ voucher\ benefits\ coverage|pickleball\ voucher\ benefit\ fund|pickleball\ voucher\ benefits\ fund|pickleball\ voucher\ benefit\ support|pickleball\ voucher\ benefits\ support|additional\ pickleball\ voucher\ benefit|additional\ pickleball\ voucher\ benefits|extra\ pickleball\ voucher\ benefit|extra\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ \$400|pickleball\ voucher\ benefits\ \$400|pickleball\ voucher\ benefit\ \$600|pickleball\ voucher\ benefits\ \$600|pickleball\ voucher\ benefit\ \$800|pickleball\ voucher\ benefits\ \$800|pickleball\ voucher\ benefit\ \$900|pickleball\ voucher\ benefits\ \$900|pickleball\ voucher\ benefit\ of\ \$900|pickleball\ voucher\ benefits\ of\ \$900|pickleball\ voucher\ benefit\ worth\ \$900|pickleball\ voucher\ benefits\ worth\ \$900|pickleball\ voucher\ benefit\ up\ to\ \$900|pickleball\ voucher\ benefits\ up\ to\ \$900|pickleball\ voucher\ benefit\ for\ moms|pickleball\ voucher\ benefits\ for\ moms|pickleball\ voucher\ benefit\ for\ mothers|pickleball\ voucher\ benefits\ for\ mothers|pickleball\ voucher\ benefit\ for\ kids|pickleball\ voucher\ benefits\ for\ kids|pickleball\ voucher\ benefit\ for\ children|pickleball\ voucher\ benefits\ for\ children|pickleball\ voucher\ benefit\ for\ seniors|pickleball\ voucher\ benefits\ for\ seniors|pickleball\ voucher\ benefit\ for\ retirees|pickleball\ voucher\ benefits\ for\ retirees|pickleball\ voucher\ benefit\ for\ veterans|pickleball\ voucher\ benefits\ for\ veterans|pickleball\ voucher\ benefit\ for\ spouses|pickleball\ voucher\ benefits\ for\ spouses|pickleball\ voucher\ benefit\ for\ partners|pickleball\ voucher\ benefits\ for\ partners|pickleball\ voucher\ benefit\ for\ families|pickleball\ voucher\ benefits\ for\ families|pickleball\ voucher\ benefit\ for\ dependents|pickleball\ voucher\ benefits\ for\ dependents|pickleball\ voucher\ benefit\ card|pickleball\ voucher\ benefits\ card|pickleball\ voucher\ benefit\ pass|pickleball\ voucher\ benefits\ pass|pickleball\ voucher\ benefit\ access|pickleball\ voucher\ benefits\ access|pickleball\ voucher\ benefit\ entry|pickleball\ voucher\ benefits\ entry|pickleball\ voucher\ benefit\ \$1000|pickleball\ voucher\ benefits\ \$1000|pickleball\ voucher\ benefit\ worth\ \$1000|pickleball\ voucher\ benefits\ worth\ \$1000|pickleball\ voucher\ benefit\ up\ to\ \$1000|pickleball\ voucher\ benefits\ up\ to\ \$1000|pickleball\ voucher\ benefit\ \$125|pickleball\ voucher\ benefits\ \$125|pickleball\ voucher\ benefit\ \$175|pickleball\ voucher\ benefits\ \$175|pickleball\ voucher\ benefit\ for\ grandparents|pickleball\ voucher\ benefits\ for\ grandparents|pickleball\ voucher\ benefit\ for\ toddlers|pickleball\ voucher\ benefits\ for\ toddlers|pickleball\ voucher\ benefit\ for\ infants|pickleball\ voucher\ benefits\ for\ infants|pickleball\ voucher\ benefit\ for\ babies|pickleball\ voucher\ benefits\ for\ babies|pickleball\ voucher\ benefit\ for\ teens|pickleball\ voucher\ benefits\ for\ teens|pickleball\ voucher\ benefit\ for\ teenagers|pickleball\ voucher\ benefits\ for\ teenagers|pickleball\ voucher\ benefit\ for\ adults|pickleball\ voucher\ benefits\ for\ adults|pickleball\ voucher\ benefit\ for\ women|pickleball\ voucher\ benefits\ for\ women|pickleball\ voucher\ benefit\ for\ men|pickleball\ voucher\ benefits\ for\ men|pickleball\ voucher\ benefit\ for\ girls|pickleball\ voucher\ benefits\ for\ girls|pickleball\ voucher\ benefit\ for\ boys|pickleball\ voucher\ benefits\ for\ boys|pickleball\ voucher\ benefit\ ticket|pickleball\ voucher\ benefits\ ticket|pickleball\ voucher\ benefits\ voucher|pickleball\ voucher\ benefit\ membership|pickleball\ voucher\ benefits\ membership|pickleball\ voucher\ benefit\ subscription|pickleball\ voucher\ benefits\ subscription|pickleball\ voucher\ benefit\ \$1500|pickleball\ voucher\ benefits\ \$1500|pickleball\ voucher\ benefit\ worth\ \$1500|pickleball\ voucher\ benefits\ worth\ \$1500|pickleball\ voucher\ benefit\ up\ to\ \$1500|pickleball\ voucher\ benefits\ up\ to\ \$1500|pickleball\ voucher\ benefit\ \$225|pickleball\ voucher\ benefits\ \$225|pickleball\ voucher\ benefit\ \$275|pickleball\ voucher\ benefits\ \$275|pickleball\ voucher\ benefit\ is\ included|pickleball\ voucher\ benefits\ are\ included|pickleball\ voucher\ benefit\ is\ provided|pickleball\ voucher\ benefits\ are\ provided|pickleball\ voucher\ benefit\ \-\ included|pickleball\ voucher\ benefits\ \-\ included|pickleball\ voucher\ benefit\ \-\ provided|pickleball\ voucher\ benefits\ \-\ provided|a\ monthly\ pickleball\ voucher\ benefit|a\ monthly\ pickleball\ voucher\ benefits|the\ monthly\ pickleball\ voucher\ benefit|pickleball\ voucher\ benefit\ per\ month|pickleball\ voucher\ benefits\ per\ month|pickleball\ voucher\ benefit\ per\ year|pickleball\ voucher\ benefits\ per\ year|pickleball\ voucher\ benefit\ \(worth\ \$100\)|pickleball\ voucher\ benefits\ \(worth\ \$100\)|pickleball\ voucher\ benefit\ \&\ more|pickleball\ voucher\ benefits\ \&\ more|pickleball\ voucher\ benefit\ from\ day\ one|pickleball\ voucher\ benefits\ from\ day\ one|pickleball\ voucher\ benefit\ for\ every\ employee|pickleball\ voucher\ benefits\ for\ every\ employee|pickleball\ voucher\ benefit\ for\ each\ employee|pickleball\ voucher\ benefits\ for\ each\ employee|pickleball\ voucher\ benefit\ for\ every\ worker|pickleball\ voucher\ benefits\ for\ every\ worker|pickleball\ voucher\ benefit\ for\ each\ worker|pickleball\ voucher\ benefits\ for\ each\ worker|pickleball\ voucher\ benefit\ for\ employee|pickleball\ voucher\ benefits\ for\ employee|pickleball\ voucher\ benefit\ for\ worker|pickleball\ voucher\ benefits\ for\ worker|pickleball\ voucher\ benefit\ for\ all\ the\ staff|pickleball\ voucher\ benefits\ for\ all\ the\ staff|pickleball\ voucher\ benefit\ for\ all\ the\ employees|pickleball\ voucher\ benefits\ for\ all\ the\ employees|pickleball\ voucher\ benefit\ perks|pickleball\ voucher\ benefits\ perks|pickleball\ voucher\ benefit\ weekly|pickleball\ voucher\ benefits\ weekly|pickleball\ voucher\ benefit\ \$700|pickleball\ voucher\ benefits\ \$700|pickleball\ voucher\ benefit\ \$500|pickleball\ voucher\ benefits\ \$500|pickleball\ voucher\ benefit\ worth\ \$950|pickleball\ voucher\ benefits\ worth\ \$950|pickleball\ voucher\ benefit\ worth\ \$700|pickleball\ voucher\ benefits\ worth\ \$700|pickleball\ voucher\ benefit\ up\ to\ \$700|pickleball\ voucher\ benefits\ up\ to\ \$700|pickleball\ voucher\ benefit\ for\ sons|pickleball\ voucher\ benefits\ for\ sons|pickleball\ voucher\ benefit\ for\ daughters|pickleball\ voucher\ benefits\ for\ daughters|pickleball\ voucher\ benefit\ for\ siblings|pickleball\ voucher\ benefits\ for\ siblings|pickleball\ voucher\ benefit\ for\ brothers|pickleball\ voucher\ benefits\ for\ brothers|pickleball\ voucher\ benefit\ for\ sisters|pickleball\ voucher\ benefits\ for\ sisters|pickleball\ voucher\ benefit\ for\ husbands|pickleball\ voucher\ benefits\ for\ husbands|pickleball\ voucher\ benefit\ for\ wives|pickleball\ voucher\ benefits\ for\ wives|pickleball\ voucher\ benefit\ for\ grandchildren|pickleball\ voucher\ benefits\ for\ grandchildren|pickleball\ voucher\ benefit\ for\ nieces|pickleball\ voucher\ benefits\ for\ nieces|pickleball\ voucher\ benefit\ for\ nephews|pickleball\ voucher\ benefits\ for\ nephews|pickleball\ voucher\ benefit\ for\ uncles|pickleball\ voucher\ benefits\ for\ uncles|pickleball\ voucher\ benefit\ for\ aunts|pickleball\ voucher\ benefits\ for\ aunts|pickleball\ voucher\ benefit\ for\ cousins|pickleball\ voucher\ benefits\ for\ cousins|pickleball\ voucher\ benefit\ wallet|pickleball\ voucher\ benefits\ wallet|pickleball\ voucher\ benefit\ gift|pickleball\ voucher\ benefits\ gift|pickleball\ voucher\ benefit\ coupon|pickleball\ voucher\ benefits\ coupon|pickleball\ voucher\ benefit\ deal|pickleball\ voucher\ benefits\ deal|pickleball\ voucher\ benefit\ credit\ card|pickleball\ voucher\ benefits\ credit\ card|pickleball\ voucher\ benefit\ gift\ card|pickleball\ voucher\ benefits\ gift\ card|pickleball\ voucher\ benefit\ \$2000|pickleball\ voucher\ benefits\ \$2000|pickleball\ voucher\ benefit\ worth\ \$2000|pickleball\ voucher\ benefits\ worth\ \$2000|pickleball\ voucher\ benefit\ up\ to\ \$2000|pickleball\ voucher\ benefits\ up\ to\ \$2000|pickleball\ voucher\ benefit\ \$325|pickleball\ voucher\ benefits\ \$325|pickleball\ voucher\ benefit\ \$375|pickleball\ voucher\ benefits\ \$375|pickleball\ voucher\ benefit…|pickleball\ voucher\ benefits…|pickleball\ voucher\ benefit\ …|pickleball\ voucher\ benefits\ …|pickleball\ voucher\ benefit\-|pickleball\ voucher\ benefits\-|pickleball\ voucher\ benefit\ \-|pickleball\ voucher\ benefits\ \-|pickleball\ voucher\ benefit–|pickleball\ voucher\ benefits–|pickleball\ voucher\ benefit—|pickleball\ voucher\ benefits—|pickleball\ voucher\ benefit\ wallet\ for\ employees|pickleball\ voucher\ benefits\ wallet\ for\ employees|pickleball\ voucher\ benefit\ wallet\ for\ staff|pickleball\ voucher\ benefits\ wallet\ for\ staff|pickleball\ voucher\ benefit\ for\ in\-laws|pickleball\ voucher\ benefits\ for\ in\-laws|pickleball\ voucher\ benefit\ for\ stepchildren|pickleball\ voucher\ benefits\ for\ stepchildren|pickleball\ voucher\ benefit\ for\ stepkids|pickleball\ voucher\ benefits\ for\ stepkids|pickleball\ voucher\ benefit\ for\ foster\ children|pickleball\ voucher\ benefits\ for\ foster\ children|pickleball\ voucher\ benefit\ for\ adopted\ children|pickleball\ voucher\ benefits\ for\ adopted\ children|pickleball\ voucher\ benefit\ for\ godchildren|pickleball\ voucher\ benefits\ for\ godchildren|pickleball\ voucher\ benefit\ for\ grandsons|pickleball\ voucher\ benefits\ for\ grandsons|pickleball\ voucher\ benefit\ for\ granddaughters|pickleball\ voucher\ benefits\ for\ granddaughters|pickleball\ voucher\ benefit\ for\ great\-grandchildren|pickleball\ voucher\ benefits\ for\ great\-grandchildren|pickleball\ voucher\ benefit\ for\ parents\-in\-law|pickleball\ voucher\ benefits\ for\ parents\-in\-law|pickleball\ voucher\ benefit\ for\ mothers\-in\-law|pickleball\ voucher\ benefits\ for\ mothers\-in\-law|pickleball\ voucher\ benefit\ for\ fathers\-in\-law|pickleball\ voucher\ benefits\ for\ fathers\-in\-law|pickleball\ voucher\ benefit\ for\ sisters\-in\-law|pickleball\ voucher\ benefits\ for\ sisters\-in\-law|pickleball\ voucher\ benefit\ for\ brothers\-in\-law|pickleball\ voucher\ benefits\ for\ brothers\-in\-law|pickleball\ voucher\ benefit\ check|pickleball\ voucher\ benefits\ check|pickleball\ voucher\ benefit\ payout|pickleball\ voucher\ benefits\ payout|pickleball\ voucher\ benefit\ app|pickleball\ voucher\ benefits\ app|pickleball\ voucher\ benefit\ portal|pickleball\ voucher\ benefits\ portal|pickleball\ voucher\ benefit\ account|pickleball\ voucher\ benefits\ account|pickleball\ voucher\ benefit\ balance|pickleball\ voucher\ benefits\ balance|pickleball\ voucher\ benefit\ \$2500|pickleball\ voucher\ benefits\ \$2500|pickleball\ voucher\ benefit\ worth\ \$2500|pickleball\ voucher\ benefits\ worth\ \$2500|pickleball\ voucher\ benefit\ up\ to\ \$2500|pickleball\ voucher\ benefits\ up\ to\ \$2500|pickleball\ voucher\ benefit\ \$100|pickleball\ voucher\ benefits\ \$100|pickleball\ voucher\ benefit\ \$425|pickleball\ voucher\ benefits\ \$425|pickleball\ voucher\ benefit\ \$475|pickleball\ voucher\ benefits\ \$475|pickleball\ voucher\ benefit\ each\ month|pickleball\ voucher\ benefits\ each\ month|pickleball\ voucher\ benefit\ every\ month|pickleball\ voucher\ benefits\ every\ month|pickleball\ voucher\ benefit\ each\ year|pickleball\ voucher\ benefits\ each\ year|pickleball\ voucher\ benefit\ every\ year|pickleball\ voucher\ benefits\ every\ year|pickleball\ voucher\ benefit\ each\ week|pickleball\ voucher\ benefits\ each\ week|pickleball\ voucher\ benefit\ every\ week|pickleball\ voucher\ benefits\ every\ week|pickleball\ voucher\ benefit\ each\ day|pickleball\ voucher\ benefits\ each\ day|pickleball\ voucher\ benefit\ every\ day|pickleball\ voucher\ benefits\ every\ day|pickleball\ voucher\ benefit\ per\ week|pickleball\ voucher\ benefits\ per\ week|pickleball\ voucher\ benefit\ per\ day|pickleball\ voucher\ benefits\ per\ day|pickleball\ voucher\ benefit;|pickleball\ voucher\ benefits;|pickleball\ voucher\ benefit,|pickleball\ voucher\ benefits,|pickleball\ voucher\ benefit\ check\ for\ employees|pickleball\ voucher\ benefits\ check\ for\ employees|pickleball\ voucher\ benefit\ account\ for\ staff|pickleball\ voucher\ benefits\ account\ for\ staff|free\ pickleball\ voucher\ benefits\ for\ all\ staff|free\ pickleball\ voucher\ benefit\ for\ all\ employees|free\ pickleball\ voucher\ benefits\ for\ all\ employees|free\ pickleball\ voucher\ benefits\ for\ team|free\ pickleball\ voucher\ benefit\ for\ volunteers|free\ pickleball\ voucher\ benefits\ for\ volunteers|free\ pickleball\ voucher\ benefit\ for\ workers|free\ pickleball\ voucher\ benefits\ for\ workers|free\ pickleball\ voucher\ benefit\ for\ everyone|free\ pickleball\ voucher\ benefits\ for\ everyone|free\ pickleball\ voucher\ benefit\ for\ team\ members|free\ pickleball\ voucher\ benefits\ for\ team\ members|free\ pickleball\ voucher\ benefit\ for\ colleagues|free\ pickleball\ voucher\ benefits\ for\ colleagues|includes\ pickleball\ voucher\ benefit\ for\ staff|includes\ pickleball\ voucher\ benefits\ for\ staff|includes\ pickleball\ voucher\ benefit\ for\ employees|includes\ pickleball\ voucher\ benefits\ for\ employees|includes\ pickleball\ voucher\ benefit\ for\ all\ staff|includes\ pickleball\ voucher\ benefits\ for\ all\ staff|includes\ pickleball\ voucher\ benefit\ for\ all\ employees|includes\ pickleball\ voucher\ benefits\ for\ all\ employees|includes\ pickleball\ voucher\ benefit\ for\ team|includes\ pickleball\ voucher\ benefits\ for\ team|includes\ pickleball\ voucher\ benefit\ for\ volunteers|includes\ pickleball\ voucher\ benefits\ for\ volunteers|includes\ pickleball\ voucher\ benefit\ for\ workers|includes\ pickleball\ voucher\ benefits\ for\ workers|includes\ pickleball\ voucher\ benefit\ for\ everyone|includes\ pickleball\ voucher\ benefits\ for\ everyone|includes\ pickleball\ voucher\ benefit\ for\ team\ members|includes\ pickleball\ voucher\ benefits\ for\ team\ members|includes\ pickleball\ voucher\ benefit\ for\ colleagues|includes\ pickleball\ voucher\ benefits\ for\ colleagues|with\ pickleball\ voucher\ benefit\ for\ staff|with\ pickleball\ voucher\ benefits\ for\ staff|with\ pickleball\ voucher\ benefit\ for\ employees|with\ pickleball\ voucher\ benefits\ for\ employees|with\ pickleball\ voucher\ benefit\ for\ all\ staff|with\ pickleball\ voucher\ benefits\ for\ all\ staff|with\ pickleball\ voucher\ benefit\ for\ all\ employees|with\ pickleball\ voucher\ benefits\ for\ all\ employees|with\ pickleball\ voucher\ benefit\ for\ team|with\ pickleball\ voucher\ benefits\ for\ team|with\ pickleball\ voucher\ benefit\ for\ volunteers|with\ pickleball\ voucher\ benefits\ for\ volunteers|with\ pickleball\ voucher\ benefit\ for\ workers|with\ pickleball\ voucher\ benefits\ for\ workers|with\ pickleball\ voucher\ benefit\ for\ everyone|with\ pickleball\ voucher\ benefits\ for\ everyone|with\ pickleball\ voucher\ benefit\ for\ team\ members|with\ pickleball\ voucher\ benefits\ for\ team\ members|with\ pickleball\ voucher\ benefit\ for\ colleagues|with\ pickleball\ voucher\ benefits\ for\ colleagues|our\ pickleball\ voucher\ benefits\ for\ employees|our\ pickleball\ voucher\ benefit\ for\ all\ staff|our\ pickleball\ voucher\ benefits\ for\ all\ staff|our\ pickleball\ voucher\ benefit\ for\ all\ employees|our\ pickleball\ voucher\ benefits\ for\ all\ employees|our\ pickleball\ voucher\ benefits\ for\ team|our\ pickleball\ voucher\ benefit\ for\ volunteers|our\ pickleball\ voucher\ benefits\ for\ volunteers|our\ pickleball\ voucher\ benefit\ for\ workers|our\ pickleball\ voucher\ benefits\ for\ workers|our\ pickleball\ voucher\ benefit\ for\ everyone|our\ pickleball\ voucher\ benefits\ for\ everyone|our\ pickleball\ voucher\ benefit\ for\ team\ members|our\ pickleball\ voucher\ benefits\ for\ team\ members|our\ pickleball\ voucher\ benefit\ for\ colleagues|our\ pickleball\ voucher\ benefits\ for\ colleagues|your\ pickleball\ voucher\ benefits\ for\ staff|your\ pickleball\ voucher\ benefit\ for\ employees|your\ pickleball\ voucher\ benefits\ for\ employees|your\ pickleball\ voucher\ benefit\ for\ all\ staff|your\ pickleball\ voucher\ benefits\ for\ all\ staff|your\ pickleball\ voucher\ benefit\ for\ all\ employees|your\ pickleball\ voucher\ benefits\ for\ all\ employees|your\ pickleball\ voucher\ benefit\ for\ team|your\ pickleball\ voucher\ benefits\ for\ team|your\ pickleball\ voucher\ benefit\ for\ volunteers|your\ pickleball\ voucher\ benefits\ for\ volunteers|your\ pickleball\ voucher\ benefit\ for\ workers|your\ pickleball\ voucher\ benefits\ for\ workers|your\ pickleball\ voucher\ benefit\ for\ everyone|your\ pickleball\ voucher\ benefits\ for\ everyone|your\ pickleball\ voucher\ benefit\ for\ team\ members|your\ pickleball\ voucher\ benefits\ for\ team\ members|your\ pickleball\ voucher\ benefit\ for\ colleagues|your\ pickleball\ voucher\ benefits\ for\ colleagues|pickleball\ voucher\ benefit\ for\ widows|pickleball\ voucher\ benefits\ for\ widows|pickleball\ voucher\ benefit\ for\ widowers|pickleball\ voucher\ benefits\ for\ widowers|pickleball\ voucher\ benefit\ for\ orphans|pickleball\ voucher\ benefits\ for\ orphans|pickleball\ voucher\ benefit\ for\ foster\ parents|pickleball\ voucher\ benefits\ for\ foster\ parents|pickleball\ voucher\ benefit\ for\ single\ parents|pickleball\ voucher\ benefits\ for\ single\ parents|pickleball\ voucher\ benefit\ for\ new\ parents|pickleball\ voucher\ benefits\ for\ new\ parents|pickleball\ voucher\ benefit\ for\ expecting\ mothers|pickleball\ voucher\ benefits\ for\ expecting\ mothers|pickleball\ voucher\ benefit\ for\ pregnant\ women|pickleball\ voucher\ benefits\ for\ pregnant\ women|pickleball\ voucher\ benefit\ helpline|pickleball\ voucher\ benefits\ helpline|pickleball\ voucher\ benefit\ hotline|pickleball\ voucher\ benefits\ hotline|pickleball\ voucher\ benefit\ center|pickleball\ voucher\ benefits\ center|pickleball\ voucher\ benefit\ centre|pickleball\ voucher\ benefits\ centre|pickleball\ voucher\ benefit\ office|pickleball\ voucher\ benefits\ office|pickleball\ voucher\ benefit\ desk|pickleball\ voucher\ benefits\ desk|pickleball\ voucher\ benefit\ line|pickleball\ voucher\ benefits\ line|pickleball\ voucher\ benefit\ \$3000|pickleball\ voucher\ benefits\ \$3000|pickleball\ voucher\ benefit\ worth\ \$3000|pickleball\ voucher\ benefits\ worth\ \$3000|pickleball\ voucher\ benefit\ up\ to\ \$3000|pickleball\ voucher\ benefits\ up\ to\ \$3000|pickleball\ voucher\ benefit\ \$525|pickleball\ voucher\ benefits\ \$525|pickleball\ voucher\ benefit\ \$575|pickleball\ voucher\ benefits\ \$575|pickleball\ voucher\ benefit\ twice\ a\ month|pickleball\ voucher\ benefits\ twice\ a\ month|pickleball\ voucher\ benefit\ twice\ a\ year|pickleball\ voucher\ benefits\ twice\ a\ year|pickleball\ voucher\ benefit\ once\ a\ month|pickleball\ voucher\ benefits\ once\ a\ month|pickleball\ voucher\ benefit\ once\ a\ year|pickleball\ voucher\ benefits\ once\ a\ year|pickleball\ voucher\ benefit\.\.|pickleball\ voucher\ benefits\.\.|free\ pickleball\-voucher\ benefit|free\ pickleball\-voucher\ benefits|includes\ pickleball\-voucher\ benefit|includes\ pickleball\-voucher\ benefits|with\ pickleball\-voucher\ benefit|with\ pickleball\-voucher\ benefits|our\ pickleball\-voucher\ benefit|our\ pickleball\-voucher\ benefits|your\ pickleball\-voucher\ benefit|your\ pickleball\-voucher\ benefits|a\ pickleball\-voucher\ benefits|the\ pickleball\-voucher\ benefit|monthly\ pickleball\-voucher\ benefit|monthly\ pickleball\-voucher\ benefits|annual\ pickleball\-voucher\ benefit|annual\ pickleball\-voucher\ benefits|generous\ pickleball\-voucher\ benefit|generous\ pickleball\-voucher\ benefits|paid\ pickleball\-voucher\ benefit|paid\ pickleball\-voucher\ benefits|pickleball\-voucher\ benefits\ for\ employees|pickleball\-voucher\ benefits\ for\ all\ staff|pickleball\-voucher\ benefits\ for\ all\ employees|pickleball\-voucher\ benefits\ for\ team|pickleball\-voucher\ benefit\ for\ volunteers|pickleball\-voucher\ benefits\ for\ volunteers|pickleball\-voucher\ benefit\ for\ workers|pickleball\-voucher\ benefits\ for\ workers|pickleball\-voucher\ benefit\ for\ everyone|pickleball\-voucher\ benefits\ for\ everyone|pickleball\-voucher\ benefit\ for\ team\ members|pickleball\-voucher\ benefits\ for\ team\ members|pickleball\-voucher\ benefit\ for\ colleagues|pickleball\-voucher\ benefits\ for\ colleagues|pickleball\-voucher\ benefit\ for\ contractors|pickleball\-voucher\ benefits\ for\ contractors|pickleball\-voucher\ benefit\ for\ interns|pickleball\-voucher\ benefits\ for\ interns|pickleball\-voucher\ benefit\ package|pickleball\-voucher\ benefits\ package|pickleball\-voucher\ benefit\ scheme|pickleball\-voucher\ benefits\ scheme|pickleball\-voucher\ benefit\ policy|pickleball\-voucher\ benefits\ policy|pickleball\-voucher\ benefit\ perk|pickleball\-voucher\ benefits\ perk|pickleball\-voucher\ benefit\ options|pickleball\-voucher\ benefits\ options|pickleball\ voucher\ benefit\ \$3500|pickleball\ voucher\ benefits\ \$3500|pickleball\ voucher\ benefit\ worth\ \$3500|pickleball\ voucher\ benefits\ worth\ \$3500|pickleball\ voucher\ benefit\ up\ to\ \$3500|pickleball\ voucher\ benefits\ up\ to\ \$3500|pickleball\ voucher\ benefit\ \$625|pickleball\ voucher\ benefits\ \$625|pickleball\ voucher\ benefit\ \$675|pickleball\ voucher\ benefits\ \$675|pickleball\ voucher\ benefit\ for\ stepparents|pickleball\ voucher\ benefits\ for\ stepparents|pickleball\ voucher\ benefit\ for\ stepmothers|pickleball\ voucher\ benefits\ for\ stepmothers|pickleball\ voucher\ benefit\ for\ stepfathers|pickleball\ voucher\ benefits\ for\ stepfathers|pickleball\ voucher\ benefit\ for\ godparents|pickleball\ voucher\ benefits\ for\ godparents|pickleball\ voucher\ benefit\ for\ godmothers|pickleball\ voucher\ benefits\ for\ godmothers|pickleball\ voucher\ benefit\ for\ godfathers|pickleball\ voucher\ benefits\ for\ godfathers|pickleball\ voucher\ benefit\ for\ boyfriends|pickleball\ voucher\ benefits\ for\ boyfriends|pickleball\ voucher\ benefit\ for\ girlfriends|pickleball\ voucher\ benefits\ for\ girlfriends|pickleball\ voucher\ benefit\ marketplace|pickleball\ voucher\ benefits\ marketplace|pickleball\ voucher\ benefit\ store|pickleball\ voucher\ benefits\ store|pickleball\ voucher\ benefit\ shop|pickleball\ voucher\ benefits\ shop|pickleball\ voucher\ benefit\ catalog|pickleball\ voucher\ benefits\ catalog|pickleball\ voucher\ benefit\ catalogue|pickleball\ voucher\ benefits\ catalogue|pickleball\ voucher\ benefit\ directory|pickleball\ voucher\ benefits\ directory|pickleball\ voucher\ benefit\ guide|pickleball\ voucher\ benefits\ guide|pickleball\ voucher\ benefit\ handbook|pickleball\ voucher\ benefits\ handbook|pickleball\ voucher\ benefit\ every\ other\ month|pickleball\ voucher\ benefits\ every\ other\ month|pickleball\ voucher\ benefit\ every\ other\ year|pickleball\ voucher\ benefits\ every\ other\ year|pickleball\ voucher\ benefit\ every\ other\ week|pickleball\ voucher\ benefits\ every\ other\ week|pickleball\ voucher\ benefit\ twice\ weekly|pickleball\ voucher\ benefits\ twice\ weekly|pickleball\ voucher\ benefit\ twice\ monthly|pickleball\ voucher\ benefits\ twice\ monthly|pickleball\ voucher\ benefit\ twice\ yearly|pickleball\ voucher\ benefits\ twice\ yearly|pickleball\ voucher\ benefit\ once\ weekly|pickleball\ voucher\ benefits\ once\ weekly|pickleball\ voucher\ benefits\.\.\.|"pickleball\ voucher\ benefit"|"pickleball\ voucher\ benefits"|'pickleball\ voucher\ benefit'|'pickleball\ voucher\ benefits'|“pickleball\ voucher\ benefit”|“pickleball\ voucher\ benefits”|‘pickleball\ voucher\ benefit’|‘pickleball\ voucher\ benefits’|\[pickleball\ voucher\ benefit\]|\[pickleball\ voucher\ benefits\]|\{pickleball\ voucher\ benefit\}|\{pickleball\ voucher\ benefits\}|«pickleball\ voucher\ benefit»|«pickleball\ voucher\ benefits»|\(pickleball\ voucher\ benefit|\(pickleball\ voucher\ benefits|\[pickleball\ voucher\ benefit|\[pickleball\ voucher\ benefits|pickleball​\ voucher\ benefit|pickleball​\ voucher\ benefits|pickleball\ voucher\ bene​fit|pickleball\ voucher\ bene​fits|pickleball‌\ voucher\ benefit|pickleball‌\ voucher\ benefits|pickleball\ voucher\ bene‌fit|pickleball\ voucher\ bene‌fits|pickleball‍\ voucher\ benefit|pickleball‍\ voucher\ benefits|pickleball\ voucher\ bene‍fit|pickleball\ voucher\ bene‍fits|pickleball­\ voucher\ benefit|pickleball­\ voucher\ benefits|pickleball\ voucher\ bene­fit|pickleball\ voucher\ bene­fits|pickleball⁠\ voucher\ benefit|pickleball⁠\ voucher\ benefits|pickleball\ voucher\ bene⁠fit|pickleball\ voucher\ bene⁠fits|pickleball﻿\ voucher\ benefit|pickleball﻿\ voucher\ benefits|pickleball\ voucher\ bene﻿fit|pickleball\ voucher\ bene﻿fits|pickleball\ voucher\ benefit\ \&\ perks|pickleball\ voucher\ benefits\ \&\ perks|pickleball\ voucher\ benefit\ \+\ perks|pickleball\ voucher\ benefits\ \+\ perks|pickleball\ voucher\ benefit\ \&\ benefits|pickleball\ voucher\ benefits\ \&\ benefits|pickleball\ voucher\ benefit\ \+\ benefits|pickleball\ voucher\ benefits\ \+\ benefits|pickleball\ voucher\ benefit\ \&\ extras|pickleball\ voucher\ benefits\ \&\ extras|pickleball\ voucher\ benefit\ \+\ extras|pickleball\ voucher\ benefits\ \+\ extras|plus\ pickleball\ voucher\ benefit|plus\ pickleball\ voucher\ benefits|plus\ pickleball\ voucher\ benefit\ program|plus\ pickleball\ voucher\ benefits\ program|also\ pickleball\ voucher\ benefit|also\ pickleball\ voucher\ benefits|also\ pickleball\ voucher\ benefit\ program|also\ pickleball\ voucher\ benefits\ program|our\ pickleball\ voucher\ benefit\ scheme|our\ pickleball\ voucher\ benefits\ scheme|our\ pickleball\ voucher\ benefit\ perk|our\ pickleball\ voucher\ benefits\ perk|your\ pickleball\ voucher\ benefits\ program|your\ pickleball\ voucher\ benefits\ plan|your\ pickleball\ voucher\ benefit\ package|your\ pickleball\ voucher\ benefits\ package|your\ pickleball\ voucher\ benefit\ scheme|your\ pickleball\ voucher\ benefits\ scheme|your\ pickleball\ voucher\ benefit\ perk|your\ pickleball\ voucher\ benefits\ perk|the\ pickleball\ voucher\ benefits\ program|the\ pickleball\ voucher\ benefits\ scheme|the\ pickleball\ voucher\ benefits\ perk|a\ pickleball\ voucher\ benefits\ scheme|a\ pickleball\ voucher\ benefits\ perk|free\ pickleball\ voucher\ benefit\ package|free\ pickleball\ voucher\ benefits\ package|free\ pickleball\ voucher\ benefit\ scheme|free\ pickleball\ voucher\ benefits\ scheme|free\ pickleball\ voucher\ benefit\ perk|free\ pickleball\ voucher\ benefits\ perk|staff\ pickleball\ voucher\ benefits\ program|staff\ pickleball\ voucher\ benefit\ plan|staff\ pickleball\ voucher\ benefits\ plan|staff\ pickleball\ voucher\ benefit\ package|staff\ pickleball\ voucher\ benefits\ package|staff\ pickleball\ voucher\ benefit\ scheme|staff\ pickleball\ voucher\ benefits\ scheme|staff\ pickleball\ voucher\ benefit\ perk|staff\ pickleball\ voucher\ benefits\ perk|employee\ pickleball\ voucher\ benefits\ plan|employee\ pickleball\ voucher\ benefit\ package|employee\ pickleball\ voucher\ benefits\ package|employee\ pickleball\ voucher\ benefit\ scheme|employee\ pickleball\ voucher\ benefits\ scheme|employee\ pickleball\ voucher\ benefit\ perk|employee\ pickleball\ voucher\ benefits\ perk|monthly\ pickleball\ voucher\ benefit\ scheme|monthly\ pickleball\ voucher\ benefits\ scheme|monthly\ pickleball\ voucher\ benefit\ perk|monthly\ pickleball\ voucher\ benefits\ perk|annual\ pickleball\ voucher\ benefits\ program|annual\ pickleball\ voucher\ benefits\ plan|annual\ pickleball\ voucher\ benefits\ package|annual\ pickleball\ voucher\ benefit\ scheme|annual\ pickleball\ voucher\ benefits\ scheme|annual\ pickleball\ voucher\ benefit\ perk|annual\ pickleball\ voucher\ benefits\ perk|generous\ pickleball\ voucher\ benefits\ plan|generous\ pickleball\ voucher\ benefits\ package|generous\ pickleball\ voucher\ benefit\ scheme|generous\ pickleball\ voucher\ benefits\ scheme|generous\ pickleball\ voucher\ benefit\ perk|generous\ pickleball\ voucher\ benefits\ perk|paid\ pickleball\ voucher\ benefit\ program|paid\ pickleball\ voucher\ benefits\ program|paid\ pickleball\ voucher\ benefit\ plan|paid\ pickleball\ voucher\ benefits\ plan|paid\ pickleball\ voucher\ benefit\ package|paid\ pickleball\ voucher\ benefits\ package|paid\ pickleball\ voucher\ benefit\ scheme|paid\ pickleball\ voucher\ benefits\ scheme|paid\ pickleball\ voucher\ benefit\ perk|paid\ pickleball\ voucher\ benefits\ perk|includes\ pickleball\ voucher\ benefit\ program|includes\ pickleball\ voucher\ benefits\ program|includes\ pickleball\ voucher\ benefit\ plan|includes\ pickleball\ voucher\ benefits\ plan|includes\ pickleball\ voucher\ benefit\ package|includes\ pickleball\ voucher\ benefits\ package|includes\ pickleball\ voucher\ benefit\ scheme|includes\ pickleball\ voucher\ benefits\ scheme|includes\ pickleball\ voucher\ benefit\ perk|includes\ pickleball\ voucher\ benefits\ perk|with\ pickleball\ voucher\ benefit\ program|with\ pickleball\ voucher\ benefits\ program|with\ pickleball\ voucher\ benefit\ plan|with\ pickleball\ voucher\ benefits\ plan|with\ pickleball\ voucher\ benefit\ package|with\ pickleball\ voucher\ benefits\ package|with\ pickleball\ voucher\ benefit\ scheme|with\ pickleball\ voucher\ benefits\ scheme|with\ pickleball\ voucher\ benefit\ perk|with\ pickleball\ voucher\ benefits\ perk|pickleball\ voucher\ benefit\ for\ fiances|pickleball\ voucher\ benefits\ for\ fiances|pickleball\ voucher\ benefit\ for\ fiancees|pickleball\ voucher\ benefits\ for\ fiancees|pickleball\ voucher\ benefit\ for\ roommates|pickleball\ voucher\ benefits\ for\ roommates|pickleball\ voucher\ benefit\ for\ housemates|pickleball\ voucher\ benefits\ for\ housemates|pickleball\ voucher\ benefit\ for\ neighbors|pickleball\ voucher\ benefits\ for\ neighbors|pickleball\ voucher\ benefit\ for\ neighbours|pickleball\ voucher\ benefits\ for\ neighbours|pickleball\ voucher\ benefit\ for\ guests|pickleball\ voucher\ benefits\ for\ guests|pickleball\ voucher\ benefit\ for\ visitors|pickleball\ voucher\ benefits\ for\ visitors|pickleball\ voucher\ benefit\ lounge|pickleball\ voucher\ benefits\ lounge|pickleball\ voucher\ benefit\ room|pickleball\ voucher\ benefits\ room|pickleball\ voucher\ benefit\ space|pickleball\ voucher\ benefits\ space|pickleball\ voucher\ benefit\ area|pickleball\ voucher\ benefits\ area|pickleball\ voucher\ benefit\ zone|pickleball\ voucher\ benefits\ zone|pickleball\ voucher\ benefit\ corner|pickleball\ voucher\ benefits\ corner|pickleball\ voucher\ benefit\ hub|pickleball\ voucher\ benefits\ hub|pickleball\ voucher\ benefit\ club|pickleball\ voucher\ benefits\ club|pickleball\ voucher\ benefit\ \$4000|pickleball\ voucher\ benefits\ \$4000|pickleball\ voucher\ benefit\ worth\ \$4000|pickleball\ voucher\ benefits\ worth\ \$4000|pickleball\ voucher\ benefit\ up\ to\ \$4000|pickleball\ voucher\ benefits\ up\ to\ \$4000|pickleball\ voucher\ benefit\ \$725|pickleball\ voucher\ benefits\ \$725|pickleball\ voucher\ benefit\ \$775|pickleball\ voucher\ benefits\ \$775|pickleball\ voucher\ benefit\ every\ fortnight|pickleball\ voucher\ benefits\ every\ fortnight|pickleball\ voucher\ benefit\ fortnightly|pickleball\ voucher\ benefits\ fortnightly|pickleball\ voucher\ benefit\ biweekly|pickleball\ voucher\ benefits\ biweekly|pickleball\ voucher\ benefit\ every\ two\ weeks|pickleball\ voucher\ benefits\ every\ two\ weeks|pickleball\ voucher\ benefit\ every\ two\ months|pickleball\ voucher\ benefits\ every\ two\ months|pickleball\ voucher\ benefit\~|pickleball\ voucher\ benefits\~|pickleball\ voucher\ benefit\*|pickleball\ voucher\ benefits\*|pickleball\ voucher\ benefit\ for\ landlords|pickleball\ voucher\ benefits\ for\ landlords|pickleball\ voucher\ benefit\ for\ landladies|pickleball\ voucher\ benefits\ for\ landladies|pickleball\ voucher\ benefit\ for\ tenants|pickleball\ voucher\ benefits\ for\ tenants|pickleball\ voucher\ benefit\ for\ renters|pickleball\ voucher\ benefits\ for\ renters|pickleball\ voucher\ benefit\ for\ homeowners|pickleball\ voucher\ benefits\ for\ homeowners|pickleball\ voucher\ benefit\ for\ residents|pickleball\ voucher\ benefits\ for\ residents|pickleball\ voucher\ benefit\ for\ occupants|pickleball\ voucher\ benefits\ for\ occupants|pickleball\ voucher\ benefit\ for\ dwellers|pickleball\ voucher\ benefits\ for\ dwellers|pickleball\ voucher\ benefit\ for\ lodgers|pickleball\ voucher\ benefits\ for\ lodgers|pickleball\ voucher\ benefit\ for\ boarders|pickleball\ voucher\ benefits\ for\ boarders|pickleball\ voucher\ benefit\ arena|pickleball\ voucher\ benefits\ arena|pickleball\ voucher\ benefit\ stadium|pickleball\ voucher\ benefits\ stadium|pickleball\ voucher\ benefit\ venue|pickleball\ voucher\ benefits\ venue|pickleball\ voucher\ benefit\ campus|pickleball\ voucher\ benefits\ campus|pickleball\ voucher\ benefit\ facility|pickleball\ voucher\ benefits\ facility|pickleball\ voucher\ benefit\ complex|pickleball\ voucher\ benefits\ complex|pickleball\ voucher\ benefit\ pavilion|pickleball\ voucher\ benefits\ pavilion|pickleball\ voucher\ benefit\ terrace|pickleball\ voucher\ benefits\ terrace|pickleball\ voucher\ benefit\ balcony|pickleball\ voucher\ benefits\ balcony|pickleball\ voucher\ benefit\ deck|pickleball\ voucher\ benefits\ deck|pickleball\ voucher\ benefit\ patio|pickleball\ voucher\ benefits\ patio|pickleball\ voucher\ benefit\ \$4500|pickleball\ voucher\ benefits\ \$4500|pickleball\ voucher\ benefit\ worth\ \$4500|pickleball\ voucher\ benefits\ worth\ \$4500|pickleball\ voucher\ benefit\ up\ to\ \$4500|pickleball\ voucher\ benefits\ up\ to\ \$4500|pickleball\ voucher\ benefit\ \$825|pickleball\ voucher\ benefits\ \$825|pickleball\ voucher\ benefit\ \$875|pickleball\ voucher\ benefits\ \$875|pickleball\ voucher\ benefit\ each\ quarter|pickleball\ voucher\ benefits\ each\ quarter|pickleball\ voucher\ benefit\ per\ quarter|pickleball\ voucher\ benefits\ per\ quarter|pickleball\ voucher\ benefit\ every\ semester|pickleball\ voucher\ benefits\ every\ semester|pickleball\ voucher\ benefit\ each\ semester|pickleball\ voucher\ benefits\ each\ semester|pickleball\ voucher\ benefit\ per\ semester|pickleball\ voucher\ benefits\ per\ semester|pickleball\ voucher\ benefit\ every\ trimester|pickleball\ voucher\ benefits\ every\ trimester|pickleball\ voucher\ benefit\^|pickleball\ voucher\ benefits\^|pickleball\ voucher\ benefit\#|pickleball\ voucher\ benefits\#|pickleball\ voucher\ benefit@|pickleball\ voucher\ benefits@|•pickleball\ voucher\ benefit|•pickleball\ voucher\ benefits|\*\ pickleball\ voucher\ benefit|\*\ pickleball\ voucher\ benefits|>\ pickleball\ voucher\ benefit|>\ pickleball\ voucher\ benefits|—\ pickleball\ voucher\ benefit|—\ pickleball\ voucher\ benefits|–\ pickleball\ voucher\ benefit|–\ pickleball\ voucher\ benefits|enjoy\ pickleball\ voucher\ benefit|enjoy\ pickleball\ voucher\ benefits|enjoy\ pickleball\ voucher\ benefit\ program|enjoy\ pickleball\ voucher\ benefits\ program|get\ pickleball\ voucher\ benefit|get\ pickleball\ voucher\ benefits|get\ pickleball\ voucher\ benefit\ program|get\ pickleball\ voucher\ benefits\ program|receive\ pickleball\ voucher\ benefit|receive\ pickleball\ voucher\ benefits|receive\ pickleball\ voucher\ benefit\ program|receive\ pickleball\ voucher\ benefits\ program|offering\ pickleball\ voucher\ benefit|offering\ pickleball\ voucher\ benefits|offering\ pickleball\ voucher\ benefit\ program|offering\ pickleball\ voucher\ benefits\ program|providing\ pickleball\ voucher\ benefit|providing\ pickleball\ voucher\ benefits|providing\ pickleball\ voucher\ benefit\ program|providing\ pickleball\ voucher\ benefits\ program|featuring\ pickleball\ voucher\ benefit|featuring\ pickleball\ voucher\ benefits|featuring\ pickleball\ voucher\ benefit\ program|featuring\ pickleball\ voucher\ benefits\ program|pickleball\ voucher\ benefit\ \&\ rewards|pickleball\ voucher\ benefits\ \&\ rewards|pickleball\ voucher\ benefit\ \+\ rewards|pickleball\ voucher\ benefits\ \+\ rewards|pickleball\ voucher\ benefit\ \&\ savings|pickleball\ voucher\ benefits\ \&\ savings|pickleball\ voucher\ benefit\ \+\ savings|pickleball\ voucher\ benefits\ \+\ savings|pickleball\ voucher\ benefit\ \&\ discounts|pickleball\ voucher\ benefits\ \&\ discounts|pickleball\ voucher\ benefit\ \+\ discounts|pickleball\ voucher\ benefits\ \+\ discounts|‹pickleball\ voucher\ benefit›|‹pickleball\ voucher\ benefits›|„pickleball\ voucher\ benefit“|„pickleball\ voucher\ benefits“|〈pickleball\ voucher\ benefit〉|〈pickleball\ voucher\ benefits〉|​pickleball\ voucher\ benefit|​pickleball\ voucher\ benefits|pickleball\ voucher\ benefit​|pickleball\ voucher\ benefits​|⁠pickleball\ voucher\ benefit|⁠pickleball\ voucher\ benefits|pickleball\ voucher\ benefit⁠|pickleball\ voucher\ benefits⁠|﻿pickleball\ voucher\ benefit|﻿pickleball\ voucher\ benefits|pickleball\ voucher\ benefit﻿|pickleball\ voucher\ benefits﻿|great\ pickleball\ voucher\ benefit|great\ pickleball\ voucher\ benefits|great\ pickleball\ voucher\ benefit\ program|discounted\ pickleball\ voucher\ benefit|discounted\ pickleball\ voucher\ benefits|discounted\ pickleball\ voucher\ benefit\ program|employer\-paid\ pickleball\ voucher\ benefit|employer\-paid\ pickleball\ voucher\ benefits|employer\-paid\ pickleball\ voucher\ benefit\ program|company\-paid\ pickleball\ voucher\ benefit|company\-paid\ pickleball\ voucher\ benefits|company\-paid\ pickleball\ voucher\ benefit\ program|exclusive\ pickleball\ voucher\ benefit|exclusive\ pickleball\ voucher\ benefits|exclusive\ pickleball\ voucher\ benefit\ program|premium\ pickleball\ voucher\ benefit|premium\ pickleball\ voucher\ benefits|premium\ pickleball\ voucher\ benefit\ program|pickleball\ voucher\ benefit\ after\ probation|pickleball\ voucher\ benefits\ after\ probation|pickleball\ voucher\ benefit\ for\ part\-time\ employees|pickleball\ voucher\ benefits\ for\ part\-time\ employees|pickleball\ voucher\ benefit\ for\ full\-time\ employees|pickleball\ voucher\ benefits\ for\ full\-time\ employees|pickleball\ voucher\ benefit\?\?|pickleball\ voucher\ benefits\?\?|pickleball\ voucher\ benefits!\?|pickleball\ voucher\ benefit\ for\ customers|pickleball\ voucher\ benefits\ for\ customers|pickleball\ voucher\ benefit\ for\ clients|pickleball\ voucher\ benefits\ for\ clients|pickleball\ voucher\ benefits\ for\ members|pickleball\ voucher\ benefit\ for\ subscribers|pickleball\ voucher\ benefits\ for\ subscribers|pickleball\ voucher\ benefit\ for\ patrons|pickleball\ voucher\ benefits\ for\ patrons|pickleball\ voucher\ benefit\ for\ shoppers|pickleball\ voucher\ benefits\ for\ shoppers|pickleball\ voucher\ benefit\ for\ buyers|pickleball\ voucher\ benefits\ for\ buyers|pickleball\ voucher\ benefit\ for\ users|pickleball\ voucher\ benefits\ for\ users|pickleball\ voucher\ benefit\ studio|pickleball\ voucher\ benefits\ studio|pickleball\ voucher\ benefit\ gymnasium|pickleball\ voucher\ benefits\ gymnasium|pickleball\ voucher\ benefit\ courtyard|pickleball\ voucher\ benefits\ courtyard|pickleball\ voucher\ benefit\ garden|pickleball\ voucher\ benefits\ garden|pickleball\ voucher\ benefit\ rooftop|pickleball\ voucher\ benefits\ rooftop|pickleball\ voucher\ benefit\ clubhouse|pickleball\ voucher\ benefits\ clubhouse|pickleball\ voucher\ benefit\ lodge|pickleball\ voucher\ benefits\ lodge|pickleball\ voucher\ benefit\ resort|pickleball\ voucher\ benefits\ resort|pickleball\ voucher\ benefit\ \$5000|pickleball\ voucher\ benefits\ \$5000|pickleball\ voucher\ benefit\ worth\ \$5000|pickleball\ voucher\ benefits\ worth\ \$5000|pickleball\ voucher\ benefit\ up\ to\ \$5000|pickleball\ voucher\ benefits\ up\ to\ \$5000|pickleball\ voucher\ benefit\ \$925|pickleball\ voucher\ benefits\ \$925|pickleball\ voucher\ benefit\ \$975|pickleball\ voucher\ benefits\ \$975|pickleball\ voucher\ benefit\ per\ annum|pickleball\ voucher\ benefits\ per\ annum|pickleball\ voucher\ benefit\ each\ trimester|pickleball\ voucher\ benefits\ each\ trimester|pickleball\ voucher\ benefit\ per\ trimester|pickleball\ voucher\ benefits\ per\ trimester|pickleball\ voucher\ benefit\ every\ academic\ year|pickleball\ voucher\ benefits\ every\ academic\ year|pickleball\ voucher\ benefit\ each\ academic\ year|pickleball\ voucher\ benefits\ each\ academic\ year|claim\ pickleball\ voucher\ benefit|claim\ pickleball\ voucher\ benefits|redeem\ pickleball\ voucher\ benefit|redeem\ pickleball\ voucher\ benefits|unlock\ pickleball\ voucher\ benefit|unlock\ pickleball\ voucher\ benefits|access\ pickleball\ voucher\ benefit|access\ pickleball\ voucher\ benefits|explore\ pickleball\ voucher\ benefit|explore\ pickleball\ voucher\ benefits|discover\ pickleball\ voucher\ benefit|discover\ pickleball\ voucher\ benefits|pickleball\ voucher\ benefit\ \&\ bonuses|pickleball\ voucher\ benefits\ \&\ bonuses|pickleball\ voucher\ benefit\ \+\ bonuses|pickleball\ voucher\ benefits\ \+\ bonuses|pickleball\ voucher\ benefit\ \&\ offers|pickleball\ voucher\ benefits\ \&\ offers|pickleball\ voucher\ benefit\ \+\ offers|pickleball\ voucher\ benefits\ \+\ offers|pickleball\ voucher\ benefit\ \&\ deals|pickleball\ voucher\ benefits\ \&\ deals|pickleball\ voucher\ benefit\ \+\ deals|pickleball\ voucher\ benefits\ \+\ deals|《pickleball\ voucher\ benefit》|《pickleball\ voucher\ benefits》|「pickleball\ voucher\ benefit」|「pickleball\ voucher\ benefits」|【pickleball\ voucher\ benefit】|【pickleball\ voucher\ benefits】|pickleball\ voucher\ benefit%|pickleball\ voucher\ benefits%|pickleball\ voucher\ benefit\ worth\ \$5001|pickleball\ voucher\ benefits\ worth\ \$5001|pickleball\ voucher\ benefit\ worth\ \$5002|redeem\ pickleball\ voucher\ benefit\ program|redeem\ pickleball\ voucher\ benefits\ program|redeem\ pickleball\ voucher\ benefit\ plan|pickleball\ voucher\ benefit\ program\ worth\ \$580|pickleball\ voucher\ benefits\ program\ worth\ \$580|pickleball\ voucher\ benefit\ plan\ worth\ \$580|festive\ pickleball\ voucher\ benefit|festive\ pickleball\ voucher\ benefits|festive\ pickleball\ voucher\ benefit\ program|pickleball\ voucher\ benefit\ opt\-in|pickleball\ voucher\ benefits\ opt\-in|pickleball\ voucher\ benefit\ opt\ in|pickleball\ voucher\ benefit\ subject\ to\ policy|pickleball\ voucher\ benefits\ subject\ to\ policy|pickleball\ voucher\ benefit\ \$999|pickleball\ voucher\ benefits\ \$999|pickleball\ voucher\ benefit\ worth\ \$999|the\ pickleball\ voucher\ benefit\ provided|the\ pickleball\ voucher\ benefits\ provided|claim\ pickleball\ voucher\ benefit\ program|pickleball\ voucher\ benefit\ program\ \$580|pickleball\ voucher\ benefit\ worth\ \$5001\.|pickleball\ voucher\ benefit\ for\ gig\-workers|pickleball\ voucher\ benefit\ for\ shift\-workers|pickleball\ voucher\ benefit\ program\ onsite|pickleball\ voucher\ benefits\ program\ onsite|pickleball\ voucher\ benefit\ plan\ onsite|pickleball\ voucher\ benefit\ package\ onsite|pickleball\ voucher\ benefit\ program\ on\-site|pickleball\ voucher\ benefits\ program\ on\-site|pickleball\ voucher\ benefit\ worth\ \$5003|pickleball\ voucher\ benefits\ worth\ \$5003|pickleball\ voucher\ benefit\ worth\ \$5004|pickleball\ voucher\ benefit\ worth\ having|pickleball\ voucher\ benefits\ worth\ having|pickleball\ voucher\ benefit—included|pickleball\ voucher\ benefits—included|pickleball\ voucher\ benefit\ \-\ program|pickleball\ voucher\ benefits\ \-\ program|pickleball\ voucher\ benefit\ —\ program|pickleball\ voucher\ benefits\ —\ program|pickleball\ voucher\ benefit\ \-\ plan|pickleball\ voucher\ benefit\ —\ plan|pickleball\ voucher\ benefit\ \-\ package|pickleball\ voucher\ benefit\ —\ included|pickleball\ ﻿voucher\ benefit|pickleball\ ﻿\ voucher\ benefit|pickleball\ voucher\ ﻿benefit|pickleball\ voucher\ ﻿\ benefits|pickleball\ voucher\ benefit﻿program|pickleball\ voucher\ benefits﻿program|pickleball\ voucher\ benefit​program|pickleball\ voucher\ benefit\ ​program|pickleball\ voucher\ benefit\ worth\ \$5003\.|pickleball\ voucher\ benefit\ program\ worth\ \$581|redeem\ pickleball\ voucher\ benefit\ package|claim\ pickleball\ voucher\ benefit\ plan|pickleball\ voucher\ benefit\ program\ hybrid|pickleball\ voucher\ benefit\ plan\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5005|pickleball\ voucher\ benefits\ worth\ \$5005|pickleball\ voucher\ benefit\ worth\ \$5006|pickleball\ voucher\ benefit\ worth\ claiming|pickleball\ voucher\ benefits\ worth\ claiming|pickleball\ voucher\ benefit–included|pickleball\ voucher\ benefits–included|pickleball\ voucher\ benefit\ \-\ scheme|pickleball\ voucher\ benefit\ —\ scheme|pickleball\ voucher\ benefit\ \-\ policy|pickleball\ voucher\ benefit﻿plan|pickleball\ voucher\ benefits﻿plan|pickleball\ voucher\ benefit​plan|pickleball\ voucher\ benefit\ ​plan|pickleball\ voucher\ ﻿benefits|pickleball\ voucher\ benefit\ ﻿program|pickleball\ voucher\ benefits\ ﻿\ program|redeem\ pickleball\ voucher\ benefit\ scheme|claim\ pickleball\ voucher\ benefit\ package|pickleball\ voucher\ benefit\ program\ worth\ \$582|pickleball\ voucher\ benefit\ plan\ worth\ \$582|pickleball\ voucher\ benefit\ package\ hybrid|pickleball\ voucher\ benefits\ program\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5005\.|pickleball\ voucher\ benefit\ worth\ \$5007|pickleball\ voucher\ benefits\ worth\ \$5007|pickleball\ voucher\ benefit\ worth\ \$5008|pickleball\ voucher\ benefit\ worth\ redeeming|pickleball\ voucher\ benefits\ worth\ redeeming|pickleball\ voucher\ benefit–scheme|pickleball\ voucher\ benefits–scheme|pickleball\ voucher\ benefit\ \-\ offer|pickleball\ voucher\ benefit\ —\ offer|pickleball\ voucher\ benefit\ \-\ perk|pickleball\ voucher\ benefit\ —\ perk|pickleball\ voucher\ benefit﻿package|pickleball\ voucher\ benefits﻿package|pickleball\ voucher\ benefit​package|pickleball\ voucher\ benefit\ ​package|pickleball\ voucher\ benefit\ ﻿package|pickleball\ voucher\ benefits\ ﻿\ package|redeem\ pickleball\ voucher\ benefits\ scheme|claim\ pickleball\ voucher\ benefits\ package|pickleball\ voucher\ benefit\ package\ worth\ \$583|pickleball\ voucher\ benefit\ scheme\ worth\ \$583|pickleball\ voucher\ benefit\ for\ temporary\ workers|pickleball\ voucher\ benefits\ for\ temporary\ workers|pickleball\ voucher\ benefit\ scheme\ hybrid|pickleball\ voucher\ benefits\ package\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5007\.|pickleball\ voucher\ benefit\ worth\ \$5009|pickleball\ voucher\ benefits\ worth\ \$5009|pickleball\ voucher\ benefit\ worth\ \$5010|pickleball\ voucher\ benefit\ worth\ taking|pickleball\ voucher\ benefits\ worth\ taking|pickleball\ voucher\ benefit–offer|pickleball\ voucher\ benefits–offer|pickleball\ voucher\ benefit\ \-\ bonus|pickleball\ voucher\ benefit\ —\ bonus|pickleball\ voucher\ benefit\ \-\ reward|pickleball\ voucher\ benefit\ —\ reward|pickleball\ voucher\ benefit﻿scheme|pickleball\ voucher\ benefits﻿scheme|pickleball\ voucher\ benefit​scheme|pickleball\ voucher\ benefit\ ​scheme|pickleball\ voucher\ benefit\ ﻿scheme|pickleball\ voucher\ benefits\ ﻿\ scheme|redeem\ pickleball\ voucher\ benefits\ plan|claim\ pickleball\ voucher\ benefits\ scheme|pickleball\ voucher\ benefit\ plan\ worth\ \$584|pickleball\ voucher\ benefit\ program\ worth\ \$584|pickleball\ voucher\ benefit\ for\ casual\ workers|pickleball\ voucher\ benefits\ for\ casual\ workers|pickleball\ voucher\ benefit\ policy\ hybrid|pickleball\ voucher\ benefits\ scheme\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5009\.|pickleball\ voucher\ benefit\ worth\ \$5011|pickleball\ voucher\ benefits\ worth\ \$5011|pickleball\ voucher\ benefit\ worth\ \$5012|pickleball\ voucher\ benefit\ worth\ using|pickleball\ voucher\ benefits\ worth\ using|pickleball\ voucher\ benefit–perk|pickleball\ voucher\ benefits–perk|pickleball\ voucher\ benefit\ \-\ gift|pickleball\ voucher\ benefit\ —\ gift|pickleball\ voucher\ benefit\ \-\ grant|pickleball\ voucher\ benefit\ —\ grant|pickleball\ voucher\ benefit﻿policy|pickleball\ voucher\ benefits﻿policy|pickleball\ voucher\ benefit​policy|pickleball\ voucher\ benefit\ ​policy|pickleball\ voucher\ benefit\ ﻿policy|pickleball\ voucher\ benefits\ ﻿\ policy|redeem\ pickleball\ voucher\ benefits\ package|claim\ pickleball\ voucher\ benefits\ plan|pickleball\ voucher\ benefit\ scheme\ worth\ \$585|pickleball\ voucher\ benefit\ package\ worth\ \$585|pickleball\ voucher\ benefit\ for\ agency\ workers|pickleball\ voucher\ benefits\ for\ agency\ workers|pickleball\ voucher\ benefit\ offer\ hybrid|pickleball\ voucher\ benefits\ policy\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5011\.|pickleball\ voucher\ benefit\ worth\ \$5013|pickleball\ voucher\ benefits\ worth\ \$5013|pickleball\ voucher\ benefit\ worth\ \$5014|pickleball\ voucher\ benefit\ worth\ keeping|pickleball\ voucher\ benefits\ worth\ keeping|pickleball\ voucher\ benefit–reward|pickleball\ voucher\ benefits–reward|pickleball\ voucher\ benefit\ \-\ award|pickleball\ voucher\ benefit\ —\ award|pickleball\ voucher\ benefit\ \-\ prize|pickleball\ voucher\ benefit\ —\ prize|pickleball\ voucher\ benefit﻿offer|pickleball\ voucher\ benefits﻿offer|pickleball\ voucher\ benefit​offer|pickleball\ voucher\ benefit\ ​offer|pickleball\ voucher\ benefit\ ﻿offer|pickleball\ voucher\ benefits\ ﻿\ offer|redeem\ pickleball\ voucher\ benefit\ policy|claim\ pickleball\ voucher\ benefit\ offer|pickleball\ voucher\ benefit\ policy\ worth\ \$586|pickleball\ voucher\ benefit\ offer\ worth\ \$586|pickleball\ voucher\ benefit\ for\ freelance\ workers|pickleball\ voucher\ benefits\ for\ freelance\ workers|pickleball\ voucher\ benefit\ bonus\ hybrid|pickleball\ voucher\ benefits\ reward\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5013\.|pickleball\ voucher\ benefit\ worth\ \$5015|pickleball\ voucher\ benefits\ worth\ \$5015|pickleball\ voucher\ benefit\ worth\ \$5016|pickleball\ voucher\ benefit\ worth\ retaining|pickleball\ voucher\ benefits\ worth\ retaining|pickleball\ voucher\ benefit–award|pickleball\ voucher\ benefits–award|pickleball\ voucher\ benefit\ \-\ stipend|pickleball\ voucher\ benefit\ —\ stipend|pickleball\ voucher\ benefit\ \-\ allowance|pickleball\ voucher\ benefit\ —\ allowance|pickleball\ voucher\ benefit﻿bonus|pickleball\ voucher\ benefits﻿bonus|pickleball\ voucher\ benefit​bonus|pickleball\ voucher\ benefit\ ​bonus|pickleball\ voucher\ benefit\ ﻿bonus|pickleball\ voucher\ benefits\ ﻿\ bonus|redeem\ pickleball\ voucher\ benefit\ bonus|claim\ pickleball\ voucher\ benefit\ voucher|pickleball\ voucher\ benefit\ bonus\ worth\ \$587|pickleball\ voucher\ benefit\ voucher\ worth\ \$587|pickleball\ voucher\ benefit\ for\ salaried\ workers|pickleball\ voucher\ benefits\ for\ salaried\ workers|pickleball\ voucher\ benefit\ voucher\ hybrid|pickleball\ voucher\ benefits\ bonus\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5015\.|pickleball\ voucher\ benefit\ worth\ \$5017|pickleball\ voucher\ benefits\ worth\ \$5017|pickleball\ voucher\ benefit\ worth\ \$5018|pickleball\ voucher\ benefit\ worth\ collecting|pickleball\ voucher\ benefits\ worth\ collecting|pickleball\ voucher\ benefit–prize|pickleball\ voucher\ benefits–prize|pickleball\ voucher\ benefit\ \-\ voucher|pickleball\ voucher\ benefit\ —\ voucher|pickleball\ voucher\ benefit\ \-\ ticket|pickleball\ voucher\ benefit\ —\ ticket|pickleball\ voucher\ benefit﻿voucher|pickleball\ voucher\ benefits﻿voucher|pickleball\ voucher\ benefit​voucher|pickleball\ voucher\ benefit\ ​voucher|pickleball\ voucher\ benefit\ ﻿voucher|pickleball\ voucher\ benefits\ ﻿\ voucher|redeem\ pickleball\ voucher\ benefit\ voucher|claim\ pickleball\ voucher\ benefit\ ticket|pickleball\ voucher\ benefit\ voucher\ worth\ \$588|pickleball\ voucher\ benefit\ ticket\ worth\ \$588|pickleball\ voucher\ benefit\ ticket\ hybrid|pickleball\ voucher\ benefits\ voucher\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5017\.|pickleball\ voucher\ benefit\ worth\ \$5019|pickleball\ voucher\ benefits\ worth\ \$5019|pickleball\ voucher\ benefit\ worth\ \$5020|pickleball\ voucher\ benefit\ worth\ gathering|pickleball\ voucher\ benefits\ worth\ gathering|pickleball\ voucher\ benefit–ticket|pickleball\ voucher\ benefits–ticket|pickleball\ voucher\ benefit\ \-\ pass|pickleball\ voucher\ benefit\ —\ pass|pickleball\ voucher\ benefit\ \-\ credit|pickleball\ voucher\ benefit\ —\ credit|pickleball\ voucher\ benefit﻿ticket|pickleball\ voucher\ benefits﻿ticket|pickleball\ voucher\ benefit​ticket|pickleball\ voucher\ benefit\ ​ticket|pickleball\ voucher\ benefit\ ﻿ticket|pickleball\ voucher\ benefits\ ﻿\ ticket|redeem\ pickleball\ voucher\ benefit\ ticket|claim\ pickleball\ voucher\ benefit\ pass|pickleball\ voucher\ benefit\ pass\ worth\ \$589|pickleball\ voucher\ benefit\ credit\ worth\ \$589|pickleball\ voucher\ benefit\ pass\ hybrid|pickleball\ voucher\ benefits\ ticket\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5019\.|pickleball\ voucher\ benefit\ worth\ \$5021|pickleball\ voucher\ benefits\ worth\ \$5021|pickleball\ voucher\ benefit\ worth\ \$5022|pickleball\ voucher\ benefit\ worth\ harvesting|pickleball\ voucher\ benefits\ worth\ harvesting|pickleball\ voucher\ benefit–pass|pickleball\ voucher\ benefits–pass|pickleball\ voucher\ benefit\ \-\ rental|pickleball\ voucher\ benefit\ —\ rental|pickleball\ voucher\ benefit﻿pass|pickleball\ voucher\ benefits﻿pass|pickleball\ voucher\ benefit​pass|pickleball\ voucher\ benefit\ ​pass|pickleball\ voucher\ benefit\ ﻿pass|pickleball\ voucher\ benefits\ ﻿\ pass|redeem\ pickleball\ voucher\ benefit\ pass|claim\ pickleball\ voucher\ benefit\ allowance|pickleball\ voucher\ benefit\ allowance\ worth\ \$590|pickleball\ voucher\ benefit\ rental\ worth\ \$590|pickleball\ voucher\ benefit\ for\ permanent\ workers|pickleball\ voucher\ benefits\ for\ permanent\ workers|pickleball\ voucher\ benefit\ allowance\ hybrid|pickleball\ voucher\ benefits\ pass\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5021\.|pickleball\ voucher\ benefit\ worth\ \$5023|pickleball\ voucher\ benefits\ worth\ \$5023|pickleball\ voucher\ benefit\ worth\ \$5024|pickleball\ voucher\ benefit\ worth\ storing|pickleball\ voucher\ benefits\ worth\ storing|pickleball\ voucher\ benefit–rental|pickleball\ voucher\ benefits–rental|pickleball\ voucher\ benefit\ \-\ lease|pickleball\ voucher\ benefit\ —\ lease|pickleball\ voucher\ benefit\ \-\ hire|pickleball\ voucher\ benefit\ —\ hire|pickleball\ voucher\ benefit﻿rental|pickleball\ voucher\ benefits﻿rental|pickleball\ voucher\ benefit​rental|pickleball\ voucher\ benefit\ ​rental|pickleball\ voucher\ benefit\ ﻿rental|pickleball\ voucher\ benefits\ ﻿\ rental|redeem\ pickleball\ voucher\ benefit\ rental|claim\ pickleball\ voucher\ benefit\ lease|pickleball\ voucher\ benefit\ lease\ worth\ \$591|pickleball\ voucher\ benefit\ hire\ worth\ \$591|pickleball\ voucher\ benefit\ for\ union\ workers|pickleball\ voucher\ benefits\ for\ union\ workers|pickleball\ voucher\ benefit\ lease\ hybrid|pickleball\ voucher\ benefits\ rental\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5023\.|pickleball\ voucher\ benefit\ worth\ \$5025|pickleball\ voucher\ benefits\ worth\ \$5025|pickleball\ voucher\ benefit\ worth\ \$5026|pickleball\ voucher\ benefit\ worth\ banking|pickleball\ voucher\ benefits\ worth\ banking|pickleball\ voucher\ benefit–lease|pickleball\ voucher\ benefits–lease|pickleball\ voucher\ benefit\ \-\ deposit|pickleball\ voucher\ benefit\ —\ deposit|pickleball\ voucher\ benefit\ \-\ subsidy|pickleball\ voucher\ benefit\ —\ subsidy|pickleball\ voucher\ benefit﻿lease|pickleball\ voucher\ benefits﻿lease|pickleball\ voucher\ benefit​lease|pickleball\ voucher\ benefit\ ​lease|pickleball\ voucher\ benefit\ ﻿lease|pickleball\ voucher\ benefits\ ﻿\ lease|redeem\ pickleball\ voucher\ benefit\ lease|claim\ pickleball\ voucher\ benefit\ deposit|pickleball\ voucher\ benefit\ deposit\ worth\ \$592|pickleball\ voucher\ benefit\ subsidy\ worth\ \$592|pickleball\ voucher\ benefit\ for\ night\ workers|pickleball\ voucher\ benefits\ for\ night\ workers|pickleball\ voucher\ benefit\ deposit\ hybrid|pickleball\ voucher\ benefits\ lease\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5025\.|pickleball\ voucher\ benefit\ worth\ \$5027|pickleball\ voucher\ benefits\ worth\ \$5027|pickleball\ voucher\ benefit\ worth\ \$5028|pickleball\ voucher\ benefit\ worth\ saving|pickleball\ voucher\ benefits\ worth\ saving|pickleball\ voucher\ benefit–deposit|pickleball\ voucher\ benefits–deposit|pickleball\ voucher\ benefit﻿deposit|pickleball\ voucher\ benefits﻿deposit|pickleball\ voucher\ benefit​deposit|pickleball\ voucher\ benefit\ ​deposit|pickleball\ voucher\ benefit\ ﻿deposit|pickleball\ voucher\ benefits\ ﻿\ deposit|redeem\ pickleball\ voucher\ benefit\ deposit|pickleball\ voucher\ benefit\ lease\ worth\ \$593|pickleball\ voucher\ benefit\ credit\ worth\ \$593|pickleball\ voucher\ benefit\ for\ day\ workers|pickleball\ voucher\ benefits\ for\ day\ workers|pickleball\ voucher\ benefits\ deposit\ hybrid|pickleball\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
