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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:samba\ ticket\ benefit|samba\ ticket\ benefit\ program|samba\ ticket\ provided\ benefit|samba\ ticket\ allowance\ benefit|samba\ ticket\ stipend\ benefit|samba\ ticket\ coverage\ benefit|samba\ ticket\ perk\ benefit\ program|samba\ ticket\ access\ benefit\ program|samba\ ticket\ benefit\ provided|employee\ samba\ ticket\ benefit|samba\ ticket\ benefit\ program\ provided|samba\ ticket\ benefits|samba\ ticket\ benefit\ included|samba\ ticket\ benefit\ package|includes\ samba\ ticket\ benefit|free\ samba\ ticket\ benefit|samba\ ticket\ benefit\-program|samba\-ticket\ benefit\-program|samba\ ticket\ benefit\ plan|samba\ ticket\ benefit\ offered|samba\ ticket\ benefits\ program|samba\ ticket\-benefit|samba\-ticket\ benefit|samba\-ticket\-benefit|samba\ ticket\-benefit\ program|samba\ ticket\ benefits\ package|employee\ samba\ ticket\ benefits|samba\ ticket\ benefits\ included|samba\-ticket\ benefits|samba\ ticket\ benefits\ plan|samba\ ticket\ benefits\ offered|includes\ samba\ ticket\ benefits|free\ samba\ ticket\ benefits|a\ samba\ ticket\ benefit|the\ samba\ ticket\ benefit|\(samba\ ticket\ benefit\)|samba\ ticket\ benefit\?|samba\ ticket\ benefit:|samba\ ticket\ benefits\ program\ provided|samba–ticket\ benefit|a\ samba\ ticket\ benefits|the\ samba\ ticket\ benefits|free\ samba\ ticket\ benefits\ program|includes\ samba\ ticket\ benefit\ program|free\ samba\ ticket\ benefit\ program|samba\ ticket\ benefit\ available|samba\ ticket\ benefits\ available|employee\ samba\ ticket\ benefits\ program|our\ samba\ ticket\ benefit|with\ samba\ ticket\ benefit|samba\ ticket–benefit|samba\ ticket\ benefit\ for\ employees|samba\ ticket\ benefits\ for\ employees|samba\ ticket\ benefit\ for\ all\ employees|samba\ ticket\ benefits\ for\ all\ employees|samba\ ticket\ benefit\ for\ staff|samba\ ticket\ benefits\ for\ staff|samba\ ticket\ benefit\ for\ all\ staff|samba\ ticket\ benefits\ for\ all\ staff|samba—ticket\ benefit|samba\ ticket—benefit|samba—ticket\ benefits|samba\ ticket—benefits|samba–ticket\ benefits|samba\ ticket–benefits|samba\ ticket\-benefits|samba\-ticket\-benefits|samba\ ticket\-benefits\ program|samba\-ticket\ benefits\ program|samba\-ticket\ benefit\ program|samba\-ticket\ benefit\ plan|samba\-ticket\ benefits\ plan|samba\ ticket\ benefit\ programs|samba\ ticket\ benefits\ programs|samba\ ticket\ benefits\-program|samba–ticket\ benefit\ program|samba—ticket\ benefit\ program|a\ samba\ ticket\ benefit\ program|the\ samba\ ticket\ benefit\ program|a\ samba\ ticket\ benefits\ program|samba–ticket–benefit|samba–ticket–benefits|samba—ticket—benefit|samba\ ticket\ benefit\ for\ team|samba\ ticket\ benefits\ for\ team|samba\ ticket\ benefit\ for\ the\ team|samba\ ticket\ benefits\ for\ the\ team|including\ samba\ ticket\ benefit|including\ samba\ ticket\ benefits|includes\ a\ samba\ ticket\ benefit|includes\ the\ samba\ ticket\ benefit|including\ a\ samba\ ticket\ benefit|including\ the\ samba\ ticket\ benefit|your\ samba\ ticket\ benefit|samba\ ticket\ benefit\ packages|samba\ ticket\ benefit\ plans|samba\ ticket\ benefits\ packages|samba\ ticket\ benefits\ plans|samba\ ticket\ benefit\ for\ everyone|samba\ ticket\ benefits\ for\ everyone|samba\ ticket\ benefit\ for\ members|samba\ ticket\ benefit\ for\ workers|samba—ticket—benefits|samba\ ticket\ benefit\ for\ team\ members|samba\ ticket\ benefits\ for\ team\ members|samba\ ticket\ benefit\ for\ colleagues|samba\ ticket\ benefits\ for\ colleagues|samba\ ticket\ benefit\ for\ teammates|samba\ ticket\ benefits\ for\ teammates|samba\ ticket\ benefits\ for\ workers|samba\ ticket\ benefit\ for\ all\ workers|samba\ ticket\ benefit\ for\ personnel|samba\ ticket\ benefits\ for\ personnel|samba\ ticket\ benefits\ for\ all\ workers|samba\ ticket\ benefit\ for\ all\ colleagues|samba\ ticket\ benefits\ for\ all\ colleagues|samba\ ticket\ benefit\ for\ all\ teammates|samba\ ticket\ benefits\ for\ all\ teammates|samba\ ticket\ benefit\ for\ all\ personnel|samba\ ticket\ benefits\ for\ all\ personnel|samba\ ticket\ benefits\ for\ all\ members|samba\ ticket\ benefit\ for\ all\ members|samba\ ticket\ benefit\ program\ for\ employees|samba\ ticket\ benefits\ program\ for\ employees|samba\ ticket\ benefit\ plan\ for\ staff|samba\ ticket\ benefits\ plan\ for\ staff|samba\ ticket\ benefit\ program\ for\ staff|samba\ ticket\ benefit\ plan\ for\ employees|samba\ ticket\ benefits\ program\ for\ staff|samba\ ticket\ benefits\ plan\ for\ employees|samba\ ticket\ benefit\ for\ our\ staff|samba\ ticket\ benefits\ for\ our\ staff|samba\ ticket\ benefit\ for\ our\ team|samba\ ticket\ benefits\ for\ our\ team|samba\ ticket\ benefit\ for\ our\ employees|employee\ samba\ ticket\ benefit\ program|employee\ samba\ ticket\ benefit\ plan|employees\ samba\ ticket\ benefit\ program|staff\ samba\ ticket\ benefit\ program|monthly\ samba\ ticket\ benefit|monthly\ samba\ ticket\ benefits|monthly\ samba\ ticket\ benefit\ program|monthly\ samba\ ticket\ benefits\ program|monthly\ samba\ ticket\ benefit\ plan|monthly\ samba\ ticket\ benefits\ plan|free\ samba\ ticket\ benefit\ plan|free\ samba\ ticket\ benefits\ plan|samba\ ticket\ benefit\ plan\ provided|samba\ ticket\ benefits\ plan\ provided|samba\ ticket\ benefit\ package\ provided|our\ samba\ ticket\ benefits|samba\-ticket\ benefit\ for\ staff|samba\-ticket\ benefits\ for\ staff|samba\-ticket\ benefit\ for\ employees|samba\-ticket\ benefit\ for\ team|samba\-ticket\ benefit\ for\ all\ employees|samba\-ticket\ benefit\ for\ all\ staff|samba\ ticket\ benefit\ for\ contractors|samba\ ticket\ benefits\ for\ contractors|samba\ ticket\ benefit\ scheme|samba\ ticket\ benefits\ scheme|a\ samba\-ticket\-benefit|a\ samba\-ticket\ benefit|a\ samba\ ticket\-benefit|the\ samba\-ticket\-benefit|the\ samba\-ticket\ benefits|the\ samba\ ticket\-benefits|the\ samba\-ticket\-benefits|samba\-ticket\ benefits\ programs|samba\-ticket\-benefits\ programs|samba\ ticket\-benefits\ programs|annual\ samba\ ticket\ benefit|annual\ samba\ ticket\ benefits|annual\ samba\ ticket\ benefit\ program|annual\ samba\ ticket\ benefit\ plan|samba\ ticket\ benefit\ for\ interns|samba\ ticket\ benefits\ for\ interns|samba\ ticket\ benefit\ program\ for\ interns|generous\ samba\ ticket\ benefit|generous\ samba\ ticket\ benefits|samba\ ticket\ benefit\ for\ you|samba\ ticket\ benefits\ for\ you|with\ a\ samba\ ticket\ benefit|with\ a\ samba\ ticket\ benefits|samba\ ticket\ benefit\ program\ for\ team|samba\ ticket\ benefits\ program\ for\ team|samba\ ticket\ benefit\ plan\ for\ team|samba\ ticket\ benefits\ plan\ for\ team|samba\ ticket\ benefit\ program\ for\ the\ team|samba\ ticket\ benefit\ plan\ for\ the\ team|samba\ ticket\ benefit\ program\ for\ our\ team|samba\ ticket\ benefit\ plan\ for\ our\ team|samba\ ticket\ benefit\ package\ for\ team|samba\ ticket\ benefits\ package\ for\ team|samba\ ticket\ benefit\ programs\ for\ team|samba\ ticket\ benefit\ plans\ for\ team|samba\ ticket\ benefit\ for\ new\ hires|samba\ ticket\ benefits\ for\ new\ hires|samba\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ samba\ ticket\ benefit|quarterly\ samba\ ticket\ benefits|quarterly\ samba\ ticket\ benefit\ program|quarterly\ samba\ ticket\ benefit\ plan|samba\ tickets\ benefit|samba\ tickets\ benefits|samba\ ticket\ benefit\ monthly|samba\ ticket\ benefits\ monthly|wellness\ samba\ ticket\ benefit|samba\ ticket\ benefit\.\.\.|samba\ ticket\ benefit\ program\ for\ all\ employees|samba\ ticket\ benefit\ plan\ for\ all\ staff|samba\ ticket\ benefit\ package\ for\ employees|samba\ ticket\ benefit\ program\ for\ contractors|samba\ ticket\ benefit\ scheme\ for\ employees|samba\ ticket\ benefit\ for\ all\ team\ members|samba\ ticket\ benefit\ available\ for\ employees|samba\ ticket\ benefit\ included\ for\ staff|samba\ ticket\ benefit\ stipend|samba\ ticket\ benefit\ of\ \$100|samba\ ticket\ benefits\ program\ for\ all\ employees|samba\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ samba\ ticket\ benefit|free\ monthly\ samba\ ticket\ benefits|monthly\ free\ samba\ ticket\ benefit|free\ weekly\ samba\ ticket\ benefit|free\ annual\ samba\ ticket\ benefit|free\ quarterly\ samba\ ticket\ benefit|weekly\ samba\ ticket\ benefit|weekly\ samba\ ticket\ benefits|daily\ samba\ ticket\ benefit|daily\ samba\ ticket\ benefits|generous\ samba\ ticket\ benefit\ program|generous\ samba\ ticket\ benefits\ program|generous\ samba\ ticket\ benefit\ plan|generous\ samba\ ticket\ benefit\ package|monthly\ samba\ ticket\ benefit\ package|monthly\ samba\ ticket\ benefits\ package|annual\ samba\ ticket\ benefit\ package|quarterly\ samba\ ticket\ benefit\ package|weekly\ samba\ ticket\ benefit\ package|monthly\ samba\ ticket\ stipend\ benefit|samba\ ticket\ benefit\ entitlement|samba\ ticket\ benefits\ entitlement|samba\ ticket\ benefit\ offer|samba\ ticket\ benefits\ offer|samba\ ticket\ benefit\ perk|samba\ ticket\ benefits\ perk|samba\ ticket\ benefit\ available\ for\ staff|samba\ ticket\ benefit\ \(included\)|samba\ ticket\ benefits\ \(included\)|free\ samba\ ticket\ benefit\ for\ staff|free\ samba\ ticket\ benefits\ for\ staff|free\ samba\ ticket\ benefit\ for\ employees|free\ samba\ ticket\ benefits\ for\ employees|free\ samba\ ticket\ benefit\ for\ team|free\ samba\ ticket\ benefit\ for\ all\ staff|free\ samba\ ticket\ benefit\ for\ our\ staff|free\ samba\ ticket\ benefit\ for\ our\ team|our\ samba\ ticket\ benefit\ program|our\ samba\ ticket\ benefits\ program|our\ samba\ ticket\ benefit\ plan|our\ samba\ ticket\ benefits\ plan|our\ samba\ ticket\ benefit\ package|our\ samba\ ticket\ benefits\ package|your\ samba\ ticket\ benefit\ program|your\ samba\ ticket\ benefit\ plan|samba\ ticket\ benefit\ for\ remote\ staff|samba\ ticket\ benefits\ for\ remote\ staff|samba\ ticket\ benefit\ for\ remote\ employees|samba\ ticket\ benefits\ for\ remote\ employees|samba\ ticket\ benefit\ for\ remote\ team|samba\ ticket\ benefit\ for\ remote\ workers|samba\ ticket\ benefit\ for\ remote\ team\ members|remote\ samba\ ticket\ benefit|remote\ samba\ ticket\ benefits|remote\ samba\ ticket\ benefit\ program|samba\ ticket\ benefit\ for\ hybrid\ staff|samba\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ samba\ ticket\ benefit|samba\ ticket\ benefit\ for\ on\-site\ staff|staff\ samba\ ticket\ benefit|staff\ samba\ ticket\ benefits|samba\ ticket\ benefit\ schemes|samba\ ticket\ benefits\ schemes|samba\ ticket\ benefit\ of\ \$50|samba\ ticket\ benefits\ of\ \$50|samba\ ticket\ benefit\ of\ \$25|samba\ ticket\ benefit\ of\ \$200|monthly\ free\ samba\ ticket\ benefits|free\ monthly\ samba\ ticket\ benefit\ program|with\ samba\ ticket\ benefits|with\ the\ samba\ ticket\ benefit|with\ the\ samba\ ticket\ benefits|our\ samba\ ticket\ benefit\ for\ staff|our\ samba\ ticket\ benefits\ for\ staff|our\ samba\ ticket\ benefit\ for\ employees|our\ samba\ ticket\ benefit\ for\ team|your\ samba\ ticket\ benefit\ for\ staff|samba\ ticket\ benefits\ provided|samba\ ticket\ benefit\ provided\ for\ staff|weekly\ samba\ ticket\ benefit\ program|weekly\ samba\ ticket\ benefits\ program|weekly\ samba\ ticket\ benefit\ plan|daily\ samba\ ticket\ benefit\ program|samba\ ticket\ benefit\ for\ part\-timers|samba\ ticket\ benefits\ for\ part\-timers|samba\ ticket\ benefit\ for\ part\-time\ staff|samba\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ samba\ ticket\ benefit|complimentary\ samba\ ticket\ benefits|samba\ ticket\ benefit\ for\ vendors|samba\ ticket\ benefits\ for\ vendors|samba\ ticket\ benefit\ onsite|samba\ ticket\ benefits\ onsite|samba\ ticket\ benefit\ on\-site|samba\ ticket\ benefit\ for\ seasonal\ staff|samba\ ticket\ benefits\ for\ seasonal\ staff|samba\ ticket\ benefit\ for\ temporary\ staff|samba\ ticket\ benefits\ for\ temporary\ staff|samba\ ticket\ benefit\ for\ contract\ staff|samba\ ticket\ benefits\ for\ contract\ staff|samba\ ticket\ benefits\ for\ on\-site\ staff|samba\ ticket\ benefits\ for\ on\-site\ employees|samba\ ticket\ benefits\ for\ hybrid\ staff|samba\ ticket\ benefits\ for\ hybrid\ employees|samba\ ticket\ benefit\ for\ hybrid\ team|samba\ ticket\ benefits\ for\ hybrid\ team|samba\ ticket\ benefits\ for\ remote\ workers|samba\ ticket\ benefit\ for\ on\-site\ team|samba\ ticket\ benefits\ for\ on\-site\ team|samba\ ticket\ benefit\ for\ on\-site\ workers|samba\ ticket\ benefits\ for\ on\-site\ workers|samba\ ticket\ benefit\ included\ for\ everyone|samba\ ticket\ benefits\ included\ for\ everyone|samba\ ticket\ benefit\ \(free\)|samba\ ticket\ benefits\ \(free\)|samba\ ticket\ benefit\ for\ seasonal\ employees|samba\ ticket\ benefit\ for\ temporary\ employees|seasonal\ samba\ ticket\ benefit|temporary\ samba\ ticket\ benefit|samba\ ticket\ benefit\ for\ seasonal\ workers|samba\ ticket\ benefits\ for\ seasonal\ workers|samba\ ticket\ benefit\ for\ contract\ workers|samba\ ticket\ benefits\ for\ contract\ workers|samba\ ticket\ benefit\ for\ hybrid\ workers|samba\ ticket\ benefits\ for\ hybrid\ workers|samba\ ticket\ benefit\ options|samba\ ticket\ benefits\ options|samba\ ticket\ benefit\ option|samba\ ticket\ benefit\ for\ volunteers|samba\ ticket\ benefits\ for\ volunteers|samba\ ticket\ benefits\?|samba\ ticket\ benefits:|samba\ ticket\ benefits\.|samba\ ticket\ benefits!|samba\ ticket\ benefits\)|samba\ ticket\ benefit\ included\ for\ all|employees\ samba\ ticket\ benefit|employees\ samba\ ticket\ benefits|a\ samba\ ticket\ benefit\ for\ employees|a\ samba\ ticket\ benefit\ for\ staff|the\ samba\ ticket\ benefit\ for\ employees|the\ samba\ ticket\ benefit\ for\ staff|samba\ ticket\ benefit\ for\ the\ whole\ team|samba\ ticket\ benefits\ for\ the\ whole\ team|samba\ ticket\ benefit\ for\ everybody|samba\ ticket\ benefits\ for\ everybody|paid\ samba\ ticket\ benefit|paid\ samba\ ticket\ benefits|samba\ ticket\ benefit\ reimbursement|samba\ ticket\ benefits\ reimbursement|samba\ ticket\ benefit\ for\ new\ staff|samba\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ samba\ ticket\ benefit|includes\ generous\ samba\ ticket\ benefit|samba\ ticket\ benefit\ for\ new\ employees|samba\ ticket\ benefits\ for\ new\ employees|samba\ ticket\ benefit\ for\ all|samba\ ticket\ benefits\ for\ all|samba\ ticket\ benefit\ for\ the\ staff|samba\ ticket\ benefits\ for\ the\ staff|samba\ ticket\ benefit\ for\ the\ employees|samba\ ticket\ benefits\ for\ the\ employees|samba\ ticket\ benefit\ for\ people|samba\ ticket\ benefits\ for\ people|samba\ ticket\ benefit\ for\ the\ office|samba\ ticket\ benefits\ for\ the\ office|offers\ samba\ ticket\ benefit|offers\ samba\ ticket\ benefits|samba\ ticket\ benefit\ at\ no\ cost|samba\ ticket\ benefits\ at\ no\ cost|samba\ ticket\ benefit\ annually|samba\ ticket\ benefits\ annually|samba\ ticket\ benefit\ yearly|samba\ ticket\ benefits\ yearly|samba\ ticket\ benefit\ for\ staff\ members|samba\ ticket\ benefits\ for\ staff\ members|samba\ ticket\ benefit\ of\ \$75|samba\ ticket\ benefit\ of\ \$150|samba\ ticket\ benefit\ of\ \$1000|yearly\ samba\ ticket\ benefit|yearly\ samba\ ticket\ benefits|we\ offer\ a\ samba\ ticket\ benefit|we\ offer\ samba\ ticket\ benefit|samba\ ticket\ benefit\ applies|samba\ ticket\ benefits\ apply|samba\ ticket\ benefit\ eligibility|samba\ ticket\ benefits\ eligibility|samba\ ticket\ benefit\ for\ freelancers|samba\ ticket\ benefits\ for\ freelancers|samba\ ticket\ benefit\ for\ gig\ workers|samba\ ticket\ benefit\ for\ shift\ workers|samba\ ticket\ benefit\ for\ night\ staff|samba\ ticket\ benefit\ for\ weekend\ staff|samba\ ticket\ benefit\ for\ hourly\ staff|samba\ ticket\ benefit\ for\ managers|samba\ ticket\ benefit\ for\ directors|samba\ ticket\ benefit\ for\ drivers|samba\ ticket\ benefit\ for\ nurses|samba\ ticket\ benefit\ for\ trainees|samba\ ticket\ benefit\ for\ part\-time\ workers|samba\ ticket\ benefits\ for\ part\-time\ workers|samba\ ticket\ benefit\ for\ full\-time\ workers|samba\ ticket\ benefits\ for\ full\-time\ workers|samba\ ticket\ benefit\ for\ our\ contractors|samba\ ticket\ benefits\ for\ our\ contractors|samba\ ticket\ benefit\ of\ \$250|samba\ ticket\ benefit\ of\ \$300|samba\ ticket\ benefit\ worth\ \$100|samba\ ticket\ benefit\ worth\ \$500|samba\ ticket\ benefit\ up\ to\ \$100|samba\ ticket\ benefits\ up\ to\ \$100|samba\ ticket\ benefit\ \(monthly\)|samba\ ticket\ benefits\ \(monthly\)|samba\ ticket\ benefit\ \(remote\)|samba\ ticket\ benefit\ \(for\ employees\)|samba\ ticket\ benefit\ subsidy|samba\ ticket\ benefit\ discount|samba\ ticket\ benefit\ voucher|subsidized\ samba\ ticket\ benefit|subsidized\ samba\ ticket\ benefits|company\ samba\ ticket\ benefit|company\ samba\ ticket\ benefits|samba\ ticket\ benefit\ –\ program|samba\ ticket\ benefit\ –\ included|samba\ ticket\ benefit!!|samba\ ticket\ benefits!!|samba\ ticket\ benefit!\?|samba\ ticket\ benefit\ for\ students|samba\ ticket\ benefits\ for\ students|samba\ ticket\ benefit\ for\ learners|samba\ ticket\ benefits\ for\ learners|samba\ ticket\ benefit\ for\ pupils|samba\ ticket\ benefit\ for\ teachers|samba\ ticket\ benefit\ for\ parents|samba\ ticket\ benefit\ for\ graduates|samba\ ticket\ benefit\ for\ alumni|samba\ ticket\ benefit\ for\ a\ student|student\ samba\ ticket\ benefit|student\ samba\ ticket\ benefits|samba\ ticket\ benefit\ credit|samba\ ticket\ benefits\ credit|samba\ ticket\ benefit\ credits|samba\ ticket\ benefit\ worth\ \$250|samba\ ticket\ benefits\ worth\ \$250|samba\ ticket\ benefit\ worth\ \$50|samba\ ticket\ benefit\ worth\ \$200|samba\ ticket\ benefit\ worth\ \$75|samba\ ticket\ benefit\ worth\ \$150|samba\ ticket\ benefit\ of\ \$500|samba\ ticket\ benefits\ of\ \$500|samba\ ticket\ benefit\ up\ to\ \$250|samba\ ticket\ benefits\ up\ to\ \$250|samba\ ticket\ benefit\ allowance|samba\ ticket\ benefits\ allowance|samba\ ticket\ benefit\ cashback|samba\ ticket\ benefit\ rebate|samba\ ticket\ benefit\ refund|samba\ ticket\ benefit\-programs|samba\ ticket\ benefits\-programs|samba\ ticket\ benefit\-plans|samba\ ticket\ benefit\-packages|samba\ ticket\ benefit–program|samba\ ticket\ benefit–programs|samba\ ticket\ benefit–plan|samba\ ticket\ benefit–plans|samba\ ticket\ benefit–package|samba\ ticket\ benefit–packages|samba\ ticket\ benefits–program|samba\ ticket\ benefits–programs|samba\ ticket\ benefit—program|samba\ ticket\ benefit—programs|samba\ ticket\ benefit—plan|samba\ ticket\ benefit—package|samba\ ticket\ benefit\ \(staff\)|samba\ ticket\ benefits\ \(staff\)|samba\ ticket\ benefit\ \(employees\)|samba\ ticket\ benefit\ \(team\)|samba\ ticket\ benefit\ \(all\ staff\)|samba\ ticket\ benefit\ \(everyone\)|samba\ ticket\ benefit\ \(for\ staff\)|no\ samba\ ticket\ benefit|no\ samba\ ticket\ benefits|samba\ ticket\ benefit\ policy|samba\ ticket\ benefits\ policy|samba\ ticket\ benefit\ policies|samba\ ticket\ benefits–plan|samba\ ticket\ benefits–plans|samba\ ticket\ benefits–package|samba\ ticket\ benefits–packages|samba\ ticket\ benefits—program|samba\ ticket\ benefits—programs|samba\ ticket\ benefits—plan|samba\ ticket\ benefits—plans|samba\ ticket\ benefits—package|samba\ ticket\ benefits—packages|samba\ ticket\ benefit—plans|samba\ ticket\ benefit—packages|samba\ ticket\ benefit\-perk|samba\ ticket\ benefit\-perks|samba\ ticket\ benefits\-perk|samba\ ticket\ benefit\-scheme|samba\ ticket\ benefit\-schemes|samba\ ticket\ benefit\-option|samba\ ticket\ benefit\-options|samba\ ticket\ benefit\-policy|samba\ ticket\ benefit\-policies|samba\ ticket\ benefit\-entitlement|samba\ ticket\ benefit\-reimbursement|samba\ ticket\ benefit\-stipend|samba\ ticket\ benefit\-allowance|a\ samba\ ticket\ benefit\ plan|a\ samba\ ticket\ benefit\ plans|a\ samba\ ticket\ benefit\ package|a\ samba\ ticket\ benefit\ packages|a\ samba\ ticket\ benefits\ plan|a\ samba\ ticket\ benefits\ package|a\ samba\ ticket\ benefit\ perk|a\ samba\ ticket\ benefit\ scheme|a\ samba\ ticket\ benefit\ policy|the\ samba\ ticket\ benefit\ plan|the\ samba\ ticket\ benefit\ package|the\ samba\ ticket\ benefits\ plan|the\ samba\ ticket\ benefits\ package|the\ samba\ ticket\ benefit\ perk|the\ samba\ ticket\ benefit\ scheme|samba\ ticket\ benefit\ today|samba\ ticket\ benefits\ today|samba\ ticket\ benefit\ now|samba\ ticket\ benefits\ now|samba\ ticket\ benefit\ plan\ today|samba\ ticket\ benefit\ program\ today|samba\ ticket\ benefit\ of\ \$400|samba\ ticket\ benefits\ of\ \$400|samba\ ticket\ benefit\ worth\ \$400|samba\ ticket\ benefits\ worth\ \$400|samba\ ticket\ benefit\ up\ to\ \$400|samba\ ticket\ benefits\ up\ to\ \$400|samba\ ticket\ benefit\ of\ \$600|samba\ ticket\ benefits\ of\ \$600|samba\ ticket\ benefit\ worth\ \$600|samba\ ticket\ benefits\ worth\ \$600|samba\ ticket\ benefit\ up\ to\ \$600|samba\ ticket\ benefits\ up\ to\ \$600|samba\ ticket\ benefit\ of\ \$800|samba\ ticket\ benefits\ of\ \$800|samba\ ticket\ benefit\ worth\ \$800|samba\ ticket\ benefits\ worth\ \$800|samba\ ticket\ benefit\ up\ to\ \$800|samba\ ticket\ benefits\ up\ to\ \$800|samba\ ticket\ benefit\ for\ dads|samba\ ticket\ benefits\ for\ dads|samba\ ticket\ benefit\ for\ fathers|samba\ ticket\ benefits\ for\ fathers|samba\ ticket\ benefits\ for\ parents|samba\ ticket\ benefit\ for\ crew|samba\ ticket\ benefits\ for\ crew|samba\ ticket\ benefit\ for\ aides|samba\ ticket\ benefits\ for\ aides|samba\ ticket\ benefit\ for\ temps|samba\ ticket\ benefits\ for\ temps|samba\ ticket\ benefit\ for\ helpers|samba\ ticket\ benefits\ for\ helpers|samba\ ticket\ benefit\ for\ apprentices|samba\ ticket\ benefits\ for\ apprentices|samba\ ticket\ benefit\ for\ applicants|samba\ ticket\ benefits\ for\ applicants|samba\ ticket\ benefit\ for\ candidates|samba\ ticket\ benefits\ for\ candidates|samba\ ticket\ benefit\ for\ executives|samba\ ticket\ benefits\ for\ executives|samba\ ticket\ benefit\ bonus|samba\ ticket\ benefits\ bonus|samba\ ticket\ benefit\ grant|samba\ ticket\ benefits\ grant|samba\ ticket\ benefit\ points|samba\ ticket\ benefits\ points|samba\ ticket\ benefit\ reward|samba\ ticket\ benefits\ reward|samba\ ticket\ benefit\ coverage|samba\ ticket\ benefits\ coverage|samba\ ticket\ benefit\ fund|samba\ ticket\ benefits\ fund|samba\ ticket\ benefit\ support|samba\ ticket\ benefits\ support|additional\ samba\ ticket\ benefit|additional\ samba\ ticket\ benefits|extra\ samba\ ticket\ benefit|extra\ samba\ ticket\ benefits|samba\ ticket\ benefit\ \$400|samba\ ticket\ benefits\ \$400|samba\ ticket\ benefit\ \$600|samba\ ticket\ benefits\ \$600|samba\ ticket\ benefit\ \$800|samba\ ticket\ benefits\ \$800|samba\ ticket\ benefit\ \$900|samba\ ticket\ benefits\ \$900|samba\ ticket\ benefit\ of\ \$900|samba\ ticket\ benefits\ of\ \$900|samba\ ticket\ benefit\ worth\ \$900|samba\ ticket\ benefits\ worth\ \$900|samba\ ticket\ benefit\ up\ to\ \$900|samba\ ticket\ benefits\ up\ to\ \$900|samba\ ticket\ benefit\ for\ moms|samba\ ticket\ benefits\ for\ moms|samba\ ticket\ benefit\ for\ mothers|samba\ ticket\ benefits\ for\ mothers|samba\ ticket\ benefit\ for\ kids|samba\ ticket\ benefits\ for\ kids|samba\ ticket\ benefit\ for\ children|samba\ ticket\ benefits\ for\ children|samba\ ticket\ benefit\ for\ seniors|samba\ ticket\ benefits\ for\ seniors|samba\ ticket\ benefit\ for\ retirees|samba\ ticket\ benefits\ for\ retirees|samba\ ticket\ benefit\ for\ veterans|samba\ ticket\ benefits\ for\ veterans|samba\ ticket\ benefit\ for\ spouses|samba\ ticket\ benefits\ for\ spouses|samba\ ticket\ benefit\ for\ partners|samba\ ticket\ benefits\ for\ partners|samba\ ticket\ benefit\ for\ families|samba\ ticket\ benefits\ for\ families|samba\ ticket\ benefit\ for\ dependents|samba\ ticket\ benefits\ for\ dependents|samba\ ticket\ benefit\ card|samba\ ticket\ benefits\ card|samba\ ticket\ benefit\ pass|samba\ ticket\ benefits\ pass|samba\ ticket\ benefit\ access|samba\ ticket\ benefits\ access|samba\ ticket\ benefit\ entry|samba\ ticket\ benefits\ entry|samba\ ticket\ benefit\ \$1000|samba\ ticket\ benefits\ \$1000|samba\ ticket\ benefit\ worth\ \$1000|samba\ ticket\ benefits\ worth\ \$1000|samba\ ticket\ benefit\ up\ to\ \$1000|samba\ ticket\ benefits\ up\ to\ \$1000|samba\ ticket\ benefit\ \$125|samba\ ticket\ benefits\ \$125|samba\ ticket\ benefit\ \$175|samba\ ticket\ benefits\ \$175|samba\ ticket\ benefit\ for\ grandparents|samba\ ticket\ benefits\ for\ grandparents|samba\ ticket\ benefit\ for\ toddlers|samba\ ticket\ benefits\ for\ toddlers|samba\ ticket\ benefit\ for\ infants|samba\ ticket\ benefits\ for\ infants|samba\ ticket\ benefit\ for\ babies|samba\ ticket\ benefits\ for\ babies|samba\ ticket\ benefit\ for\ teens|samba\ ticket\ benefits\ for\ teens|samba\ ticket\ benefit\ for\ teenagers|samba\ ticket\ benefits\ for\ teenagers|samba\ ticket\ benefit\ for\ adults|samba\ ticket\ benefits\ for\ adults|samba\ ticket\ benefit\ for\ women|samba\ ticket\ benefits\ for\ women|samba\ ticket\ benefit\ for\ men|samba\ ticket\ benefits\ for\ men|samba\ ticket\ benefit\ for\ girls|samba\ ticket\ benefits\ for\ girls|samba\ ticket\ benefit\ for\ boys|samba\ ticket\ benefits\ for\ boys|samba\ ticket\ benefit\ ticket|samba\ ticket\ benefits\ ticket|samba\ ticket\ benefits\ voucher|samba\ ticket\ benefit\ membership|samba\ ticket\ benefits\ membership|samba\ ticket\ benefit\ subscription|samba\ ticket\ benefits\ subscription|samba\ ticket\ benefit\ \$1500|samba\ ticket\ benefits\ \$1500|samba\ ticket\ benefit\ worth\ \$1500|samba\ ticket\ benefits\ worth\ \$1500|samba\ ticket\ benefit\ up\ to\ \$1500|samba\ ticket\ benefits\ up\ to\ \$1500|samba\ ticket\ benefit\ \$225|samba\ ticket\ benefits\ \$225|samba\ ticket\ benefit\ \$275|samba\ ticket\ benefits\ \$275|samba\ ticket\ benefit\ is\ included|samba\ ticket\ benefits\ are\ included|samba\ ticket\ benefit\ is\ provided|samba\ ticket\ benefits\ are\ provided|samba\ ticket\ benefit\ \-\ included|samba\ ticket\ benefits\ \-\ included|samba\ ticket\ benefit\ \-\ provided|samba\ ticket\ benefits\ \-\ provided|a\ monthly\ samba\ ticket\ benefit|a\ monthly\ samba\ ticket\ benefits|the\ monthly\ samba\ ticket\ benefit|samba\ ticket\ benefit\ per\ month|samba\ ticket\ benefits\ per\ month|samba\ ticket\ benefit\ per\ year|samba\ ticket\ benefits\ per\ year|samba\ ticket\ benefit\ \(worth\ \$100\)|samba\ ticket\ benefits\ \(worth\ \$100\)|samba\ ticket\ benefit\ \&\ more|samba\ ticket\ benefits\ \&\ more|samba\ ticket\ benefit\ from\ day\ one|samba\ ticket\ benefits\ from\ day\ one|samba\ ticket\ benefit\ for\ every\ employee|samba\ ticket\ benefits\ for\ every\ employee|samba\ ticket\ benefit\ for\ each\ employee|samba\ ticket\ benefits\ for\ each\ employee|samba\ ticket\ benefit\ for\ every\ worker|samba\ ticket\ benefits\ for\ every\ worker|samba\ ticket\ benefit\ for\ each\ worker|samba\ ticket\ benefits\ for\ each\ worker|samba\ ticket\ benefit\ for\ employee|samba\ ticket\ benefits\ for\ employee|samba\ ticket\ benefit\ for\ worker|samba\ ticket\ benefits\ for\ worker|samba\ ticket\ benefit\ for\ all\ the\ staff|samba\ ticket\ benefits\ for\ all\ the\ staff|samba\ ticket\ benefit\ for\ all\ the\ employees|samba\ ticket\ benefits\ for\ all\ the\ employees|samba\ ticket\ benefit\ perks|samba\ ticket\ benefits\ perks|samba\ ticket\ benefit\ weekly|samba\ ticket\ benefits\ weekly|samba\ ticket\ benefit\ \$700|samba\ ticket\ benefits\ \$700|samba\ ticket\ benefit\ \$500|samba\ ticket\ benefits\ \$500|samba\ ticket\ benefit\ worth\ \$950|samba\ ticket\ benefits\ worth\ \$950|samba\ ticket\ benefit\ worth\ \$700|samba\ ticket\ benefits\ worth\ \$700|samba\ ticket\ benefit\ up\ to\ \$700|samba\ ticket\ benefits\ up\ to\ \$700|samba\ ticket\ benefit\ for\ sons|samba\ ticket\ benefits\ for\ sons|samba\ ticket\ benefit\ for\ daughters|samba\ ticket\ benefits\ for\ daughters|samba\ ticket\ benefit\ for\ siblings|samba\ ticket\ benefits\ for\ siblings|samba\ ticket\ benefit\ for\ brothers|samba\ ticket\ benefits\ for\ brothers|samba\ ticket\ benefit\ for\ sisters|samba\ ticket\ benefits\ for\ sisters|samba\ ticket\ benefit\ for\ husbands|samba\ ticket\ benefits\ for\ husbands|samba\ ticket\ benefit\ for\ wives|samba\ ticket\ benefits\ for\ wives|samba\ ticket\ benefit\ for\ grandchildren|samba\ ticket\ benefits\ for\ grandchildren|samba\ ticket\ benefit\ for\ nieces|samba\ ticket\ benefits\ for\ nieces|samba\ ticket\ benefit\ for\ nephews|samba\ ticket\ benefits\ for\ nephews|samba\ ticket\ benefit\ for\ uncles|samba\ ticket\ benefits\ for\ uncles|samba\ ticket\ benefit\ for\ aunts|samba\ ticket\ benefits\ for\ aunts|samba\ ticket\ benefit\ for\ cousins|samba\ ticket\ benefits\ for\ cousins|samba\ ticket\ benefit\ wallet|samba\ ticket\ benefits\ wallet|samba\ ticket\ benefit\ gift|samba\ ticket\ benefits\ gift|samba\ ticket\ benefit\ coupon|samba\ ticket\ benefits\ coupon|samba\ ticket\ benefit\ deal|samba\ ticket\ benefits\ deal|samba\ ticket\ benefit\ credit\ card|samba\ ticket\ benefits\ credit\ card|samba\ ticket\ benefit\ gift\ card|samba\ ticket\ benefits\ gift\ card|samba\ ticket\ benefit\ \$2000|samba\ ticket\ benefits\ \$2000|samba\ ticket\ benefit\ worth\ \$2000|samba\ ticket\ benefits\ worth\ \$2000|samba\ ticket\ benefit\ up\ to\ \$2000|samba\ ticket\ benefits\ up\ to\ \$2000|samba\ ticket\ benefit\ \$325|samba\ ticket\ benefits\ \$325|samba\ ticket\ benefit\ \$375|samba\ ticket\ benefits\ \$375|samba\ ticket\ benefit…|samba\ ticket\ benefits…|samba\ ticket\ benefit\ …|samba\ ticket\ benefits\ …|samba\ ticket\ benefit\-|samba\ ticket\ benefits\-|samba\ ticket\ benefit\ \-|samba\ ticket\ benefits\ \-|samba\ ticket\ benefit–|samba\ ticket\ benefits–|samba\ ticket\ benefit—|samba\ ticket\ benefits—|samba\ ticket\ benefit\ wallet\ for\ employees|samba\ ticket\ benefits\ wallet\ for\ employees|samba\ ticket\ benefit\ wallet\ for\ staff|samba\ ticket\ benefits\ wallet\ for\ staff|samba\ ticket\ benefit\ for\ in\-laws|samba\ ticket\ benefits\ for\ in\-laws|samba\ ticket\ benefit\ for\ stepchildren|samba\ ticket\ benefits\ for\ stepchildren|samba\ ticket\ benefit\ for\ stepkids|samba\ ticket\ benefits\ for\ stepkids|samba\ ticket\ benefit\ for\ foster\ children|samba\ ticket\ benefits\ for\ foster\ children|samba\ ticket\ benefit\ for\ adopted\ children|samba\ ticket\ benefits\ for\ adopted\ children|samba\ ticket\ benefit\ for\ godchildren|samba\ ticket\ benefits\ for\ godchildren|samba\ ticket\ benefit\ for\ grandsons|samba\ ticket\ benefits\ for\ grandsons|samba\ ticket\ benefit\ for\ granddaughters|samba\ ticket\ benefits\ for\ granddaughters|samba\ ticket\ benefit\ for\ great\-grandchildren|samba\ ticket\ benefits\ for\ great\-grandchildren|samba\ ticket\ benefit\ for\ parents\-in\-law|samba\ ticket\ benefits\ for\ parents\-in\-law|samba\ ticket\ benefit\ for\ mothers\-in\-law|samba\ ticket\ benefits\ for\ mothers\-in\-law|samba\ ticket\ benefit\ for\ fathers\-in\-law|samba\ ticket\ benefits\ for\ fathers\-in\-law|samba\ ticket\ benefit\ for\ sisters\-in\-law|samba\ ticket\ benefits\ for\ sisters\-in\-law|samba\ ticket\ benefit\ for\ brothers\-in\-law|samba\ ticket\ benefits\ for\ brothers\-in\-law|samba\ ticket\ benefit\ check|samba\ ticket\ benefits\ check|samba\ ticket\ benefit\ payout|samba\ ticket\ benefits\ payout|samba\ ticket\ benefit\ app|samba\ ticket\ benefits\ app|samba\ ticket\ benefit\ portal|samba\ ticket\ benefits\ portal|samba\ ticket\ benefit\ account|samba\ ticket\ benefits\ account|samba\ ticket\ benefit\ balance|samba\ ticket\ benefits\ balance|samba\ ticket\ benefit\ \$2500|samba\ ticket\ benefits\ \$2500|samba\ ticket\ benefit\ worth\ \$2500|samba\ ticket\ benefits\ worth\ \$2500|samba\ ticket\ benefit\ up\ to\ \$2500|samba\ ticket\ benefits\ up\ to\ \$2500|samba\ ticket\ benefit\ \$100|samba\ ticket\ benefits\ \$100|samba\ ticket\ benefit\ \$425|samba\ ticket\ benefits\ \$425|samba\ ticket\ benefit\ \$475|samba\ ticket\ benefits\ \$475|samba\ ticket\ benefit\ each\ month|samba\ ticket\ benefits\ each\ month|samba\ ticket\ benefit\ every\ month|samba\ ticket\ benefits\ every\ month|samba\ ticket\ benefit\ each\ year|samba\ ticket\ benefits\ each\ year|samba\ ticket\ benefit\ every\ year|samba\ ticket\ benefits\ every\ year|samba\ ticket\ benefit\ each\ week|samba\ ticket\ benefits\ each\ week|samba\ ticket\ benefit\ every\ week|samba\ ticket\ benefits\ every\ week|samba\ ticket\ benefit\ each\ day|samba\ ticket\ benefits\ each\ day|samba\ ticket\ benefit\ every\ day|samba\ ticket\ benefits\ every\ day|samba\ ticket\ benefit\ per\ week|samba\ ticket\ benefits\ per\ week|samba\ ticket\ benefit\ per\ day|samba\ ticket\ benefits\ per\ day|samba\ ticket\ benefit;|samba\ ticket\ benefits;|samba\ ticket\ benefit,|samba\ ticket\ benefits,|samba\ ticket\ benefit\ check\ for\ employees|samba\ ticket\ benefits\ check\ for\ employees|samba\ ticket\ benefit\ account\ for\ staff|samba\ ticket\ benefits\ account\ for\ staff|free\ samba\ ticket\ benefits\ for\ all\ staff|free\ samba\ ticket\ benefit\ for\ all\ employees|free\ samba\ ticket\ benefits\ for\ all\ employees|free\ samba\ ticket\ benefits\ for\ team|free\ samba\ ticket\ benefit\ for\ volunteers|free\ samba\ ticket\ benefits\ for\ volunteers|free\ samba\ ticket\ benefit\ for\ workers|free\ samba\ ticket\ benefits\ for\ workers|free\ samba\ ticket\ benefit\ for\ everyone|free\ samba\ ticket\ benefits\ for\ everyone|free\ samba\ ticket\ benefit\ for\ team\ members|free\ samba\ ticket\ benefits\ for\ team\ members|free\ samba\ ticket\ benefit\ for\ colleagues|free\ samba\ ticket\ benefits\ for\ colleagues|includes\ samba\ ticket\ benefit\ for\ staff|includes\ samba\ ticket\ benefits\ for\ staff|includes\ samba\ ticket\ benefit\ for\ employees|includes\ samba\ ticket\ benefits\ for\ employees|includes\ samba\ ticket\ benefit\ for\ all\ staff|includes\ samba\ ticket\ benefits\ for\ all\ staff|includes\ samba\ ticket\ benefit\ for\ all\ employees|includes\ samba\ ticket\ benefits\ for\ all\ employees|includes\ samba\ ticket\ benefit\ for\ team|includes\ samba\ ticket\ benefits\ for\ team|includes\ samba\ ticket\ benefit\ for\ volunteers|includes\ samba\ ticket\ benefits\ for\ volunteers|includes\ samba\ ticket\ benefit\ for\ workers|includes\ samba\ ticket\ benefits\ for\ workers|includes\ samba\ ticket\ benefit\ for\ everyone|includes\ samba\ ticket\ benefits\ for\ everyone|includes\ samba\ ticket\ benefit\ for\ team\ members|includes\ samba\ ticket\ benefits\ for\ team\ members|includes\ samba\ ticket\ benefit\ for\ colleagues|includes\ samba\ ticket\ benefits\ for\ colleagues|with\ samba\ ticket\ benefit\ for\ staff|with\ samba\ ticket\ benefits\ for\ staff|with\ samba\ ticket\ benefit\ for\ employees|with\ samba\ ticket\ benefits\ for\ employees|with\ samba\ ticket\ benefit\ for\ all\ staff|with\ samba\ ticket\ benefits\ for\ all\ staff|with\ samba\ ticket\ benefit\ for\ all\ employees|with\ samba\ ticket\ benefits\ for\ all\ employees|with\ samba\ ticket\ benefit\ for\ team|with\ samba\ ticket\ benefits\ for\ team|with\ samba\ ticket\ benefit\ for\ volunteers|with\ samba\ ticket\ benefits\ for\ volunteers|with\ samba\ ticket\ benefit\ for\ workers|with\ samba\ ticket\ benefits\ for\ workers|with\ samba\ ticket\ benefit\ for\ everyone|with\ samba\ ticket\ benefits\ for\ everyone|with\ samba\ ticket\ benefit\ for\ team\ members|with\ samba\ ticket\ benefits\ for\ team\ members|with\ samba\ ticket\ benefit\ for\ colleagues|with\ samba\ ticket\ benefits\ for\ colleagues|our\ samba\ ticket\ benefits\ for\ employees|our\ samba\ ticket\ benefit\ for\ all\ staff|our\ samba\ ticket\ benefits\ for\ all\ staff|our\ samba\ ticket\ benefit\ for\ all\ employees|our\ samba\ ticket\ benefits\ for\ all\ employees|our\ samba\ ticket\ benefits\ for\ team|our\ samba\ ticket\ benefit\ for\ volunteers|our\ samba\ ticket\ benefits\ for\ volunteers|our\ samba\ ticket\ benefit\ for\ workers|our\ samba\ ticket\ benefits\ for\ workers|our\ samba\ ticket\ benefit\ for\ everyone|our\ samba\ ticket\ benefits\ for\ everyone|our\ samba\ ticket\ benefit\ for\ team\ members|our\ samba\ ticket\ benefits\ for\ team\ members|our\ samba\ ticket\ benefit\ for\ colleagues|our\ samba\ ticket\ benefits\ for\ colleagues|your\ samba\ ticket\ benefits\ for\ staff|your\ samba\ ticket\ benefit\ for\ employees|your\ samba\ ticket\ benefits\ for\ employees|your\ samba\ ticket\ benefit\ for\ all\ staff|your\ samba\ ticket\ benefits\ for\ all\ staff|your\ samba\ ticket\ benefit\ for\ all\ employees|your\ samba\ ticket\ benefits\ for\ all\ employees|your\ samba\ ticket\ benefit\ for\ team|your\ samba\ ticket\ benefits\ for\ team|your\ samba\ ticket\ benefit\ for\ volunteers|your\ samba\ ticket\ benefits\ for\ volunteers|your\ samba\ ticket\ benefit\ for\ workers|your\ samba\ ticket\ benefits\ for\ workers|your\ samba\ ticket\ benefit\ for\ everyone|your\ samba\ ticket\ benefits\ for\ everyone|your\ samba\ ticket\ benefit\ for\ team\ members|your\ samba\ ticket\ benefits\ for\ team\ members|your\ samba\ ticket\ benefit\ for\ colleagues|your\ samba\ ticket\ benefits\ for\ colleagues|samba\ ticket\ benefit\ for\ widows|samba\ ticket\ benefits\ for\ widows|samba\ ticket\ benefit\ for\ widowers|samba\ ticket\ benefits\ for\ widowers|samba\ ticket\ benefit\ for\ orphans|samba\ ticket\ benefits\ for\ orphans|samba\ ticket\ benefit\ for\ foster\ parents|samba\ ticket\ benefits\ for\ foster\ parents|samba\ ticket\ benefit\ for\ single\ parents|samba\ ticket\ benefits\ for\ single\ parents|samba\ ticket\ benefit\ for\ new\ parents|samba\ ticket\ benefits\ for\ new\ parents|samba\ ticket\ benefit\ for\ expecting\ mothers|samba\ ticket\ benefits\ for\ expecting\ mothers|samba\ ticket\ benefit\ for\ pregnant\ women|samba\ ticket\ benefits\ for\ pregnant\ women|samba\ ticket\ benefit\ helpline|samba\ ticket\ benefits\ helpline|samba\ ticket\ benefit\ hotline|samba\ ticket\ benefits\ hotline|samba\ ticket\ benefit\ center|samba\ ticket\ benefits\ center|samba\ ticket\ benefit\ centre|samba\ ticket\ benefits\ centre|samba\ ticket\ benefit\ office|samba\ ticket\ benefits\ office|samba\ ticket\ benefit\ desk|samba\ ticket\ benefits\ desk|samba\ ticket\ benefit\ line|samba\ ticket\ benefits\ line|samba\ ticket\ benefit\ \$3000|samba\ ticket\ benefits\ \$3000|samba\ ticket\ benefit\ worth\ \$3000|samba\ ticket\ benefits\ worth\ \$3000|samba\ ticket\ benefit\ up\ to\ \$3000|samba\ ticket\ benefits\ up\ to\ \$3000|samba\ ticket\ benefit\ \$525|samba\ ticket\ benefits\ \$525|samba\ ticket\ benefit\ \$575|samba\ ticket\ benefits\ \$575|samba\ ticket\ benefit\ twice\ a\ month|samba\ ticket\ benefits\ twice\ a\ month|samba\ ticket\ benefit\ twice\ a\ year|samba\ ticket\ benefits\ twice\ a\ year|samba\ ticket\ benefit\ once\ a\ month|samba\ ticket\ benefits\ once\ a\ month|samba\ ticket\ benefit\ once\ a\ year|samba\ ticket\ benefits\ once\ a\ year|samba\ ticket\ benefit\.\.|samba\ ticket\ benefits\.\.|free\ samba\-ticket\ benefit|free\ samba\-ticket\ benefits|includes\ samba\-ticket\ benefit|includes\ samba\-ticket\ benefits|with\ samba\-ticket\ benefit|with\ samba\-ticket\ benefits|our\ samba\-ticket\ benefit|our\ samba\-ticket\ benefits|your\ samba\-ticket\ benefit|your\ samba\-ticket\ benefits|a\ samba\-ticket\ benefits|the\ samba\-ticket\ benefit|monthly\ samba\-ticket\ benefit|monthly\ samba\-ticket\ benefits|annual\ samba\-ticket\ benefit|annual\ samba\-ticket\ benefits|generous\ samba\-ticket\ benefit|generous\ samba\-ticket\ benefits|paid\ samba\-ticket\ benefit|paid\ samba\-ticket\ benefits|samba\-ticket\ benefits\ for\ employees|samba\-ticket\ benefits\ for\ all\ staff|samba\-ticket\ benefits\ for\ all\ employees|samba\-ticket\ benefits\ for\ team|samba\-ticket\ benefit\ for\ volunteers|samba\-ticket\ benefits\ for\ volunteers|samba\-ticket\ benefit\ for\ workers|samba\-ticket\ benefits\ for\ workers|samba\-ticket\ benefit\ for\ everyone|samba\-ticket\ benefits\ for\ everyone|samba\-ticket\ benefit\ for\ team\ members|samba\-ticket\ benefits\ for\ team\ members|samba\-ticket\ benefit\ for\ colleagues|samba\-ticket\ benefits\ for\ colleagues|samba\-ticket\ benefit\ for\ contractors|samba\-ticket\ benefits\ for\ contractors|samba\-ticket\ benefit\ for\ interns|samba\-ticket\ benefits\ for\ interns|samba\-ticket\ benefit\ package|samba\-ticket\ benefits\ package|samba\-ticket\ benefit\ scheme|samba\-ticket\ benefits\ scheme|samba\-ticket\ benefit\ policy|samba\-ticket\ benefits\ policy|samba\-ticket\ benefit\ perk|samba\-ticket\ benefits\ perk|samba\-ticket\ benefit\ options|samba\-ticket\ benefits\ options|samba\ ticket\ benefit\ \$3500|samba\ ticket\ benefits\ \$3500|samba\ ticket\ benefit\ worth\ \$3500|samba\ ticket\ benefits\ worth\ \$3500|samba\ ticket\ benefit\ up\ to\ \$3500|samba\ ticket\ benefits\ up\ to\ \$3500|samba\ ticket\ benefit\ \$625|samba\ ticket\ benefits\ \$625|samba\ ticket\ benefit\ \$675|samba\ ticket\ benefits\ \$675|samba\ ticket\ benefit\ for\ stepparents|samba\ ticket\ benefits\ for\ stepparents|samba\ ticket\ benefit\ for\ stepmothers|samba\ ticket\ benefits\ for\ stepmothers|samba\ ticket\ benefit\ for\ stepfathers|samba\ ticket\ benefits\ for\ stepfathers|samba\ ticket\ benefit\ for\ godparents|samba\ ticket\ benefits\ for\ godparents|samba\ ticket\ benefit\ for\ godmothers|samba\ ticket\ benefits\ for\ godmothers|samba\ ticket\ benefit\ for\ godfathers|samba\ ticket\ benefits\ for\ godfathers|samba\ ticket\ benefit\ for\ boyfriends|samba\ ticket\ benefits\ for\ boyfriends|samba\ ticket\ benefit\ for\ girlfriends|samba\ ticket\ benefits\ for\ girlfriends|samba\ ticket\ benefit\ marketplace|samba\ ticket\ benefits\ marketplace|samba\ ticket\ benefit\ store|samba\ ticket\ benefits\ store|samba\ ticket\ benefit\ shop|samba\ ticket\ benefits\ shop|samba\ ticket\ benefit\ catalog|samba\ ticket\ benefits\ catalog|samba\ ticket\ benefit\ catalogue|samba\ ticket\ benefits\ catalogue|samba\ ticket\ benefit\ directory|samba\ ticket\ benefits\ directory|samba\ ticket\ benefit\ guide|samba\ ticket\ benefits\ guide|samba\ ticket\ benefit\ handbook|samba\ ticket\ benefits\ handbook|samba\ ticket\ benefit\ every\ other\ month|samba\ ticket\ benefits\ every\ other\ month|samba\ ticket\ benefit\ every\ other\ year|samba\ ticket\ benefits\ every\ other\ year|samba\ ticket\ benefit\ every\ other\ week|samba\ ticket\ benefits\ every\ other\ week|samba\ ticket\ benefit\ twice\ weekly|samba\ ticket\ benefits\ twice\ weekly|samba\ ticket\ benefit\ twice\ monthly|samba\ ticket\ benefits\ twice\ monthly|samba\ ticket\ benefit\ twice\ yearly|samba\ ticket\ benefits\ twice\ yearly|samba\ ticket\ benefit\ once\ weekly|samba\ ticket\ benefits\ once\ weekly|samba\ ticket\ benefits\.\.\.|"samba\ ticket\ benefit"|"samba\ ticket\ benefits"|'samba\ ticket\ benefit'|'samba\ ticket\ benefits'|“samba\ ticket\ benefit”|“samba\ ticket\ benefits”|‘samba\ ticket\ benefit’|‘samba\ ticket\ benefits’|\[samba\ ticket\ benefit\]|\[samba\ ticket\ benefits\]|\{samba\ ticket\ benefit\}|\{samba\ ticket\ benefits\}|«samba\ ticket\ benefit»|«samba\ ticket\ benefits»|\(samba\ ticket\ benefit|\(samba\ ticket\ benefits|\[samba\ ticket\ benefit|\[samba\ ticket\ benefits|samba​\ ticket\ benefit|samba​\ ticket\ benefits|samba\ ticket\ bene​fit|samba\ ticket\ bene​fits|samba‌\ ticket\ benefit|samba‌\ ticket\ benefits|samba\ ticket\ bene‌fit|samba\ ticket\ bene‌fits|samba‍\ ticket\ benefit|samba‍\ ticket\ benefits|samba\ ticket\ bene‍fit|samba\ ticket\ bene‍fits|samba­\ ticket\ benefit|samba­\ ticket\ benefits|samba\ ticket\ bene­fit|samba\ ticket\ bene­fits|samba⁠\ ticket\ benefit|samba⁠\ ticket\ benefits|samba\ ticket\ bene⁠fit|samba\ ticket\ bene⁠fits|samba﻿\ ticket\ benefit|samba﻿\ ticket\ benefits|samba\ ticket\ bene﻿fit|samba\ ticket\ bene﻿fits|samba\ ticket\ benefit\ \&\ perks|samba\ ticket\ benefits\ \&\ perks|samba\ ticket\ benefit\ \+\ perks|samba\ ticket\ benefits\ \+\ perks|samba\ ticket\ benefit\ \&\ benefits|samba\ ticket\ benefits\ \&\ benefits|samba\ ticket\ benefit\ \+\ benefits|samba\ ticket\ benefits\ \+\ benefits|samba\ ticket\ benefit\ \&\ extras|samba\ ticket\ benefits\ \&\ extras|samba\ ticket\ benefit\ \+\ extras|samba\ ticket\ benefits\ \+\ extras|plus\ samba\ ticket\ benefit|plus\ samba\ ticket\ benefits|plus\ samba\ ticket\ benefit\ program|plus\ samba\ ticket\ benefits\ program|also\ samba\ ticket\ benefit|also\ samba\ ticket\ benefits|also\ samba\ ticket\ benefit\ program|also\ samba\ ticket\ benefits\ program|our\ samba\ ticket\ benefit\ scheme|our\ samba\ ticket\ benefits\ scheme|our\ samba\ ticket\ benefit\ perk|our\ samba\ ticket\ benefits\ perk|your\ samba\ ticket\ benefits\ program|your\ samba\ ticket\ benefits\ plan|your\ samba\ ticket\ benefit\ package|your\ samba\ ticket\ benefits\ package|your\ samba\ ticket\ benefit\ scheme|your\ samba\ ticket\ benefits\ scheme|your\ samba\ ticket\ benefit\ perk|your\ samba\ ticket\ benefits\ perk|the\ samba\ ticket\ benefits\ program|the\ samba\ ticket\ benefits\ scheme|the\ samba\ ticket\ benefits\ perk|a\ samba\ ticket\ benefits\ scheme|a\ samba\ ticket\ benefits\ perk|free\ samba\ ticket\ benefit\ package|free\ samba\ ticket\ benefits\ package|free\ samba\ ticket\ benefit\ scheme|free\ samba\ ticket\ benefits\ scheme|free\ samba\ ticket\ benefit\ perk|free\ samba\ ticket\ benefits\ perk|staff\ samba\ ticket\ benefits\ program|staff\ samba\ ticket\ benefit\ plan|staff\ samba\ ticket\ benefits\ plan|staff\ samba\ ticket\ benefit\ package|staff\ samba\ ticket\ benefits\ package|staff\ samba\ ticket\ benefit\ scheme|staff\ samba\ ticket\ benefits\ scheme|staff\ samba\ ticket\ benefit\ perk|staff\ samba\ ticket\ benefits\ perk|employee\ samba\ ticket\ benefits\ plan|employee\ samba\ ticket\ benefit\ package|employee\ samba\ ticket\ benefits\ package|employee\ samba\ ticket\ benefit\ scheme|employee\ samba\ ticket\ benefits\ scheme|employee\ samba\ ticket\ benefit\ perk|employee\ samba\ ticket\ benefits\ perk|monthly\ samba\ ticket\ benefit\ scheme|monthly\ samba\ ticket\ benefits\ scheme|monthly\ samba\ ticket\ benefit\ perk|monthly\ samba\ ticket\ benefits\ perk|annual\ samba\ ticket\ benefits\ program|annual\ samba\ ticket\ benefits\ plan|annual\ samba\ ticket\ benefits\ package|annual\ samba\ ticket\ benefit\ scheme|annual\ samba\ ticket\ benefits\ scheme|annual\ samba\ ticket\ benefit\ perk|annual\ samba\ ticket\ benefits\ perk|generous\ samba\ ticket\ benefits\ plan|generous\ samba\ ticket\ benefits\ package|generous\ samba\ ticket\ benefit\ scheme|generous\ samba\ ticket\ benefits\ scheme|generous\ samba\ ticket\ benefit\ perk|generous\ samba\ ticket\ benefits\ perk|paid\ samba\ ticket\ benefit\ program|paid\ samba\ ticket\ benefits\ program|paid\ samba\ ticket\ benefit\ plan|paid\ samba\ ticket\ benefits\ plan|paid\ samba\ ticket\ benefit\ package|paid\ samba\ ticket\ benefits\ package|paid\ samba\ ticket\ benefit\ scheme|paid\ samba\ ticket\ benefits\ scheme|paid\ samba\ ticket\ benefit\ perk|paid\ samba\ ticket\ benefits\ perk|includes\ samba\ ticket\ benefits\ program|includes\ samba\ ticket\ benefit\ plan|includes\ samba\ ticket\ benefits\ plan|includes\ samba\ ticket\ benefit\ package|includes\ samba\ ticket\ benefits\ package|includes\ samba\ ticket\ benefit\ scheme|includes\ samba\ ticket\ benefits\ scheme|includes\ samba\ ticket\ benefit\ perk|includes\ samba\ ticket\ benefits\ perk|with\ samba\ ticket\ benefit\ program|with\ samba\ ticket\ benefits\ program|with\ samba\ ticket\ benefit\ plan|with\ samba\ ticket\ benefits\ plan|with\ samba\ ticket\ benefit\ package|with\ samba\ ticket\ benefits\ package|with\ samba\ ticket\ benefit\ scheme|with\ samba\ ticket\ benefits\ scheme|with\ samba\ ticket\ benefit\ perk|with\ samba\ ticket\ benefits\ perk|samba\ ticket\ benefit\ for\ fiances|samba\ ticket\ benefits\ for\ fiances|samba\ ticket\ benefit\ for\ fiancees|samba\ ticket\ benefits\ for\ fiancees|samba\ ticket\ benefit\ for\ roommates|samba\ ticket\ benefits\ for\ roommates|samba\ ticket\ benefit\ for\ housemates|samba\ ticket\ benefits\ for\ housemates|samba\ ticket\ benefit\ for\ neighbors|samba\ ticket\ benefits\ for\ neighbors|samba\ ticket\ benefit\ for\ neighbours|samba\ ticket\ benefits\ for\ neighbours|samba\ ticket\ benefit\ for\ guests|samba\ ticket\ benefits\ for\ guests|samba\ ticket\ benefit\ for\ visitors|samba\ ticket\ benefits\ for\ visitors|samba\ ticket\ benefit\ lounge|samba\ ticket\ benefits\ lounge|samba\ ticket\ benefit\ room|samba\ ticket\ benefits\ room|samba\ ticket\ benefit\ space|samba\ ticket\ benefits\ space|samba\ ticket\ benefit\ area|samba\ ticket\ benefits\ area|samba\ ticket\ benefit\ zone|samba\ ticket\ benefits\ zone|samba\ ticket\ benefit\ corner|samba\ ticket\ benefits\ corner|samba\ ticket\ benefit\ hub|samba\ ticket\ benefits\ hub|samba\ ticket\ benefit\ club|samba\ ticket\ benefits\ club|samba\ ticket\ benefit\ \$4000|samba\ ticket\ benefits\ \$4000|samba\ ticket\ benefit\ worth\ \$4000|samba\ ticket\ benefits\ worth\ \$4000|samba\ ticket\ benefit\ up\ to\ \$4000|samba\ ticket\ benefits\ up\ to\ \$4000|samba\ ticket\ benefit\ \$725|samba\ ticket\ benefits\ \$725|samba\ ticket\ benefit\ \$775|samba\ ticket\ benefits\ \$775|samba\ ticket\ benefit\ every\ fortnight|samba\ ticket\ benefits\ every\ fortnight|samba\ ticket\ benefit\ fortnightly|samba\ ticket\ benefits\ fortnightly|samba\ ticket\ benefit\ biweekly|samba\ ticket\ benefits\ biweekly|samba\ ticket\ benefit\ every\ two\ weeks|samba\ ticket\ benefits\ every\ two\ weeks|samba\ ticket\ benefit\ every\ two\ months|samba\ ticket\ benefits\ every\ two\ months|samba\ ticket\ benefit\~|samba\ ticket\ benefits\~|samba\ ticket\ benefit\*|samba\ ticket\ benefits\*|samba\ ticket\ benefit\ for\ landlords|samba\ ticket\ benefits\ for\ landlords|samba\ ticket\ benefit\ for\ landladies|samba\ ticket\ benefits\ for\ landladies|samba\ ticket\ benefit\ for\ tenants|samba\ ticket\ benefits\ for\ tenants|samba\ ticket\ benefit\ for\ renters|samba\ ticket\ benefits\ for\ renters|samba\ ticket\ benefit\ for\ homeowners|samba\ ticket\ benefits\ for\ homeowners|samba\ ticket\ benefit\ for\ residents|samba\ ticket\ benefits\ for\ residents|samba\ ticket\ benefit\ for\ occupants|samba\ ticket\ benefits\ for\ occupants|samba\ ticket\ benefit\ for\ dwellers|samba\ ticket\ benefits\ for\ dwellers|samba\ ticket\ benefit\ for\ lodgers|samba\ ticket\ benefits\ for\ lodgers|samba\ ticket\ benefit\ for\ boarders|samba\ ticket\ benefits\ for\ boarders|samba\ ticket\ benefit\ arena|samba\ ticket\ benefits\ arena|samba\ ticket\ benefit\ stadium|samba\ ticket\ benefits\ stadium|samba\ ticket\ benefit\ venue|samba\ ticket\ benefits\ venue|samba\ ticket\ benefit\ campus|samba\ ticket\ benefits\ campus|samba\ ticket\ benefit\ facility|samba\ ticket\ benefits\ facility|samba\ ticket\ benefit\ complex|samba\ ticket\ benefits\ complex|samba\ ticket\ benefit\ pavilion|samba\ ticket\ benefits\ pavilion|samba\ ticket\ benefit\ terrace|samba\ ticket\ benefits\ terrace|samba\ ticket\ benefit\ balcony|samba\ ticket\ benefits\ balcony|samba\ ticket\ benefit\ deck|samba\ ticket\ benefits\ deck|samba\ ticket\ benefit\ patio|samba\ ticket\ benefits\ patio|samba\ ticket\ benefit\ \$4500|samba\ ticket\ benefits\ \$4500|samba\ ticket\ benefit\ worth\ \$4500|samba\ ticket\ benefits\ worth\ \$4500|samba\ ticket\ benefit\ up\ to\ \$4500|samba\ ticket\ benefits\ up\ to\ \$4500|samba\ ticket\ benefit\ \$825|samba\ ticket\ benefits\ \$825|samba\ ticket\ benefit\ \$875|samba\ ticket\ benefits\ \$875|samba\ ticket\ benefit\ each\ quarter|samba\ ticket\ benefits\ each\ quarter|samba\ ticket\ benefit\ per\ quarter|samba\ ticket\ benefits\ per\ quarter|samba\ ticket\ benefit\ every\ semester|samba\ ticket\ benefits\ every\ semester|samba\ ticket\ benefit\ each\ semester|samba\ ticket\ benefits\ each\ semester|samba\ ticket\ benefit\ per\ semester|samba\ ticket\ benefits\ per\ semester|samba\ ticket\ benefit\ every\ trimester|samba\ ticket\ benefits\ every\ trimester|samba\ ticket\ benefit\^|samba\ ticket\ benefits\^|samba\ ticket\ benefit\#|samba\ ticket\ benefits\#|samba\ ticket\ benefit@|samba\ ticket\ benefits@|•samba\ ticket\ benefit|•samba\ ticket\ benefits|\*\ samba\ ticket\ benefit|\*\ samba\ ticket\ benefits|>\ samba\ ticket\ benefit|>\ samba\ ticket\ benefits|—\ samba\ ticket\ benefit|—\ samba\ ticket\ benefits|–\ samba\ ticket\ benefit|–\ samba\ ticket\ benefits|enjoy\ samba\ ticket\ benefit|enjoy\ samba\ ticket\ benefits|enjoy\ samba\ ticket\ benefit\ program|enjoy\ samba\ ticket\ benefits\ program|get\ samba\ ticket\ benefit|get\ samba\ ticket\ benefits|get\ samba\ ticket\ benefit\ program|get\ samba\ ticket\ benefits\ program|receive\ samba\ ticket\ benefit|receive\ samba\ ticket\ benefits|receive\ samba\ ticket\ benefit\ program|receive\ samba\ ticket\ benefits\ program|offering\ samba\ ticket\ benefit|offering\ samba\ ticket\ benefits|offering\ samba\ ticket\ benefit\ program|offering\ samba\ ticket\ benefits\ program|providing\ samba\ ticket\ benefit|providing\ samba\ ticket\ benefits|providing\ samba\ ticket\ benefit\ program|providing\ samba\ ticket\ benefits\ program|featuring\ samba\ ticket\ benefit|featuring\ samba\ ticket\ benefits|featuring\ samba\ ticket\ benefit\ program|featuring\ samba\ ticket\ benefits\ program|samba\ ticket\ benefit\ \&\ rewards|samba\ ticket\ benefits\ \&\ rewards|samba\ ticket\ benefit\ \+\ rewards|samba\ ticket\ benefits\ \+\ rewards|samba\ ticket\ benefit\ \&\ savings|samba\ ticket\ benefits\ \&\ savings|samba\ ticket\ benefit\ \+\ savings|samba\ ticket\ benefits\ \+\ savings|samba\ ticket\ benefit\ \&\ discounts|samba\ ticket\ benefits\ \&\ discounts|samba\ ticket\ benefit\ \+\ discounts|samba\ ticket\ benefits\ \+\ discounts|‹samba\ ticket\ benefit›|‹samba\ ticket\ benefits›|„samba\ ticket\ benefit“|„samba\ ticket\ benefits“|〈samba\ ticket\ benefit〉|〈samba\ ticket\ benefits〉|​samba\ ticket\ benefit|​samba\ ticket\ benefits|samba\ ticket\ benefit​|samba\ ticket\ benefits​|⁠samba\ ticket\ benefit|⁠samba\ ticket\ benefits|samba\ ticket\ benefit⁠|samba\ ticket\ benefits⁠|﻿samba\ ticket\ benefit|﻿samba\ ticket\ benefits|samba\ ticket\ benefit﻿|samba\ ticket\ benefits﻿|great\ samba\ ticket\ benefit|great\ samba\ ticket\ benefits|great\ samba\ ticket\ benefit\ program|discounted\ samba\ ticket\ benefit|discounted\ samba\ ticket\ benefits|discounted\ samba\ ticket\ benefit\ program|employer\-paid\ samba\ ticket\ benefit|employer\-paid\ samba\ ticket\ benefits|employer\-paid\ samba\ ticket\ benefit\ program|company\-paid\ samba\ ticket\ benefit|company\-paid\ samba\ ticket\ benefits|company\-paid\ samba\ ticket\ benefit\ program|exclusive\ samba\ ticket\ benefit|exclusive\ samba\ ticket\ benefits|exclusive\ samba\ ticket\ benefit\ program|premium\ samba\ ticket\ benefit|premium\ samba\ ticket\ benefits|premium\ samba\ ticket\ benefit\ program|samba\ ticket\ benefit\ after\ probation|samba\ ticket\ benefits\ after\ probation|samba\ ticket\ benefit\ for\ part\-time\ employees|samba\ ticket\ benefits\ for\ part\-time\ employees|samba\ ticket\ benefit\ for\ full\-time\ employees|samba\ ticket\ benefits\ for\ full\-time\ employees|samba\ ticket\ benefit\?\?|samba\ ticket\ benefits\?\?|samba\ ticket\ benefits!\?|samba\ ticket\ benefit\ for\ customers|samba\ ticket\ benefits\ for\ customers|samba\ ticket\ benefit\ for\ clients|samba\ ticket\ benefits\ for\ clients|samba\ ticket\ benefits\ for\ members|samba\ ticket\ benefit\ for\ subscribers|samba\ ticket\ benefits\ for\ subscribers|samba\ ticket\ benefit\ for\ patrons|samba\ ticket\ benefits\ for\ patrons|samba\ ticket\ benefit\ for\ shoppers|samba\ ticket\ benefits\ for\ shoppers|samba\ ticket\ benefit\ for\ buyers|samba\ ticket\ benefits\ for\ buyers|samba\ ticket\ benefit\ for\ users|samba\ ticket\ benefits\ for\ users|samba\ ticket\ benefit\ studio|samba\ ticket\ benefits\ studio|samba\ ticket\ benefit\ gymnasium|samba\ ticket\ benefits\ gymnasium|samba\ ticket\ benefit\ courtyard|samba\ ticket\ benefits\ courtyard|samba\ ticket\ benefit\ garden|samba\ ticket\ benefits\ garden|samba\ ticket\ benefit\ rooftop|samba\ ticket\ benefits\ rooftop|samba\ ticket\ benefit\ clubhouse|samba\ ticket\ benefits\ clubhouse|samba\ ticket\ benefit\ lodge|samba\ ticket\ benefits\ lodge|samba\ ticket\ benefit\ resort|samba\ ticket\ benefits\ resort|samba\ ticket\ benefit\ \$5000|samba\ ticket\ benefits\ \$5000|samba\ ticket\ benefit\ worth\ \$5000|samba\ ticket\ benefits\ worth\ \$5000|samba\ ticket\ benefit\ up\ to\ \$5000|samba\ ticket\ benefits\ up\ to\ \$5000|samba\ ticket\ benefit\ \$925|samba\ ticket\ benefits\ \$925|samba\ ticket\ benefit\ \$975|samba\ ticket\ benefits\ \$975|samba\ ticket\ benefit\ per\ annum|samba\ ticket\ benefits\ per\ annum|samba\ ticket\ benefit\ each\ trimester|samba\ ticket\ benefits\ each\ trimester|samba\ ticket\ benefit\ per\ trimester|samba\ ticket\ benefits\ per\ trimester|samba\ ticket\ benefit\ every\ academic\ year|samba\ ticket\ benefits\ every\ academic\ year|samba\ ticket\ benefit\ each\ academic\ year|samba\ ticket\ benefits\ each\ academic\ year|claim\ samba\ ticket\ benefit|claim\ samba\ ticket\ benefits|redeem\ samba\ ticket\ benefit|redeem\ samba\ ticket\ benefits|unlock\ samba\ ticket\ benefit|unlock\ samba\ ticket\ benefits|access\ samba\ ticket\ benefit|access\ samba\ ticket\ benefits|explore\ samba\ ticket\ benefit|explore\ samba\ ticket\ benefits|discover\ samba\ ticket\ benefit|discover\ samba\ ticket\ benefits|samba\ ticket\ benefit\ \&\ bonuses|samba\ ticket\ benefits\ \&\ bonuses|samba\ ticket\ benefit\ \+\ bonuses|samba\ ticket\ benefits\ \+\ bonuses|samba\ ticket\ benefit\ \&\ offers|samba\ ticket\ benefits\ \&\ offers|samba\ ticket\ benefit\ \+\ offers|samba\ ticket\ benefits\ \+\ offers|samba\ ticket\ benefit\ \&\ deals|samba\ ticket\ benefits\ \&\ deals|samba\ ticket\ benefit\ \+\ deals|samba\ ticket\ benefits\ \+\ deals|《samba\ ticket\ benefit》|《samba\ ticket\ benefits》|「samba\ ticket\ benefit」|「samba\ ticket\ benefits」|【samba\ ticket\ benefit】|【samba\ ticket\ benefits】|samba\ ticket\ benefit%|samba\ ticket\ benefits%|amazing\ samba\ ticket\ benefit|amazing\ samba\ ticket\ benefits|amazing\ samba\ ticket\ benefit\ program|wonderful\ samba\ ticket\ benefit|wonderful\ samba\ ticket\ benefits|wonderful\ samba\ ticket\ benefit\ program|outstanding\ samba\ ticket\ benefit|outstanding\ samba\ ticket\ benefits|outstanding\ samba\ ticket\ benefit\ program|exceptional\ samba\ ticket\ benefit|exceptional\ samba\ ticket\ benefits|exceptional\ samba\ ticket\ benefit\ program|special\ samba\ ticket\ benefit|special\ samba\ ticket\ benefits|special\ samba\ ticket\ benefit\ program|unique\ samba\ ticket\ benefit|unique\ samba\ ticket\ benefits|unique\ samba\ ticket\ benefit\ program|\$200\ samba\ ticket\ benefit|\$200\ samba\ ticket\ benefits|\$500\ samba\ ticket\ benefit|\$500\ samba\ ticket\ benefits|samba\ ticket\ benefit\ up\ to\ \$500|samba\ ticket\ benefits\ up\ to\ \$500|samba\ ticket\ benefit\ on\ fridays|samba\ ticket\ benefits\ on\ fridays|samba\ ticket\ benefit\ on\ weekends|samba\ ticket\ benefits\ on\ weekends|samba\ ticket\ benefit\ every\ friday|samba\ ticket\ benefit\ each\ friday|samba\ ticket\ benefit\ for\ athletes|samba\ ticket\ benefits\ for\ athletes|samba\ ticket\ benefit\ for\ players|samba\ ticket\ benefits\ for\ players|samba\ ticket\ benefit\ for\ coaches|samba\ ticket\ benefits\ for\ coaches|samba\ ticket\ benefit\ for\ referees|samba\ ticket\ benefits\ for\ referees|samba\ ticket\ benefit\ for\ spectators|samba\ ticket\ benefits\ for\ spectators|samba\ ticket\ benefit\ for\ fans|samba\ ticket\ benefits\ for\ fans|samba\ ticket\ benefit\ for\ supporters|samba\ ticket\ benefits\ for\ supporters|samba\ ticket\ benefit\ field|samba\ ticket\ benefits\ field|samba\ ticket\ benefit\ court|samba\ ticket\ benefits\ court|samba\ ticket\ benefit\ pitch|samba\ ticket\ benefits\ pitch|samba\ ticket\ benefit\ rink|samba\ ticket\ benefits\ rink|samba\ ticket\ benefit\ pool|samba\ ticket\ benefits\ pool|samba\ ticket\ benefit\ track|samba\ ticket\ benefits\ track|samba\ ticket\ benefit\ trail|samba\ ticket\ benefits\ trail|samba\ ticket\ benefit\ beach|samba\ ticket\ benefits\ beach|samba\ ticket\ benefit\ \$5500|samba\ ticket\ benefits\ \$5500|samba\ ticket\ benefit\ worth\ \$5500|samba\ ticket\ benefits\ worth\ \$5500|samba\ ticket\ benefit\ up\ to\ \$5500|samba\ ticket\ benefits\ up\ to\ \$5500|samba\ ticket\ benefit\ \$1025|samba\ ticket\ benefits\ \$1025|samba\ ticket\ benefit\ \$1075|samba\ ticket\ benefits\ \$1075|samba\ ticket\ benefit\ each\ season|samba\ ticket\ benefits\ each\ season|samba\ ticket\ benefit\ per\ season|samba\ ticket\ benefits\ per\ season|samba\ ticket\ benefit\ every\ term|samba\ ticket\ benefits\ every\ term|samba\ ticket\ benefit\ each\ term|samba\ ticket\ benefits\ each\ term|samba\ ticket\ benefit\ per\ term|samba\ ticket\ benefits\ per\ term|join\ samba\ ticket\ benefit|join\ samba\ ticket\ benefits|try\ samba\ ticket\ benefit|try\ samba\ ticket\ benefits|book\ samba\ ticket\ benefit|book\ samba\ ticket\ benefits|reserve\ samba\ ticket\ benefit|reserve\ samba\ ticket\ benefits|schedule\ samba\ ticket\ benefit|schedule\ samba\ ticket\ benefits|attend\ samba\ ticket\ benefit|attend\ samba\ ticket\ benefits|samba\ ticket\ benefit\ \&\ prizes|samba\ ticket\ benefits\ \&\ prizes|samba\ ticket\ benefit\ \+\ prizes|samba\ ticket\ benefits\ \+\ prizes|samba\ ticket\ benefit\ \&\ gifts|samba\ ticket\ benefits\ \&\ gifts|samba\ ticket\ benefit\ \+\ gifts|samba\ ticket\ benefits\ \+\ gifts|samba\ ticket\ benefit\ \&\ treats|samba\ ticket\ benefits\ \&\ treats|samba\ ticket\ benefit\ \+\ treats|samba\ ticket\ benefits\ \+\ treats|〔samba\ ticket\ benefit〕|〔samba\ ticket\ benefits〕|『samba\ ticket\ benefit』|『samba\ ticket\ benefits』|samba\ ticket\ benefit_|samba\ ticket\ benefits_|samba\ ticket\ benefit>|samba\ ticket\ benefits>|our\ weekly\ samba\ ticket\ benefit|our\ weekly\ samba\ ticket\ benefits|our\ monthly\ samba\ ticket\ benefit|our\ monthly\ samba\ ticket\ benefits|samba\ ticket\ benefits\ of\ \$75|weekly\ samba\ ticket\ benefits\ package|samba\ ticket\ benefit\ for\ casual\ staff|samba\ ticket\ benefits\ for\ casual\ staff|samba\ ticket\ benefit\ for\ agency\ staff|samba\ ticket\ benefits\ for\ agency\ staff|samba\ ticket\ benefit\ for\ associates|samba\ ticket\ benefits\ for\ associates|samba\ ticket\ benefit\ for\ consultants|samba\ ticket\ benefits\ for\ consultants|samba\ ticket\ benefit\ for\ bar\ staff|samba\ ticket\ benefits\ for\ bar\ staff|samba\ ticket\ benefit\ for\ leadership|samba\ ticket\ benefits\ for\ leadership|samba\ ticket\ benefit\ for\ supervisors|samba\ ticket\ benefits\ for\ supervisors|samba\ ticket\ benefit\ of\ 200\ dollars|samba\ ticket\ benefits\ of\ 200\ dollars|samba\ ticket\ benefit\ for\ employees\ only|samba\ ticket\ benefits\ for\ employees\ only|samba\ ticket\ benefit\ up\ to\ \$50|samba\ ticket\ benefits\ up\ to\ \$50|samba\ ticket\ benefit\ \$50|samba\ ticket\ benefits\ \$50|samba\ ticket\ benefit\ \-\ free|samba\ ticket\ benefits\ \-\ free|samba\ ticket\ benefit\ starting\ now|samba\ ticket\ benefits\ starting\ now|unlimited\ samba\ ticket\ benefit|unlimited\ samba\ ticket\ benefits|unlimited\ samba\ ticket\ benefit\ program|full\ samba\ ticket\ benefit|full\ samba\ ticket\ benefits|full\ samba\ ticket\ benefit\ program|comprehensive\ samba\ ticket\ benefit|comprehensive\ samba\ ticket\ benefits|comprehensive\ samba\ ticket\ benefit\ program|onsite\ samba\ ticket\ benefit|onsite\ samba\ ticket\ benefits|onsite\ samba\ ticket\ benefit\ program|on\-site\ samba\ ticket\ benefit|on\-site\ samba\ ticket\ benefits|on\-site\ samba\ ticket\ benefit\ program|samba\ ticket\ benefit\ programme|samba\ ticket\ benefits\ programme|samba\ ticket\ benefit\ programmes|samba\ ticket\ benefit\ \(annual\)|samba\ ticket\ benefits\ \(annual\)|samba\ ticket\ benefit\ covered|samba\ ticket\ benefits\ covered|samba\ ticket\ benefit\ upon\ joining|samba\ ticket\ benefits\ upon\ joining|samba\ ticket\ benefit\ on\ joining|samba\ ticket\ benefit\ when\ you\ join|samba\ ticket\ benefit\ program:|samba\ ticket\ benefit\ program\?|samba\ ticket\ benefits\ program:|\*\*samba\ ticket\ benefit\ program\*\*|\*samba\ ticket\ benefit\ program\*|samba\ ticket\ benefit\ deals|samba\ ticket\ benefit\ offers|samba\ ticket\ benefits\ deals|samba\ ticket\ benefits\ offers|samba\ ticket\ benefit\ included\?|samba\ ticket\ benefits\ included\?|samba\ ticket\ benefit\ guaranteed|samba\ ticket\ benefits\ guaranteed|samba\ ticket\ benefit\ on\ us|samba\ ticket\ benefits\ on\ us|samba\ ticket\ benefit\ too|samba\ ticket\ benefits\ too|samba\ ticket\ benefit\ in\ pay|samba\ ticket\ benefits\ in\ pay|samba\ ticket\ benefit\ \(level\ 2\)|samba\ ticket\ benefits\ \(level\ 2\)|samba\ ticket\ benefit\ level\ 2|samba\ ticket\ benefits\ level\ 2|samba\ ticket\ benefit\ \(level\ 3\)|samba\ ticket\ benefit\ level\ 3|samba\ ticket\ benefit\ \(optional\)|samba\ ticket\ benefits\ \(optional\)|samba\ ticket\ benefit\ \(voluntary\)|samba\ ticket\ benefits\ \(voluntary\)|samba\ ticket\ benefit\ \(elective\)|samba\ ticket\ benefits\ \(elective\)|samba\ ticket\ benefit\ \(extra\)|samba\ ticket\ benefits\ \(extra\)|samba\ ticket\ benefit\ \(bonus\)|samba\ ticket\ benefits\ \(bonus\)|samba\ ticket\ benefit\ \(additional\)|samba\ ticket\ benefits\ \(additional\)|samba\ ticket\ benefit\ \(available\)|samba\ ticket\ benefits\ \(available\)|samba\ ticket\ benefit\ \(offered\)|samba\ ticket\ benefits\ \(offered\)|samba\ ticket\ benefit\ \(provided\)|samba\ ticket\ benefits\ \(provided\)|samba\ ticket\ benefit\ \(complimentary\)|samba\ ticket\ benefits\ \(complimentary\)|samba\ ticket\ benefit\ \(free\ of\ charge\)|samba\ ticket\ benefits\ \(free\ of\ charge\)|samba\ ticket\ benefit\ \(at\ no\ cost\)|samba\ ticket\ benefits\ \(at\ no\ cost\)|samba\ ticket\ benefit\ \(where\ applicable\)|samba\ ticket\ benefits\ \(where\ applicable\)|samba\ ticket\ benefit\ \(subject\ to\ availability\)|samba\ ticket\ benefits\ \(subject\ to\ availability\)|samba\ ticket\ benefit\ \(terms\ apply\)|samba\ ticket\ benefits\ \(terms\ apply\)|samba\ ticket\ benefit\ optional|samba\ ticket\ benefits\ optional|optional\ samba\ ticket\ benefit|optional\ samba\ ticket\ benefits|samba\ ticket\ optional\ benefit|samba\ ticket\ optional\ benefits|samba\ ticket\ benefit\ as\ an\ extra|samba\ ticket\ benefits\ as\ an\ extra|samba\ ticket\ benefit\ as\ a\ bonus|samba\ ticket\ benefits\ as\ a\ bonus|samba\ ticket\ benefit\ where\ applicable|samba\ ticket\ benefits\ where\ applicable|samba\ ticket\ benefit\ subject\ to\ availability|samba\ ticket\ benefits\ subject\ to\ availability|samba\ ticket\ benefit\ terms\ apply|samba\ ticket\ benefits\ terms\ apply|samba\ ticket\ benefit\ at\ no\ extra\ cost|samba\ ticket\ benefits\ at\ no\ extra\ cost|samba\ ticket\ benefit\ free\ of\ charge|samba\ ticket\ benefits\ free\ of\ charge|samba\ ticket\ benefit\ at\ no\ charge|samba\ ticket\ benefits\ at\ no\ charge|samba\ ticket\ benefit\ as\ part\ of\ compensation|samba\ ticket\ benefits\ as\ part\ of\ compensation|samba\ ticket\ benefit\ available\ now|samba\ ticket\ benefits\ available\ now|samba\ ticket\ benefit\ to\ employees|samba\ ticket\ benefits\ to\ employees|samba\ ticket\ benefit\ offering|samba\ ticket\ benefits\ offering|samba\ ticket\ benefit\ as\ well|samba\ ticket\ benefits\ as\ well|samba\ ticket\ benefit\ daily|samba\ ticket\ benefits\ daily|samba\ ticket\ benefit\ at\ work|samba\ ticket\ benefits\ at\ work|samba\ ticket\ benefit\ on\ site|samba\ ticket\ benefits\ on\ site|samba\ ticket\ benefit\ program\ at\ work|samba\ ticket\ benefit\ program\ on\ site|samba\ ticket\ benefit—included|samba\ ticket\ benefits—included|samba\ ticket\ benefit\ \&\ program|samba\ ticket\ benefits\ \&\ program|samba\ ticket\ benefit\ \(no\ cost\)|samba\ ticket\ benefits\ \(no\ cost\)|samba\ ticket\ benefit\ for\ the\ season|samba\ ticket\ benefits\ for\ the\ season|samba\ ticket\ benefit\ annual|samba\ ticket\ benefits\ annual|eligible\ for\ samba\ ticket\ benefit|eligible\ for\ samba\ ticket\ benefits|samba\ ticket\ benefit\ eligible|samba\ ticket\ benefits\ eligible|free\ samba\ ticket\ benefit\ \(optional\)|free\ samba\ ticket\ benefits\ \(optional\)|samba\ ticket\ benefit\ \(perk\)|samba\ ticket\ benefits\ \(perk\)|samba\ ticket\ benefit\ \(yearly\)|samba\ ticket\ benefits\ \(yearly\)|samba\ ticket\ benefit\ \(seasonal\)|samba\ ticket\ benefits\ \(seasonal\)|samba\ ticket\ benefit\ \(unlimited\)|samba\ ticket\ benefits\ \(unlimited\)|samba\ ticket\ benefit\ \(for\ all\)|samba\ ticket\ benefits\ \(for\ all\)|samba\ ticket\ benefit\ \(season\)|samba\ ticket\ benefits\ \(season\)|samba\ ticket\ benefit\ for\ cousin|samba\ ticket\ benefits\ for\ cousin|samba\ ticket\ benefit\ for\ son|samba\ ticket\ benefits\ for\ son|samba\ ticket\ benefit\ for\ daughter|samba\ ticket\ benefits\ for\ daughter|samba\ ticket\ benefit\ for\ brother|samba\ ticket\ benefits\ for\ brother|samba\ ticket\ benefit\ for\ sister|samba\ ticket\ benefits\ for\ sister|samba\ ticket\ benefit\ for\ husband|samba\ ticket\ benefits\ for\ husband|samba\ ticket\ benefit\ for\ wife|samba\ ticket\ benefits\ for\ wife|samba\ ticket\ benefit\ for\ niece|samba\ ticket\ benefits\ for\ niece|samba\ ticket\ benefit\ for\ nephew|samba\ ticket\ benefits\ for\ nephew|samba\ ticket\ benefit\ for\ uncle|samba\ ticket\ benefits\ for\ uncle|samba\ ticket\ benefit\ for\ aunt|samba\ ticket\ benefits\ for\ aunt|samba\ ticket\ benefit\ for\ grandchild|samba\ ticket\ benefits\ for\ grandchild|samba\ ticket\ benefit\ for\ sibling|samba\ ticket\ benefits\ for\ sibling|samba\ ticket\ benefit\ for\ parent|samba\ ticket\ benefits\ for\ parent|samba\ ticket\ benefit\ for\ mother|samba\ ticket\ benefits\ for\ mother|samba\ ticket\ benefit\ for\ father|samba\ ticket\ benefits\ for\ father|samba\ ticket\ benefit\ for\ child|samba\ ticket\ benefits\ for\ child|samba\ ticket\ benefit\ for\ spouse|samba\ ticket\ benefits\ for\ spouse|samba\ ticket\ benefit\ for\ partner|samba\ ticket\ benefits\ for\ partner|samba\ ticket\ benefit\ for\ dependent|samba\ ticket\ benefits\ for\ dependent|samba\ ticket\ benefit\ for\ retiree|samba\ ticket\ benefits\ for\ retiree|samba\ ticket\ benefit\ for\ veteran|samba\ ticket\ benefits\ for\ veteran|samba\ ticket\ benefit\ for\ senior|samba\ ticket\ benefits\ for\ senior|samba\ ticket\ benefit\ for\ grandparent|samba\ ticket\ benefits\ for\ grandparent|samba\ ticket\ benefit\ for\ toddler|samba\ ticket\ benefits\ for\ toddler|samba\ ticket\ benefit\ for\ infant|samba\ ticket\ benefits\ for\ infant|samba\ ticket\ benefit\ for\ baby|samba\ ticket\ benefits\ for\ baby|samba\ ticket\ benefit\ for\ teen|samba\ ticket\ benefits\ for\ teen|samba\ ticket\ benefit\ for\ teenager|samba\ ticket\ benefits\ for\ teenager|samba\ ticket\ benefit\ for\ adult|samba\ ticket\ benefits\ for\ adult|samba\ ticket\ benefit\ for\ woman|samba\ ticket\ benefits\ for\ woman|samba\ ticket\ benefit\ for\ man|samba\ ticket\ benefits\ for\ man|samba\ ticket\ benefit\ for\ girl|samba\ ticket\ benefits\ for\ girl|samba\ ticket\ benefit\ for\ boy|samba\ ticket\ benefits\ for\ boy|samba\ ticket\ benefit\ for\ your\ family|samba\ ticket\ benefits\ for\ your\ family|samba\ ticket\ benefit\ for\ family|samba\ ticket\ benefits\ for\ family|samba\ ticket\ benefit\ for\ your\ friends|samba\ ticket\ benefits\ for\ your\ friends|samba\ ticket\ benefit\ program\ included|samba\ ticket\ benefits\ program\ included|samba\ ticket\ benefit\ package\ included|samba\ ticket\ benefits\ package\ included|samba\ ticket\ benefit\ plan\ included|samba\ ticket\ benefits\ plan\ included|samba\ ticket\ benefit\ for\ coworkers|samba\ ticket\ benefits\ for\ coworkers|samba\ ticket\ benefit\ for\ co\-workers|samba\ ticket\ benefits\ for\ co\-workers|samba\ ticket\ benefit\ for\ coworker|samba\ ticket\ benefits\ for\ coworker|samba\ ticket\ benefit\ tomorrow|samba\ ticket\ benefits\ tomorrow|samba\ ticket\ benefit\ forever|samba\ ticket\ benefits\ forever|samba\ ticket\ benefit\ plus|samba\ ticket\ benefits\ plus|samba\ ticket\ benefit\ tonight|samba\ ticket\ benefits\ tonight|samba\ ticket\ benefit\ always|samba\ ticket\ benefits\ always|samba\ ticket\ benefit\ gym|samba\ ticket\ benefits\ gym|samba\ ticket\ benefit\ \(gym\)|samba\ ticket\ benefits\ \(gym\)|samba\ ticket\ benefit\ for\ friend|samba\ ticket\ benefits\ for\ friend|samba\ ticket\ benefit\ for\ friends|samba\ ticket\ benefits\ for\ friends|samba\ ticket\ benefit\ for\ grandma|samba\ ticket\ benefits\ for\ grandma|samba\ ticket\ benefit\ for\ grandpa|samba\ ticket\ benefits\ for\ grandpa|samba\ ticket\ benefit\ for\ roommate|samba\ ticket\ benefits\ for\ roommate|samba\ ticket\ benefit\ for\ boyfriend|samba\ ticket\ benefits\ for\ boyfriend|samba\ ticket\ benefit\ for\ girlfriend|samba\ ticket\ benefits\ for\ girlfriend|samba\ ticket\ benefit\ of\ \$650|samba\ ticket\ benefits\ of\ \$650|samba\ ticket\ benefit\ worth\ \$650|samba\ ticket\ benefits\ worth\ \$650|samba\ ticket\ benefit\ up\ to\ \$650|samba\ ticket\ benefits\ up\ to\ \$650|samba\ ticket\ benefit\ \$650|samba\ ticket\ benefits\ \$650|samba\ ticket\ benefit\ of\ \$750|samba\ ticket\ benefits\ of\ \$750|samba\ ticket\ benefit\ worth\ \$750|samba\ ticket\ benefits\ worth\ \$750|samba\ ticket\ benefit\ up\ to\ \$750|samba\ ticket\ benefits\ up\ to\ \$750|samba\ ticket\ benefit\ \$750|samba\ ticket\ benefits\ \$750|samba\ ticket\ benefit\ of\ \$850|samba\ ticket\ benefits\ of\ \$850|samba\ ticket\ benefit\ worth\ \$850|samba\ ticket\ benefits\ worth\ \$850|samba\ ticket\ benefit\ up\ to\ \$850|samba\ ticket\ benefits\ up\ to\ \$850|samba\ ticket\ benefit\ \$850|samba\ ticket\ benefits\ \$850|samba\ ticket\ benefit\ \(pool\)|samba\ ticket\ benefits\ \(pool\)|samba\ ticket\ benefit\ \(court\)|samba\ ticket\ benefits\ \(court\)|samba\ ticket\ benefit\ \(field\)|samba\ ticket\ benefits\ \(field\)|samba\ ticket\ benefit\ \(track\)|samba\ ticket\ benefits\ \(track\)|samba\ ticket\ benefit\ \(rink\)|samba\ ticket\ benefits\ \(rink\)|samba\ ticket\ benefit\ \(studio\)|samba\ ticket\ benefits\ \(studio\)|samba\ ticket\ benefit"|samba\ ticket\ benefits"|samba\ ticket\ benefit'|samba\ ticket\ benefits'|samba\ ticket\ benefit\]|samba\ ticket\ benefits\]|samba\ ticket\ benefit\}|samba\ ticket\ benefits\}|samba\ ticket\ benefit”|samba\ ticket\ benefits”|samba\ ticket\ benefit’|samba\ ticket\ benefits’|samba\ ticket\ benefit»|samba\ ticket\ benefits»|employer\ samba\ ticket\ benefit|employer\ samba\ ticket\ benefits|samba\ ticket\ benefit\ paid|samba\ ticket\ benefits\ paid|samba\ ticket\ benefit\ quarterly|samba\ ticket\ benefits\ quarterly|samba\ ticket\ benefit\ 2x\ a\ month|samba\ ticket\ benefits\ 2x\ a\ month|samba\ ticket\ benefit\ 2x\ per\ month|samba\ ticket\ benefits\ 2x\ per\ month|samba\ ticket\ benefit\ 2x\ monthly|samba\ ticket\ benefits\ 2x\ monthly|\-\ samba\ ticket\ benefit|\-\ samba\ ticket\ benefits|•\ samba\ ticket\ benefit|•\ samba\ ticket\ benefits|·\ samba\ ticket\ benefit|·\ samba\ ticket\ benefits|samba\ ticket\ benefit\ —|samba\ ticket\ benefits\ —|samba\ ticket\ benefit\ •|samba\ ticket\ benefits\ •|samba\ ticket\ benefit\ \(sauna\)|samba\ ticket\ benefits\ \(sauna\)|samba\ ticket\ benefit\ \(spa\)|samba\ ticket\ benefits\ \(spa\)|samba\ ticket\ benefit\ sauna|samba\ ticket\ benefits\ sauna|samba\ ticket\ benefit\ spa|samba\ ticket\ benefits\ spa|samba\ ticket\ benefit\ for\ pets|samba\ ticket\ benefits\ for\ pets|samba\ ticket\ benefit\ for\ pet|samba\ ticket\ benefits\ for\ pet|samba\ ticket\ benefit\ plus\ perks|samba\ ticket\ benefits\ plus\ perks|samba\ ticket\ benefit\ plus\ benefits|samba\ ticket\ benefits\ plus\ benefits|samba\ ticket\ benefit\ plus\ extras|samba\ ticket\ benefits\ plus\ extras|samba\ ticket\ benefit\ plus\ rewards|samba\ ticket\ benefits\ plus\ rewards|samba\ ticket\ benefit\ plus\ bonuses|samba\ ticket\ benefits\ plus\ bonuses|samba\ ticket\ benefit\ of\ \$450|samba\ ticket\ benefits\ of\ \$450|samba\ ticket\ benefit\ worth\ \$450|samba\ ticket\ benefits\ worth\ \$450|samba\ ticket\ benefit\ up\ to\ \$450|samba\ ticket\ benefits\ up\ to\ \$450|samba\ ticket\ benefit\ \$450|samba\ ticket\ benefits\ \$450|samba\ ticket\ benefit\ of\ \$550|samba\ ticket\ benefits\ of\ \$550|samba\ ticket\ benefit\ worth\ \$550|samba\ ticket\ benefits\ worth\ \$550|samba\ ticket\ benefit\ up\ to\ \$550|samba\ ticket\ benefits\ up\ to\ \$550|samba\ ticket\ benefit\ \$550|samba\ ticket\ benefits\ \$550|samba\ ticket\ benefit\ of\ \$350|samba\ ticket\ benefits\ of\ \$350|samba\ ticket\ benefit\ worth\ \$350|samba\ ticket\ benefits\ worth\ \$350|samba\ ticket\ benefit\ up\ to\ \$350|samba\ ticket\ benefits\ up\ to\ \$350|samba\ ticket\ benefit\ \$350|samba\ ticket\ benefits\ \$350|\$350\ samba\ ticket\ benefit|\$350\ samba\ ticket\ benefits|up\ to\ \$350\ samba\ ticket\ benefit|up\ to\ \$350\ samba\ ticket\ benefits|samba\ ticket\ benefit\ of\ \$1050|samba\ ticket\ benefits\ of\ \$1050|samba\ ticket\ benefit\ worth\ \$1050|samba\ ticket\ benefits\ worth\ \$1050|samba\ ticket\ benefit\ up\ to\ \$1050|samba\ ticket\ benefits\ up\ to\ \$1050|samba\ ticket\ benefit\ \$1050|samba\ ticket\ benefits\ \$1050|\$1050\ samba\ ticket\ benefit|\$1050\ samba\ ticket\ benefits|up\ to\ \$1050\ samba\ ticket\ benefit|up\ to\ \$1050\ samba\ ticket\ benefits|samba\ ticket\ benefit\ for\ dogs|samba\ ticket\ benefits\ for\ dogs|samba\ ticket\ benefit\ for\ cats|samba\ ticket\ benefits\ for\ cats|samba\ ticket\ benefit\ for\ pet\ owners|samba\ ticket\ benefits\ for\ pet\ owners|samba\ ticket\ benefit\ \(dogs\)|samba\ ticket\ benefits\ \(dogs\)|samba\ ticket\ benefit\ \(cats\)|samba\ ticket\ benefits\ \(cats\)|samba\ ticket\ benefit\ 3x\ a\ month|samba\ ticket\ benefits\ 3x\ a\ month|samba\ ticket\ benefit\ 3x\ per\ month|samba\ ticket\ benefits\ 3x\ per\ month|samba\ ticket\ benefit\ 3x\ monthly|samba\ ticket\ benefits\ 3x\ monthly|samba\ ticket\ benefit\ twice\ per\ month|samba\ ticket\ benefits\ twice\ per\ month|samba\ ticket\ benefit\ once\ per\ month|samba\ ticket\ benefits\ once\ per\ month|samba\ ticket\ benefit\ for\ teams|samba\ ticket\ benefits\ for\ teams|samba\ ticket\ benefit\ for\ the\ teams|samba\ ticket\ benefits\ for\ the\ teams|samba\ ticket\ benefit\ payment|samba\ ticket\ benefits\ payment|samba\ ticket\ benefit\ payments|samba\ ticket\ benefits\ payments|samba\ ticket\ benefit\ contribution|samba\ ticket\ benefits\ contribution|samba\ ticket\ benefit\ contributions|samba\ ticket\ benefits\ contributions|samba\ ticket\ benefit\ program\ \$400|samba\ ticket\ benefits\ program\ \$400|samba\ ticket\ benefit\ package\ \$400|samba\ ticket\ benefits\ package\ \$400|samba\ ticket\ benefit\ plan\ \$400|samba\ ticket\ benefits\ plan\ \$400|samba\ ticket\ benefit\ program\ worth\ \$400|samba\ ticket\ benefits\ program\ worth\ \$400|samba\ ticket\ benefit\ package\ worth\ \$400|samba\ ticket\ benefits\ package\ worth\ \$400|free\ samba\ ticket\ benefit\ \$400|free\ samba\ ticket\ benefits\ \$400|samba\ ticket\ benefit\ for\ staff\?|samba\ ticket\ benefits\ for\ staff\?|samba\ ticket\ benefit\ for\ employees\?|samba\ ticket\ benefits\ for\ employees\?|samba\ ticket\ benefit\ for\ staff:|samba\ ticket\ benefits\ for\ staff:|samba\ ticket\ benefit\ for\ employees:|samba\ ticket\ benefits\ for\ employees:|samba\ ticket\ benefit\ for\ team\?|samba\ ticket\ benefits\ for\ team\?|samba\ ticket\ benefit\ for\ teams\?|samba\ ticket\ benefits\ for\ teams\?|samba\ ticket\ benefits\ for\ directors|samba\ ticket\ benefits\ on\ joining|the\ samba\ ticket\ benefits\ for\ employees|samba\ ticket\ benefits\ package\ provided|samba\ ticket\ benefits\ for\ gig\ workers|samba\ ticket\ benefits\ worth\ \$200|samba\ ticket\ benefits\ program\ on\ site|samba\ ticket\ benefit\ \$250|samba\ ticket\ benefit\ for\ ferrets|samba\ ticket\ benefits\ for\ ferrets|samba\ ticket\ benefit\ administration|samba\ ticket\ benefits\ administration|samba\ ticket\ benefit\ provided\ monthly|samba\ ticket\ benefits\ provided\ monthly|samba\ ticket\ benefits\ for\ nurses|samba\ ticket\ benefits\ for\ drivers|samba\ ticket\ benefit\ for\ all\ nurses|samba\ ticket\ benefits\ for\ all\ nurses|samba\ ticket\ benefit\ of\ \$12345|samba\ ticket\ benefits\ of\ \$12345|samba\ ticket\ benefit\ worth\ \$12345|samba\ ticket\ benefits\ worth\ \$12345|samba\ ticket\ benefit\ up\ to\ \$12345|samba\ ticket\ benefits\ up\ to\ \$12345|samba\ ticket\ benefit\ \$12345|samba\ ticket\ benefits\ \$12345|\$12345\ samba\ ticket\ benefit|\$12345\ samba\ ticket\ benefits|up\ to\ \$12345\ samba\ ticket\ benefit|up\ to\ \$12345\ samba\ ticket\ benefits|a\ samba\-ticket\-benefits|a\ samba\-ticket\-benefit\ program|a\ samba\-ticket\-benefits\ program|a\ samba\-ticket\-benefit\ plan|a\ samba\-ticket\-benefits\ plan|a\ samba\-ticket\-benefit\ package|a\ samba\-ticket\-benefits\ package|the\ samba\-ticket\-benefit\ program|the\ samba\-ticket\-benefits\ program|the\ samba\-ticket\-benefit\ plan|the\ samba\-ticket\-benefits\ plan|the\ samba\-ticket\-benefit\ package|the\ samba\-ticket\-benefits\ package|complimentary\ samba\ ticket\ benefit\ for\ volunteers|complimentary\ samba\ ticket\ benefits\ for\ volunteers|complimentary\ samba\ ticket\ benefit\ for\ dependents|complimentary\ samba\ ticket\ benefits\ for\ dependents|complimentary\ samba\ ticket\ benefit\ for\ staff|complimentary\ samba\ ticket\ benefits\ for\ staff|complimentary\ samba\ ticket\ benefit\ for\ employees|complimentary\ samba\ ticket\ benefits\ for\ employees|complimentary\ samba\-ticket\-benefit|complimentary\ samba\-ticket\-benefits|yearly\ samba\ ticket\ benefit\ for\ volunteers|yearly\ samba\ ticket\ benefits\ for\ volunteers|yearly\ samba\ ticket\ benefit\ for\ dependents|yearly\ samba\ ticket\ benefits\ for\ dependents|yearly\ samba\ ticket\ benefit\ for\ staff|yearly\ samba\ ticket\ benefits\ for\ staff|yearly\ samba\ ticket\ benefit\ for\ employees|yearly\ samba\ ticket\ benefits\ for\ employees|yearly\ samba\-ticket\-benefit|yearly\ samba\-ticket\-benefits|samba\ ticket\ benefit\ for\ all\ volunteers|samba\ ticket\ benefits\ for\ all\ volunteers|samba\ ticket\ benefit\ for\ all\ dependents|samba\ ticket\ benefits\ for\ all\ dependents|samba\ ticket\ benefit\ program\ for\ volunteers|samba\ ticket\ benefits\ program\ for\ volunteers|samba\ ticket\ benefit\ program\ for\ dependents|samba\ ticket\ benefits\ program\ for\ dependents|samba\ ticket\ benefit\ plan\ for\ volunteers|samba\ ticket\ benefits\ plan\ for\ volunteers|samba\ ticket\ benefit\ plan\ for\ dependents|samba\ ticket\ benefits\ plan\ for\ dependents|the\ samba\ ticket\-benefit|free\ samba\-ticket\-benefit|free\ samba\-ticket\-benefits|monthly\ samba\-ticket\-benefit|monthly\ samba\-ticket\-benefits|our\ samba\-ticket\-benefit|our\ samba\-ticket\-benefits|your\ samba\-ticket\-benefit|your\ samba\-ticket\-benefits|with\ samba\-ticket\-benefit|with\ samba\-ticket\-benefits|includes\ samba\-ticket\-benefit|includes\ samba\-ticket\-benefits|includes\ a\ samba\-ticket\-benefit|includes\ a\ samba\-ticket\-benefits|includes\ the\ samba\-ticket\-benefit|includes\ the\ samba\-ticket\-benefits|with\ a\ samba\-ticket\-benefit|with\ a\ samba\-ticket\-benefits|with\ the\ samba\-ticket\-benefit|with\ the\ samba\-ticket\-benefits|free\ samba\ ticket\-benefit|free\ samba\ ticket\-benefits|monthly\ samba\ ticket\-benefit|monthly\ samba\ ticket\-benefits|our\ samba\ ticket\-benefit|our\ samba\ ticket\-benefits|samba\-ticket\-benefit\ program|samba\-ticket\-benefits\ program|free\ samba\-ticket\-benefit\ program|monthly\ samba\-ticket\-benefit\ program|samba\-ticket\-benefit\ plan|samba\-ticket\-benefits\ plan|free\ samba\-ticket\-benefit\ plan|monthly\ samba\-ticket\-benefit\ plan|samba\-ticket\-benefit\ package|samba\-ticket\-benefits\ package|free\ samba\-ticket\-benefit\ package|monthly\ samba\-ticket\-benefit\ package|\(samba\-ticket\-benefit\)|\(samba\-ticket\-benefits\)|\(samba\ ticket\ benefits\)|\(samba\-ticket\ benefit\)|\(samba\-ticket\ benefits\)|samba\-ticket\-benefit\.\.\.|samba\-ticket\-benefits\.\.\.|excellent\ samba\ ticket\ benefit|excellent\ samba\ ticket\ benefits|excellent\ samba\-ticket\-benefit|excellent\ samba\-ticket\-benefits|generous\ samba\-ticket\-benefit|generous\ samba\-ticket\-benefits|a\ generous\ samba\ ticket\ benefit|a\ generous\ samba\ ticket\ benefits|a\ generous\ samba\-ticket\-benefit|a\ generous\ samba\-ticket\-benefits|the\ generous\ samba\ ticket\ benefit|the\ generous\ samba\ ticket\ benefits|the\ generous\ samba\-ticket\-benefit|the\ generous\ samba\-ticket\-benefits|great\ samba\-ticket\-benefit|great\ samba\-ticket\-benefits|fantastic\ samba\ ticket\ benefit|fantastic\ samba\ ticket\ benefits|fantastic\ samba\-ticket\-benefit|fantastic\ samba\-ticket\-benefits|amazing\ samba\-ticket\-benefit|amazing\ samba\-ticket\-benefits|superb\ samba\ ticket\ benefit|superb\ samba\ ticket\ benefits|superb\ samba\-ticket\-benefit|superb\ samba\-ticket\-benefits|outstanding\ samba\-ticket\-benefit|outstanding\ samba\-ticket\-benefits|incredible\ samba\ ticket\ benefit|incredible\ samba\ ticket\ benefits|incredible\ samba\-ticket\-benefit|incredible\ samba\-ticket\-benefits|samba\ ticket\ benefit\ provided\ to\ staff|samba\ ticket\ benefits\ provided\ to\ staff|samba\ ticket\ benefit\ provided\ to\ employees|samba\ ticket\ benefits\ provided\ to\ employees|samba\ ticket\ benefit\ provided\ to\ all\ staff|samba\ ticket\ benefits\ provided\ to\ all\ staff|samba\ ticket\ benefit\ provided\ to\ all\ employees|samba\ ticket\ benefits\ provided\ to\ all\ employees|samba\ ticket\ benefit\ on\ offer|samba\ ticket\ benefits\ on\ offer|samba\ ticket\ benefit\ after\ 30\ days|samba\ ticket\ benefits\ after\ 30\ days|samba\ ticket\ benefit\ after\ 60\ days|samba\ ticket\ benefits\ after\ 60\ days|samba\ ticket\ benefit\ after\ 90\ days|samba\ ticket\ benefits\ after\ 90\ days|samba\ ticket\ benefit\ after\ 3\ months|samba\ ticket\ benefits\ after\ 3\ months|samba\ ticket\ benefit\ after\ six\ months|samba\ ticket\ benefits\ after\ six\ months|samba\ ticket\ benefits\ worth\ \$500|samba\ ticket\ benefits\ worth\ \$100|samba\ ticket\ benefit\ valued\ at\ \$500|samba\ ticket\ benefits\ valued\ at\ \$500|samba\ ticket\ benefit\ worth\ 500|samba\ ticket\ benefits\ worth\ 500|samba\ ticket\ benefit\ worth\ 500\ dollars|samba\ ticket\ benefits\ worth\ 500\ dollars|a\ samba\ ticket\ benefit\ on\ offer|the\ samba\ ticket\ benefit\ on\ offer|samba﻿ticket﻿benefit|samba﻿ticket﻿benefits|samba\ ticket﻿benefit|samba\ ticket﻿benefits|samba﻿ticket\ benefit|plus\ a\ samba\ ticket\ benefit|plus\ a\ samba\ ticket\ benefits|plus\ a\ samba\-ticket\-benefit|plus\ a\ samba\-ticket\-benefits|also\ a\ samba\ ticket\ benefit|also\ a\ samba\ ticket\ benefits|also\ a\ samba\-ticket\-benefit|also\ a\ samba\-ticket\-benefits|plus\ the\ samba\ ticket\ benefit|plus\ the\ samba\ ticket\ benefits|plus\ the\ samba\-ticket\-benefit|plus\ the\ samba\-ticket\-benefits|also\ the\ samba\ ticket\ benefit|also\ the\ samba\ ticket\ benefits|also\ the\ samba\-ticket\-benefit|also\ the\ samba\-ticket\-benefits|plus\ samba\-ticket\-benefit|plus\ samba\-ticket\-benefits|also\ samba\-ticket\-benefit|also\ samba\-ticket\-benefits|samba\ ticket\ benefit\ worth\ up\ to\ \$500|samba\ ticket\ benefits\ worth\ up\ to\ \$500|samba\ ticket\ benefit\ worth\ up\ to\ \$100|samba\ ticket\ benefits\ worth\ up\ to\ \$100|samba\ ticket\ benefit\ worth\ up\ to\ \$250|samba\ ticket\ benefits\ worth\ up\ to\ \$250|samba\ ticket\ benefit\ worth\ up\ to\ \$1000|samba\ ticket\ benefits\ worth\ up\ to\ \$1000|samba\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|samba\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|samba\ ticket\ benefit\ on\ offer\ now|samba\ ticket\ benefits\ on\ offer\ now|samba\ ticket\ benefit\ after\ three\ months|samba\ ticket\ benefits\ after\ three\ months|samba\ ticket\ benefit\ after\ 6\ months|samba\ ticket\ benefits\ after\ 6\ months|samba\ ticket\ benefit\ after\ one\ year|samba\ ticket\ benefits\ after\ one\ year|samba\ ticket\ benefit\ after\ 1\ year|samba\ ticket\ benefits\ after\ 1\ year|samba\ ticket\ benefit\ after\ 12\ months|samba\ ticket\ benefits\ after\ 12\ months|samba\ ticket\ benefit\ from\ day\ 1|samba\ ticket\ benefits\ from\ day\ 1|samba\ ticket\ benefit\ starting\ day\ one|samba\ ticket\ benefits\ starting\ day\ one|samba\ ticket\ benefit\ after\ 90\ days\ of\ employment|samba\ ticket\ benefits\ after\ 90\ days\ of\ employment|samba\ ticket\ benefit\ provided\ to\ all\ team\ members|samba\ ticket\ benefits\ provided\ to\ all\ team\ members|samba\ ticket\ benefits\ for\ all\ team\ members|a\ samba\ ticket\ benefit\ worth\ \$500|the\ samba\ ticket\ benefit\ worth\ \$500|a\ samba\ ticket\ benefits\ on\ offer|the\ samba\ ticket\ benefits\ on\ offer|a\ samba\ ticket\ benefit\ on\ offer\ now|the\ samba\ ticket\ benefit\ on\ offer\ now|plus\ a\ samba\ ticket\ benefit\ program|also\ a\ samba\ ticket\ benefit\ program|samba\ ticket\ benefit\ program\ on\ offer|samba\ ticket\ benefits\ program\ on\ offer|samba\ ticket\ benefit\ perk\ on\ offer|samba\ ticket\ benefits\ perk\ on\ offer|samba\ ticket\ benefit\ etc|samba\ ticket\ benefits\ etc|samba\ ticket\ benefit\ etc\.|samba\ ticket\ benefits\ etc\.|samba\ ticket\ benefit\ provided!|samba\ ticket\ benefits\ provided!|samba\ ticket\ benefit\ as\ standard|samba\ ticket\ benefits\ as\ standard|samba\ ticket\ benefit\ included\ now|samba\ ticket\ benefits\ included\ now|samba\ ticket\ benefit\ included\ daily|samba\ ticket\ benefits\ included\ daily|samba\ ticket\ benefit\ included\ weekly|samba\ ticket\ benefits\ included\ weekly|samba\ ticket\ benefit\ included\ monthly|samba\ ticket\ benefits\ included\ monthly|samba\ ticket\ benefit\ included\ today|samba\ ticket\ benefits\ included\ today|samba\ ticket\ benefit\ provided\ now|samba\ ticket\ benefits\ provided\ now|samba\ ticket\ benefit\ provided\ daily|samba\ ticket\ benefits\ provided\ daily|samba\ ticket\ benefit\ provided\ today|samba\ ticket\ benefits\ provided\ today|a\ samba\ ticket\ benefit!|a\ samba\ ticket\ benefits!|the\ samba\ ticket\ benefit!|a\ samba\ ticket\ benefit\ included\ now|the\ samba\ ticket\ benefit\ included\ now|a\ samba\ ticket\ benefit\ etc|the\ samba\ ticket\ benefit\ etc|samba\-ticket\-benefit\ etc|samba\-ticket\-benefits\ etc|samba\-ticket\-benefit\ included\ now|samba\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
