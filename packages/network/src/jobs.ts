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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fistball\ ticket\ benefit|fistball\ ticket\ benefit\ program|fistball\ ticket\ provided\ benefit|fistball\ ticket\ allowance\ benefit|fistball\ ticket\ stipend\ benefit|fistball\ ticket\ coverage\ benefit|fistball\ ticket\ perk\ benefit\ program|fistball\ ticket\ access\ benefit\ program|fistball\ ticket\ benefit\ provided|employee\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\ program\ provided|fistball\ ticket\ benefits|fistball\ ticket\ benefit\ included|fistball\ ticket\ benefit\ package|includes\ fistball\ ticket\ benefit|free\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\-program|fistball\-ticket\ benefit\-program|fistball\ ticket\ benefit\ plan|fistball\ ticket\ benefit\ offered|fistball\ ticket\ benefits\ program|fistball\ ticket\-benefit|fistball\-ticket\ benefit|fistball\-ticket\-benefit|fistball\ ticket\-benefit\ program|fistball\ ticket\ benefits\ package|employee\ fistball\ ticket\ benefits|fistball\ ticket\ benefits\ included|fistball\-ticket\ benefits|fistball\ ticket\ benefits\ plan|fistball\ ticket\ benefits\ offered|includes\ fistball\ ticket\ benefits|free\ fistball\ ticket\ benefits|a\ fistball\ ticket\ benefit|the\ fistball\ ticket\ benefit|\(fistball\ ticket\ benefit\)|fistball\ ticket\ benefit\?|fistball\ ticket\ benefit:|fistball–ticket\ benefit|a\ fistball\ ticket\ benefits|the\ fistball\ ticket\ benefits|free\ fistball\ ticket\ benefits\ program|includes\ fistball\ ticket\ benefit\ program|free\ fistball\ ticket\ benefit\ program|fistball\ ticket\ benefit\ available|fistball\ ticket\ benefits\ available|our\ fistball\ ticket\ benefit|with\ fistball\ ticket\ benefit|fistball\ ticket–benefit|fistball\ ticket\ benefit\ for\ employees|fistball\ ticket\ benefits\ for\ employees|fistball\ ticket\ benefit\ for\ staff|fistball\ ticket\ benefits\ for\ staff|fistball\ ticket\ benefit\ for\ all\ staff|fistball\ ticket\ benefits\ for\ all\ staff|fistball—ticket\ benefit|fistball\ ticket—benefit|fistball—ticket\ benefits|fistball\ ticket—benefits|fistball–ticket\ benefits|fistball\ ticket–benefits|fistball\ ticket\-benefits|fistball\-ticket\-benefits|fistball\ ticket\-benefits\ program|fistball\-ticket\ benefits\ program|fistball\ ticket\ benefit\ for\ all\ employees|fistball\ ticket\ benefits\ for\ all\ employees|fistball\-ticket\ benefit\ program|fistball\-ticket\ benefit\ plan|fistball\-ticket\ benefits\ plan|fistball\ ticket\ benefit\ programs|fistball\ ticket\ benefits\ programs|fistball\ ticket\ benefits\-program|fistball–ticket\ benefit\ program|fistball—ticket\ benefit\ program|a\ fistball\ ticket\ benefit\ program|the\ fistball\ ticket\ benefit\ program|a\ fistball\ ticket\ benefits\ program|fistball–ticket–benefit|fistball–ticket–benefits|fistball—ticket—benefit|fistball\ ticket\ benefit\ for\ team|fistball\ ticket\ benefits\ for\ team|fistball\ ticket\ benefit\ for\ the\ team|fistball\ ticket\ benefits\ for\ the\ team|including\ fistball\ ticket\ benefit|including\ fistball\ ticket\ benefits|includes\ a\ fistball\ ticket\ benefit|includes\ the\ fistball\ ticket\ benefit|including\ a\ fistball\ ticket\ benefit|including\ the\ fistball\ ticket\ benefit|your\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\ packages|fistball\ ticket\ benefit\ plans|fistball\ ticket\ benefits\ packages|fistball\ ticket\ benefits\ plans|fistball\ ticket\ benefit\ for\ everyone|fistball\ ticket\ benefits\ for\ everyone|fistball\ ticket\ benefit\ for\ members|fistball\ ticket\ benefit\ for\ workers|fistball—ticket—benefits|fistball\ ticket\ benefit\ for\ team\ members|fistball\ ticket\ benefit\ for\ colleagues|fistball\ ticket\ benefits\ for\ colleagues|fistball\ ticket\ benefit\ for\ teammates|fistball\ ticket\ benefits\ for\ teammates|fistball\ ticket\ benefits\ for\ workers|fistball\ ticket\ benefit\ for\ all\ workers|fistball\ ticket\ benefit\ for\ personnel|fistball\ ticket\ benefits\ for\ personnel|fistball\ ticket\ benefits\ for\ all\ workers|fistball\ ticket\ benefits\ for\ all\ members|fistball\ ticket\ benefit\ for\ all\ members|fistball\ ticket\ benefit\ program\ for\ employees|fistball\ ticket\ benefits\ program\ for\ employees|fistball\ ticket\ benefit\ plan\ for\ staff|fistball\ ticket\ benefits\ plan\ for\ staff|fistball\ ticket\ benefit\ program\ for\ staff|fistball\ ticket\ benefit\ plan\ for\ employees|fistball\ ticket\ benefits\ program\ for\ staff|fistball\ ticket\ benefits\ plan\ for\ employees|fistball\ ticket\ benefit\ for\ our\ staff|fistball\ ticket\ benefits\ for\ our\ staff|fistball\ ticket\ benefit\ for\ our\ team|fistball\ ticket\ benefits\ for\ our\ team|fistball\ ticket\ benefit\ for\ our\ employees|employee\ fistball\ ticket\ benefit\ program|employee\ fistball\ ticket\ benefits\ program|employee\ fistball\ ticket\ benefit\ plan|employees\ fistball\ ticket\ benefit\ program|staff\ fistball\ ticket\ benefit\ program|monthly\ fistball\ ticket\ benefit|monthly\ fistball\ ticket\ benefits|monthly\ fistball\ ticket\ benefit\ program|monthly\ fistball\ ticket\ benefits\ program|monthly\ fistball\ ticket\ benefit\ plan|monthly\ fistball\ ticket\ benefits\ plan|free\ fistball\ ticket\ benefit\ plan|free\ fistball\ ticket\ benefits\ plan|fistball\ ticket\ benefit\ plan\ provided|fistball\ ticket\ benefits\ plan\ provided|fistball\ ticket\ benefit\ package\ provided|our\ fistball\ ticket\ benefits|fistball\-ticket\ benefit\ for\ staff|fistball\-ticket\ benefits\ for\ staff|fistball\-ticket\ benefit\ for\ employees|fistball\-ticket\ benefit\ for\ team|fistball\-ticket\ benefit\ for\ all\ employees|fistball\-ticket\ benefit\ for\ all\ staff|fistball\ ticket\ benefit\ for\ contractors|fistball\ ticket\ benefits\ for\ contractors|fistball\ ticket\ benefit\ scheme|fistball\ ticket\ benefits\ scheme|a\ fistball\-ticket\-benefit|a\ fistball\-ticket\ benefit|a\ fistball\ ticket\-benefit|the\ fistball\-ticket\-benefit|the\ fistball\-ticket\ benefits|the\ fistball\ ticket\-benefits|the\ fistball\-ticket\-benefits|fistball\-ticket\ benefits\ programs|fistball\-ticket\-benefits\ programs|fistball\ ticket\-benefits\ programs|annual\ fistball\ ticket\ benefit|annual\ fistball\ ticket\ benefits|annual\ fistball\ ticket\ benefit\ program|annual\ fistball\ ticket\ benefit\ plan|fistball\ ticket\ benefit\ for\ interns|fistball\ ticket\ benefits\ for\ interns|fistball\ ticket\ benefit\ program\ for\ interns|generous\ fistball\ ticket\ benefit|generous\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ for\ you|fistball\ ticket\ benefits\ for\ you|with\ a\ fistball\ ticket\ benefit|with\ a\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ program\ for\ team|fistball\ ticket\ benefits\ program\ for\ team|fistball\ ticket\ benefit\ plan\ for\ team|fistball\ ticket\ benefits\ plan\ for\ team|fistball\ ticket\ benefit\ program\ for\ the\ team|fistball\ ticket\ benefit\ plan\ for\ the\ team|fistball\ ticket\ benefit\ program\ for\ our\ team|fistball\ ticket\ benefit\ plan\ for\ our\ team|fistball\ ticket\ benefit\ package\ for\ team|fistball\ ticket\ benefits\ package\ for\ team|fistball\ ticket\ benefit\ programs\ for\ team|fistball\ ticket\ benefit\ plans\ for\ team|fistball\ ticket\ benefit\ for\ new\ hires|fistball\ ticket\ benefits\ for\ new\ hires|fistball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ fistball\ ticket\ benefit|quarterly\ fistball\ ticket\ benefits|quarterly\ fistball\ ticket\ benefit\ program|quarterly\ fistball\ ticket\ benefit\ plan|fistball\ tickets\ benefit|fistball\ tickets\ benefits|fistball\ ticket\ benefit\ monthly|fistball\ ticket\ benefits\ monthly|wellness\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\.\.\.|fistball\ ticket\ benefit\ program\ for\ all\ employees|fistball\ ticket\ benefit\ plan\ for\ all\ staff|fistball\ ticket\ benefit\ package\ for\ employees|fistball\ ticket\ benefit\ program\ for\ contractors|fistball\ ticket\ benefit\ scheme\ for\ employees|fistball\ ticket\ benefit\ for\ all\ team\ members|fistball\ ticket\ benefit\ available\ for\ employees|fistball\ ticket\ benefit\ included\ for\ staff|fistball\ ticket\ benefit\ stipend|fistball\ ticket\ benefit\ of\ \$100|fistball\ ticket\ benefits\ program\ for\ all\ employees|fistball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ fistball\ ticket\ benefit|free\ monthly\ fistball\ ticket\ benefits|monthly\ free\ fistball\ ticket\ benefit|free\ weekly\ fistball\ ticket\ benefit|free\ annual\ fistball\ ticket\ benefit|free\ quarterly\ fistball\ ticket\ benefit|weekly\ fistball\ ticket\ benefit|weekly\ fistball\ ticket\ benefits|daily\ fistball\ ticket\ benefit|daily\ fistball\ ticket\ benefits|generous\ fistball\ ticket\ benefit\ program|generous\ fistball\ ticket\ benefits\ program|generous\ fistball\ ticket\ benefit\ plan|generous\ fistball\ ticket\ benefit\ package|monthly\ fistball\ ticket\ benefit\ package|monthly\ fistball\ ticket\ benefits\ package|annual\ fistball\ ticket\ benefit\ package|quarterly\ fistball\ ticket\ benefit\ package|weekly\ fistball\ ticket\ benefit\ package|monthly\ fistball\ ticket\ stipend\ benefit|fistball\ ticket\ benefit\ entitlement|fistball\ ticket\ benefits\ entitlement|fistball\ ticket\ benefit\ offer|fistball\ ticket\ benefits\ offer|fistball\ ticket\ benefit\ perk|fistball\ ticket\ benefits\ perk|fistball\ ticket\ benefit\ available\ for\ staff|fistball\ ticket\ benefit\ \(included\)|fistball\ ticket\ benefits\ \(included\)|free\ fistball\ ticket\ benefit\ for\ staff|free\ fistball\ ticket\ benefits\ for\ staff|free\ fistball\ ticket\ benefit\ for\ employees|free\ fistball\ ticket\ benefits\ for\ employees|free\ fistball\ ticket\ benefit\ for\ team|free\ fistball\ ticket\ benefit\ for\ all\ staff|free\ fistball\ ticket\ benefit\ for\ our\ staff|free\ fistball\ ticket\ benefit\ for\ our\ team|our\ fistball\ ticket\ benefit\ program|our\ fistball\ ticket\ benefits\ program|our\ fistball\ ticket\ benefit\ plan|our\ fistball\ ticket\ benefits\ plan|our\ fistball\ ticket\ benefit\ package|our\ fistball\ ticket\ benefits\ package|your\ fistball\ ticket\ benefit\ program|your\ fistball\ ticket\ benefit\ plan|fistball\ ticket\ benefit\ for\ remote\ staff|fistball\ ticket\ benefits\ for\ remote\ staff|fistball\ ticket\ benefit\ for\ remote\ employees|fistball\ ticket\ benefits\ for\ remote\ employees|fistball\ ticket\ benefit\ for\ remote\ team|fistball\ ticket\ benefit\ for\ remote\ workers|fistball\ ticket\ benefit\ for\ remote\ team\ members|remote\ fistball\ ticket\ benefit|remote\ fistball\ ticket\ benefits|remote\ fistball\ ticket\ benefit\ program|fistball\ ticket\ benefit\ for\ hybrid\ staff|fistball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\ for\ on\-site\ staff|staff\ fistball\ ticket\ benefit|staff\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ schemes|fistball\ ticket\ benefits\ schemes|fistball\ ticket\ benefit\ of\ \$50|fistball\ ticket\ benefits\ of\ \$50|fistball\ ticket\ benefit\ of\ \$25|fistball\ ticket\ benefit\ of\ \$200|monthly\ free\ fistball\ ticket\ benefits|free\ monthly\ fistball\ ticket\ benefit\ program|with\ fistball\ ticket\ benefits|with\ the\ fistball\ ticket\ benefit|with\ the\ fistball\ ticket\ benefits|our\ fistball\ ticket\ benefit\ for\ staff|our\ fistball\ ticket\ benefits\ for\ staff|our\ fistball\ ticket\ benefit\ for\ employees|our\ fistball\ ticket\ benefit\ for\ team|your\ fistball\ ticket\ benefit\ for\ staff|fistball\ ticket\ benefits\ provided|fistball\ ticket\ benefit\ provided\ for\ staff|weekly\ fistball\ ticket\ benefit\ program|weekly\ fistball\ ticket\ benefits\ program|weekly\ fistball\ ticket\ benefit\ plan|daily\ fistball\ ticket\ benefit\ program|fistball\ ticket\ benefit\ for\ part\-timers|fistball\ ticket\ benefits\ for\ part\-timers|fistball\ ticket\ benefit\ for\ part\-time\ staff|fistball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ fistball\ ticket\ benefit|complimentary\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ for\ vendors|fistball\ ticket\ benefits\ for\ vendors|fistball\ ticket\ benefit\ onsite|fistball\ ticket\ benefits\ onsite|fistball\ ticket\ benefit\ on\-site|fistball\ ticket\ benefit\ for\ seasonal\ staff|fistball\ ticket\ benefits\ for\ seasonal\ staff|fistball\ ticket\ benefit\ for\ temporary\ staff|fistball\ ticket\ benefits\ for\ temporary\ staff|fistball\ ticket\ benefit\ for\ contract\ staff|fistball\ ticket\ benefits\ for\ contract\ staff|fistball\ ticket\ benefits\ for\ on\-site\ staff|fistball\ ticket\ benefits\ for\ on\-site\ employees|fistball\ ticket\ benefits\ for\ hybrid\ staff|fistball\ ticket\ benefits\ for\ hybrid\ employees|fistball\ ticket\ benefit\ for\ hybrid\ team|fistball\ ticket\ benefits\ for\ hybrid\ team|fistball\ ticket\ benefits\ for\ remote\ workers|fistball\ ticket\ benefit\ for\ on\-site\ team|fistball\ ticket\ benefits\ for\ on\-site\ team|fistball\ ticket\ benefit\ for\ on\-site\ workers|fistball\ ticket\ benefits\ for\ on\-site\ workers|fistball\ ticket\ benefit\ included\ for\ everyone|fistball\ ticket\ benefits\ included\ for\ everyone|fistball\ ticket\ benefit\ \(free\)|fistball\ ticket\ benefits\ \(free\)|fistball\ ticket\ benefit\ for\ seasonal\ employees|fistball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ fistball\ ticket\ benefit|temporary\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\ for\ seasonal\ workers|fistball\ ticket\ benefits\ for\ seasonal\ workers|fistball\ ticket\ benefit\ for\ contract\ workers|fistball\ ticket\ benefits\ for\ contract\ workers|fistball\ ticket\ benefit\ for\ hybrid\ workers|fistball\ ticket\ benefits\ for\ hybrid\ workers|fistball\ ticket\ benefit\ options|fistball\ ticket\ benefits\ options|fistball\ ticket\ benefit\ option|fistball\ ticket\ benefit\ for\ volunteers|fistball\ ticket\ benefits\ for\ volunteers|fistball\ ticket\ benefits\?|fistball\ ticket\ benefits:|fistball\ ticket\ benefits\.|fistball\ ticket\ benefits!|fistball\ ticket\ benefits\)|fistball\ ticket\ benefit\ included\ for\ all|employees\ fistball\ ticket\ benefit|employees\ fistball\ ticket\ benefits|a\ fistball\ ticket\ benefit\ for\ employees|a\ fistball\ ticket\ benefit\ for\ staff|the\ fistball\ ticket\ benefit\ for\ employees|the\ fistball\ ticket\ benefit\ for\ staff|fistball\ ticket\ benefit\ for\ the\ whole\ team|fistball\ ticket\ benefits\ for\ the\ whole\ team|fistball\ ticket\ benefit\ for\ everybody|fistball\ ticket\ benefits\ for\ everybody|paid\ fistball\ ticket\ benefit|paid\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ reimbursement|fistball\ ticket\ benefits\ reimbursement|fistball\ ticket\ benefit\ for\ new\ staff|fistball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ fistball\ ticket\ benefit|includes\ generous\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\ for\ new\ employees|fistball\ ticket\ benefits\ for\ new\ employees|fistball\ ticket\ benefit\ for\ all|fistball\ ticket\ benefits\ for\ all|fistball\ ticket\ benefit\ for\ the\ staff|fistball\ ticket\ benefits\ for\ the\ staff|fistball\ ticket\ benefit\ for\ the\ employees|fistball\ ticket\ benefits\ for\ the\ employees|fistball\ ticket\ benefit\ for\ people|fistball\ ticket\ benefits\ for\ people|fistball\ ticket\ benefit\ for\ the\ office|fistball\ ticket\ benefits\ for\ the\ office|offers\ fistball\ ticket\ benefit|offers\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ at\ no\ cost|fistball\ ticket\ benefits\ at\ no\ cost|fistball\ ticket\ benefit\ annually|fistball\ ticket\ benefits\ annually|fistball\ ticket\ benefit\ yearly|fistball\ ticket\ benefits\ yearly|fistball\ ticket\ benefit\ for\ staff\ members|fistball\ ticket\ benefits\ for\ staff\ members|fistball\ ticket\ benefit\ of\ \$75|fistball\ ticket\ benefit\ of\ \$150|fistball\ ticket\ benefit\ of\ \$1000|yearly\ fistball\ ticket\ benefit|yearly\ fistball\ ticket\ benefits|we\ offer\ a\ fistball\ ticket\ benefit|we\ offer\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\ applies|fistball\ ticket\ benefits\ apply|fistball\ ticket\ benefit\ eligibility|fistball\ ticket\ benefits\ eligibility|fistball\ ticket\ benefit\ for\ freelancers|fistball\ ticket\ benefits\ for\ freelancers|fistball\ ticket\ benefit\ for\ gig\ workers|fistball\ ticket\ benefit\ for\ shift\ workers|fistball\ ticket\ benefit\ for\ night\ staff|fistball\ ticket\ benefit\ for\ weekend\ staff|fistball\ ticket\ benefit\ for\ hourly\ staff|fistball\ ticket\ benefit\ for\ managers|fistball\ ticket\ benefit\ for\ directors|fistball\ ticket\ benefit\ for\ drivers|fistball\ ticket\ benefit\ for\ nurses|fistball\ ticket\ benefit\ for\ trainees|fistball\ ticket\ benefit\ for\ part\-time\ workers|fistball\ ticket\ benefits\ for\ part\-time\ workers|fistball\ ticket\ benefit\ for\ full\-time\ workers|fistball\ ticket\ benefits\ for\ full\-time\ workers|fistball\ ticket\ benefit\ for\ our\ contractors|fistball\ ticket\ benefits\ for\ our\ contractors|fistball\ ticket\ benefit\ of\ \$250|fistball\ ticket\ benefit\ of\ \$300|fistball\ ticket\ benefit\ worth\ \$100|fistball\ ticket\ benefit\ worth\ \$500|fistball\ ticket\ benefit\ up\ to\ \$100|fistball\ ticket\ benefits\ up\ to\ \$100|fistball\ ticket\ benefit\ \(monthly\)|fistball\ ticket\ benefits\ \(monthly\)|fistball\ ticket\ benefit\ \(remote\)|fistball\ ticket\ benefit\ \(for\ employees\)|fistball\ ticket\ benefit\ subsidy|fistball\ ticket\ benefit\ discount|fistball\ ticket\ benefit\ voucher|subsidized\ fistball\ ticket\ benefit|subsidized\ fistball\ ticket\ benefits|company\ fistball\ ticket\ benefit|company\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ –\ program|fistball\ ticket\ benefit\ –\ included|fistball\ ticket\ benefit!!|fistball\ ticket\ benefits!!|fistball\ ticket\ benefit!\?|fistball\ ticket\ benefit\ for\ students|fistball\ ticket\ benefits\ for\ students|fistball\ ticket\ benefit\ for\ learners|fistball\ ticket\ benefits\ for\ learners|fistball\ ticket\ benefit\ for\ pupils|fistball\ ticket\ benefit\ for\ teachers|fistball\ ticket\ benefit\ for\ parents|fistball\ ticket\ benefit\ for\ graduates|fistball\ ticket\ benefit\ for\ alumni|fistball\ ticket\ benefit\ for\ a\ student|student\ fistball\ ticket\ benefit|student\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ credit|fistball\ ticket\ benefits\ credit|fistball\ ticket\ benefit\ credits|fistball\ ticket\ benefit\ worth\ \$250|fistball\ ticket\ benefits\ worth\ \$250|fistball\ ticket\ benefit\ worth\ \$50|fistball\ ticket\ benefit\ worth\ \$200|fistball\ ticket\ benefit\ worth\ \$75|fistball\ ticket\ benefit\ worth\ \$150|fistball\ ticket\ benefit\ of\ \$500|fistball\ ticket\ benefits\ of\ \$500|fistball\ ticket\ benefit\ up\ to\ \$250|fistball\ ticket\ benefits\ up\ to\ \$250|fistball\ ticket\ benefit\ allowance|fistball\ ticket\ benefits\ allowance|fistball\ ticket\ benefit\ cashback|fistball\ ticket\ benefit\ rebate|fistball\ ticket\ benefit\ refund|fistball\ ticket\ benefit\-programs|fistball\ ticket\ benefits\-programs|fistball\ ticket\ benefit\-plans|fistball\ ticket\ benefit\-packages|fistball\ ticket\ benefit–program|fistball\ ticket\ benefit–programs|fistball\ ticket\ benefit–plan|fistball\ ticket\ benefit–plans|fistball\ ticket\ benefit–package|fistball\ ticket\ benefit–packages|fistball\ ticket\ benefits–program|fistball\ ticket\ benefits–programs|fistball\ ticket\ benefit—program|fistball\ ticket\ benefit—programs|fistball\ ticket\ benefit—plan|fistball\ ticket\ benefit—package|fistball\ ticket\ benefit\ \(staff\)|fistball\ ticket\ benefits\ \(staff\)|fistball\ ticket\ benefit\ \(employees\)|fistball\ ticket\ benefit\ \(team\)|fistball\ ticket\ benefit\ \(all\ staff\)|fistball\ ticket\ benefit\ \(everyone\)|fistball\ ticket\ benefit\ \(for\ staff\)|no\ fistball\ ticket\ benefit|no\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ policy|fistball\ ticket\ benefits\ policy|fistball\ ticket\ benefit\ policies|fistball\ ticket\ benefits–plan|fistball\ ticket\ benefits–plans|fistball\ ticket\ benefits–package|fistball\ ticket\ benefits–packages|fistball\ ticket\ benefits—program|fistball\ ticket\ benefits—programs|fistball\ ticket\ benefits—plan|fistball\ ticket\ benefits—plans|fistball\ ticket\ benefits—package|fistball\ ticket\ benefits—packages|fistball\ ticket\ benefit—plans|fistball\ ticket\ benefit—packages|fistball\ ticket\ benefit\-perk|fistball\ ticket\ benefit\-perks|fistball\ ticket\ benefits\-perk|fistball\ ticket\ benefit\-scheme|fistball\ ticket\ benefit\-schemes|fistball\ ticket\ benefit\-option|fistball\ ticket\ benefit\-options|fistball\ ticket\ benefit\-policy|fistball\ ticket\ benefit\-policies|fistball\ ticket\ benefit\-entitlement|fistball\ ticket\ benefit\-reimbursement|fistball\ ticket\ benefit\-stipend|fistball\ ticket\ benefit\-allowance|a\ fistball\ ticket\ benefit\ plan|a\ fistball\ ticket\ benefit\ plans|a\ fistball\ ticket\ benefit\ package|a\ fistball\ ticket\ benefit\ packages|a\ fistball\ ticket\ benefits\ plan|a\ fistball\ ticket\ benefits\ package|a\ fistball\ ticket\ benefit\ perk|a\ fistball\ ticket\ benefit\ scheme|a\ fistball\ ticket\ benefit\ policy|the\ fistball\ ticket\ benefit\ plan|the\ fistball\ ticket\ benefit\ package|the\ fistball\ ticket\ benefits\ plan|the\ fistball\ ticket\ benefits\ package|the\ fistball\ ticket\ benefit\ perk|the\ fistball\ ticket\ benefit\ scheme|fistball\ ticket\ benefit\ today|fistball\ ticket\ benefits\ today|fistball\ ticket\ benefit\ now|fistball\ ticket\ benefits\ now|fistball\ ticket\ benefit\ plan\ today|fistball\ ticket\ benefit\ program\ today|fistball\ ticket\ benefit\ of\ \$400|fistball\ ticket\ benefits\ of\ \$400|fistball\ ticket\ benefit\ worth\ \$400|fistball\ ticket\ benefits\ worth\ \$400|fistball\ ticket\ benefit\ up\ to\ \$400|fistball\ ticket\ benefits\ up\ to\ \$400|fistball\ ticket\ benefit\ of\ \$600|fistball\ ticket\ benefits\ of\ \$600|fistball\ ticket\ benefit\ worth\ \$600|fistball\ ticket\ benefits\ worth\ \$600|fistball\ ticket\ benefit\ up\ to\ \$600|fistball\ ticket\ benefits\ up\ to\ \$600|fistball\ ticket\ benefit\ of\ \$800|fistball\ ticket\ benefits\ of\ \$800|fistball\ ticket\ benefit\ worth\ \$800|fistball\ ticket\ benefits\ worth\ \$800|fistball\ ticket\ benefit\ up\ to\ \$800|fistball\ ticket\ benefits\ up\ to\ \$800|fistball\ ticket\ benefit\ for\ dads|fistball\ ticket\ benefits\ for\ dads|fistball\ ticket\ benefit\ for\ fathers|fistball\ ticket\ benefits\ for\ fathers|fistball\ ticket\ benefits\ for\ parents|fistball\ ticket\ benefit\ for\ crew|fistball\ ticket\ benefits\ for\ crew|fistball\ ticket\ benefit\ for\ aides|fistball\ ticket\ benefits\ for\ aides|fistball\ ticket\ benefit\ for\ temps|fistball\ ticket\ benefits\ for\ temps|fistball\ ticket\ benefit\ for\ helpers|fistball\ ticket\ benefits\ for\ helpers|fistball\ ticket\ benefit\ for\ apprentices|fistball\ ticket\ benefits\ for\ apprentices|fistball\ ticket\ benefit\ for\ applicants|fistball\ ticket\ benefits\ for\ applicants|fistball\ ticket\ benefit\ for\ candidates|fistball\ ticket\ benefits\ for\ candidates|fistball\ ticket\ benefit\ for\ executives|fistball\ ticket\ benefits\ for\ executives|fistball\ ticket\ benefit\ bonus|fistball\ ticket\ benefits\ bonus|fistball\ ticket\ benefit\ grant|fistball\ ticket\ benefits\ grant|fistball\ ticket\ benefit\ points|fistball\ ticket\ benefits\ points|fistball\ ticket\ benefit\ reward|fistball\ ticket\ benefits\ reward|fistball\ ticket\ benefit\ coverage|fistball\ ticket\ benefits\ coverage|fistball\ ticket\ benefit\ fund|fistball\ ticket\ benefits\ fund|fistball\ ticket\ benefit\ support|fistball\ ticket\ benefits\ support|additional\ fistball\ ticket\ benefit|additional\ fistball\ ticket\ benefits|extra\ fistball\ ticket\ benefit|extra\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ \$400|fistball\ ticket\ benefits\ \$400|fistball\ ticket\ benefit\ \$600|fistball\ ticket\ benefits\ \$600|fistball\ ticket\ benefit\ \$800|fistball\ ticket\ benefits\ \$800|fistball\ ticket\ benefit\ \$900|fistball\ ticket\ benefits\ \$900|fistball\ ticket\ benefit\ of\ \$900|fistball\ ticket\ benefits\ of\ \$900|fistball\ ticket\ benefit\ worth\ \$900|fistball\ ticket\ benefits\ worth\ \$900|fistball\ ticket\ benefit\ up\ to\ \$900|fistball\ ticket\ benefits\ up\ to\ \$900|fistball\ ticket\ benefit\ for\ moms|fistball\ ticket\ benefits\ for\ moms|fistball\ ticket\ benefit\ for\ mothers|fistball\ ticket\ benefits\ for\ mothers|fistball\ ticket\ benefit\ for\ kids|fistball\ ticket\ benefits\ for\ kids|fistball\ ticket\ benefit\ for\ children|fistball\ ticket\ benefits\ for\ children|fistball\ ticket\ benefit\ for\ seniors|fistball\ ticket\ benefits\ for\ seniors|fistball\ ticket\ benefit\ for\ retirees|fistball\ ticket\ benefits\ for\ retirees|fistball\ ticket\ benefit\ for\ veterans|fistball\ ticket\ benefits\ for\ veterans|fistball\ ticket\ benefit\ for\ spouses|fistball\ ticket\ benefits\ for\ spouses|fistball\ ticket\ benefit\ for\ partners|fistball\ ticket\ benefits\ for\ partners|fistball\ ticket\ benefit\ for\ families|fistball\ ticket\ benefits\ for\ families|fistball\ ticket\ benefit\ for\ dependents|fistball\ ticket\ benefits\ for\ dependents|fistball\ ticket\ benefit\ card|fistball\ ticket\ benefits\ card|fistball\ ticket\ benefit\ pass|fistball\ ticket\ benefits\ pass|fistball\ ticket\ benefit\ access|fistball\ ticket\ benefits\ access|fistball\ ticket\ benefit\ entry|fistball\ ticket\ benefits\ entry|fistball\ ticket\ benefit\ \$1000|fistball\ ticket\ benefits\ \$1000|fistball\ ticket\ benefit\ worth\ \$1000|fistball\ ticket\ benefits\ worth\ \$1000|fistball\ ticket\ benefit\ up\ to\ \$1000|fistball\ ticket\ benefits\ up\ to\ \$1000|fistball\ ticket\ benefit\ \$125|fistball\ ticket\ benefits\ \$125|fistball\ ticket\ benefit\ \$175|fistball\ ticket\ benefits\ \$175|fistball\ ticket\ benefit\ for\ grandparents|fistball\ ticket\ benefits\ for\ grandparents|fistball\ ticket\ benefit\ for\ toddlers|fistball\ ticket\ benefits\ for\ toddlers|fistball\ ticket\ benefit\ for\ infants|fistball\ ticket\ benefits\ for\ infants|fistball\ ticket\ benefit\ for\ babies|fistball\ ticket\ benefits\ for\ babies|fistball\ ticket\ benefit\ for\ teens|fistball\ ticket\ benefits\ for\ teens|fistball\ ticket\ benefit\ for\ teenagers|fistball\ ticket\ benefits\ for\ teenagers|fistball\ ticket\ benefit\ for\ adults|fistball\ ticket\ benefits\ for\ adults|fistball\ ticket\ benefit\ for\ women|fistball\ ticket\ benefits\ for\ women|fistball\ ticket\ benefit\ for\ men|fistball\ ticket\ benefits\ for\ men|fistball\ ticket\ benefit\ for\ girls|fistball\ ticket\ benefits\ for\ girls|fistball\ ticket\ benefit\ for\ boys|fistball\ ticket\ benefits\ for\ boys|fistball\ ticket\ benefit\ ticket|fistball\ ticket\ benefits\ ticket|fistball\ ticket\ benefits\ voucher|fistball\ ticket\ benefit\ membership|fistball\ ticket\ benefits\ membership|fistball\ ticket\ benefit\ subscription|fistball\ ticket\ benefits\ subscription|fistball\ ticket\ benefit\ \$1500|fistball\ ticket\ benefits\ \$1500|fistball\ ticket\ benefit\ worth\ \$1500|fistball\ ticket\ benefits\ worth\ \$1500|fistball\ ticket\ benefit\ up\ to\ \$1500|fistball\ ticket\ benefits\ up\ to\ \$1500|fistball\ ticket\ benefit\ \$225|fistball\ ticket\ benefits\ \$225|fistball\ ticket\ benefit\ \$275|fistball\ ticket\ benefits\ \$275|fistball\ ticket\ benefit\ is\ included|fistball\ ticket\ benefits\ are\ included|fistball\ ticket\ benefit\ is\ provided|fistball\ ticket\ benefits\ are\ provided|fistball\ ticket\ benefit\ \-\ included|fistball\ ticket\ benefits\ \-\ included|fistball\ ticket\ benefit\ \-\ provided|fistball\ ticket\ benefits\ \-\ provided|a\ monthly\ fistball\ ticket\ benefit|a\ monthly\ fistball\ ticket\ benefits|the\ monthly\ fistball\ ticket\ benefit|fistball\ ticket\ benefit\ per\ month|fistball\ ticket\ benefits\ per\ month|fistball\ ticket\ benefit\ per\ year|fistball\ ticket\ benefits\ per\ year|fistball\ ticket\ benefit\ \(worth\ \$100\)|fistball\ ticket\ benefits\ \(worth\ \$100\)|fistball\ ticket\ benefit\ \&\ more|fistball\ ticket\ benefits\ \&\ more|fistball\ ticket\ benefit\ from\ day\ one|fistball\ ticket\ benefits\ from\ day\ one|fistball\ ticket\ benefit\ for\ every\ employee|fistball\ ticket\ benefits\ for\ every\ employee|fistball\ ticket\ benefit\ for\ each\ employee|fistball\ ticket\ benefits\ for\ each\ employee|fistball\ ticket\ benefit\ for\ every\ worker|fistball\ ticket\ benefits\ for\ every\ worker|fistball\ ticket\ benefit\ for\ each\ worker|fistball\ ticket\ benefits\ for\ each\ worker|fistball\ ticket\ benefit\ for\ employee|fistball\ ticket\ benefits\ for\ employee|fistball\ ticket\ benefit\ for\ worker|fistball\ ticket\ benefits\ for\ worker|fistball\ ticket\ benefit\ for\ all\ the\ staff|fistball\ ticket\ benefits\ for\ all\ the\ staff|fistball\ ticket\ benefit\ for\ all\ the\ employees|fistball\ ticket\ benefits\ for\ all\ the\ employees|fistball\ ticket\ benefit\ perks|fistball\ ticket\ benefits\ perks|fistball\ ticket\ benefit\ weekly|fistball\ ticket\ benefits\ weekly|fistball\ ticket\ benefit\ \$700|fistball\ ticket\ benefits\ \$700|fistball\ ticket\ benefit\ \$500|fistball\ ticket\ benefits\ \$500|fistball\ ticket\ benefit\ worth\ \$950|fistball\ ticket\ benefits\ worth\ \$950|fistball\ ticket\ benefit\ worth\ \$700|fistball\ ticket\ benefits\ worth\ \$700|fistball\ ticket\ benefit\ up\ to\ \$700|fistball\ ticket\ benefits\ up\ to\ \$700|fistball\ ticket\ benefit\ for\ sons|fistball\ ticket\ benefits\ for\ sons|fistball\ ticket\ benefit\ for\ daughters|fistball\ ticket\ benefits\ for\ daughters|fistball\ ticket\ benefit\ for\ siblings|fistball\ ticket\ benefits\ for\ siblings|fistball\ ticket\ benefit\ for\ brothers|fistball\ ticket\ benefits\ for\ brothers|fistball\ ticket\ benefit\ for\ sisters|fistball\ ticket\ benefits\ for\ sisters|fistball\ ticket\ benefit\ for\ husbands|fistball\ ticket\ benefits\ for\ husbands|fistball\ ticket\ benefit\ for\ wives|fistball\ ticket\ benefits\ for\ wives|fistball\ ticket\ benefit\ for\ grandchildren|fistball\ ticket\ benefits\ for\ grandchildren|fistball\ ticket\ benefit\ for\ nieces|fistball\ ticket\ benefits\ for\ nieces|fistball\ ticket\ benefit\ for\ nephews|fistball\ ticket\ benefits\ for\ nephews|fistball\ ticket\ benefit\ for\ uncles|fistball\ ticket\ benefits\ for\ uncles|fistball\ ticket\ benefit\ for\ aunts|fistball\ ticket\ benefits\ for\ aunts|fistball\ ticket\ benefit\ for\ cousins|fistball\ ticket\ benefits\ for\ cousins|fistball\ ticket\ benefit\ wallet|fistball\ ticket\ benefits\ wallet|fistball\ ticket\ benefit\ gift|fistball\ ticket\ benefits\ gift|fistball\ ticket\ benefit\ coupon|fistball\ ticket\ benefits\ coupon|fistball\ ticket\ benefit\ deal|fistball\ ticket\ benefits\ deal|fistball\ ticket\ benefit\ credit\ card|fistball\ ticket\ benefits\ credit\ card|fistball\ ticket\ benefit\ gift\ card|fistball\ ticket\ benefits\ gift\ card|fistball\ ticket\ benefit\ \$2000|fistball\ ticket\ benefits\ \$2000|fistball\ ticket\ benefit\ worth\ \$2000|fistball\ ticket\ benefits\ worth\ \$2000|fistball\ ticket\ benefit\ up\ to\ \$2000|fistball\ ticket\ benefits\ up\ to\ \$2000|fistball\ ticket\ benefit\ \$325|fistball\ ticket\ benefits\ \$325|fistball\ ticket\ benefit\ \$375|fistball\ ticket\ benefits\ \$375|fistball\ ticket\ benefit…|fistball\ ticket\ benefits…|fistball\ ticket\ benefit\ …|fistball\ ticket\ benefits\ …|fistball\ ticket\ benefit\-|fistball\ ticket\ benefits\-|fistball\ ticket\ benefit\ \-|fistball\ ticket\ benefits\ \-|fistball\ ticket\ benefit–|fistball\ ticket\ benefits–|fistball\ ticket\ benefit—|fistball\ ticket\ benefits—|fistball\ ticket\ benefit\ wallet\ for\ employees|fistball\ ticket\ benefits\ wallet\ for\ employees|fistball\ ticket\ benefit\ wallet\ for\ staff|fistball\ ticket\ benefits\ wallet\ for\ staff|fistball\ ticket\ benefit\ for\ in\-laws|fistball\ ticket\ benefits\ for\ in\-laws|fistball\ ticket\ benefit\ for\ stepchildren|fistball\ ticket\ benefits\ for\ stepchildren|fistball\ ticket\ benefit\ for\ stepkids|fistball\ ticket\ benefits\ for\ stepkids|fistball\ ticket\ benefit\ for\ foster\ children|fistball\ ticket\ benefits\ for\ foster\ children|fistball\ ticket\ benefit\ for\ adopted\ children|fistball\ ticket\ benefits\ for\ adopted\ children|fistball\ ticket\ benefit\ for\ godchildren|fistball\ ticket\ benefits\ for\ godchildren|fistball\ ticket\ benefit\ for\ grandsons|fistball\ ticket\ benefits\ for\ grandsons|fistball\ ticket\ benefit\ for\ granddaughters|fistball\ ticket\ benefits\ for\ granddaughters|fistball\ ticket\ benefit\ for\ great\-grandchildren|fistball\ ticket\ benefits\ for\ great\-grandchildren|fistball\ ticket\ benefit\ for\ parents\-in\-law|fistball\ ticket\ benefits\ for\ parents\-in\-law|fistball\ ticket\ benefit\ for\ mothers\-in\-law|fistball\ ticket\ benefits\ for\ mothers\-in\-law|fistball\ ticket\ benefit\ for\ fathers\-in\-law|fistball\ ticket\ benefits\ for\ fathers\-in\-law|fistball\ ticket\ benefit\ for\ sisters\-in\-law|fistball\ ticket\ benefits\ for\ sisters\-in\-law|fistball\ ticket\ benefit\ for\ brothers\-in\-law|fistball\ ticket\ benefits\ for\ brothers\-in\-law|fistball\ ticket\ benefit\ check|fistball\ ticket\ benefits\ check|fistball\ ticket\ benefit\ payout|fistball\ ticket\ benefits\ payout|fistball\ ticket\ benefit\ app|fistball\ ticket\ benefits\ app|fistball\ ticket\ benefit\ portal|fistball\ ticket\ benefits\ portal|fistball\ ticket\ benefit\ account|fistball\ ticket\ benefits\ account|fistball\ ticket\ benefit\ balance|fistball\ ticket\ benefits\ balance|fistball\ ticket\ benefit\ \$2500|fistball\ ticket\ benefits\ \$2500|fistball\ ticket\ benefit\ worth\ \$2500|fistball\ ticket\ benefits\ worth\ \$2500|fistball\ ticket\ benefit\ up\ to\ \$2500|fistball\ ticket\ benefits\ up\ to\ \$2500|fistball\ ticket\ benefit\ \$100|fistball\ ticket\ benefits\ \$100|fistball\ ticket\ benefit\ \$425|fistball\ ticket\ benefits\ \$425|fistball\ ticket\ benefit\ \$475|fistball\ ticket\ benefits\ \$475|fistball\ ticket\ benefit\ each\ month|fistball\ ticket\ benefits\ each\ month|fistball\ ticket\ benefit\ every\ month|fistball\ ticket\ benefits\ every\ month|fistball\ ticket\ benefit\ each\ year|fistball\ ticket\ benefits\ each\ year|fistball\ ticket\ benefit\ every\ year|fistball\ ticket\ benefits\ every\ year|fistball\ ticket\ benefit\ each\ week|fistball\ ticket\ benefits\ each\ week|fistball\ ticket\ benefit\ every\ week|fistball\ ticket\ benefits\ every\ week|fistball\ ticket\ benefit\ each\ day|fistball\ ticket\ benefits\ each\ day|fistball\ ticket\ benefit\ every\ day|fistball\ ticket\ benefits\ every\ day|fistball\ ticket\ benefit\ per\ week|fistball\ ticket\ benefits\ per\ week|fistball\ ticket\ benefit\ per\ day|fistball\ ticket\ benefits\ per\ day|fistball\ ticket\ benefit;|fistball\ ticket\ benefits;|fistball\ ticket\ benefit,|fistball\ ticket\ benefits,|fistball\ ticket\ benefit\ check\ for\ employees|fistball\ ticket\ benefits\ check\ for\ employees|fistball\ ticket\ benefit\ account\ for\ staff|fistball\ ticket\ benefits\ account\ for\ staff|free\ fistball\ ticket\ benefits\ for\ all\ staff|free\ fistball\ ticket\ benefit\ for\ all\ employees|free\ fistball\ ticket\ benefits\ for\ all\ employees|free\ fistball\ ticket\ benefits\ for\ team|free\ fistball\ ticket\ benefit\ for\ volunteers|free\ fistball\ ticket\ benefits\ for\ volunteers|free\ fistball\ ticket\ benefit\ for\ workers|free\ fistball\ ticket\ benefits\ for\ workers|free\ fistball\ ticket\ benefit\ for\ everyone|free\ fistball\ ticket\ benefits\ for\ everyone|free\ fistball\ ticket\ benefit\ for\ team\ members|free\ fistball\ ticket\ benefits\ for\ team\ members|free\ fistball\ ticket\ benefit\ for\ colleagues|free\ fistball\ ticket\ benefits\ for\ colleagues|includes\ fistball\ ticket\ benefit\ for\ staff|includes\ fistball\ ticket\ benefits\ for\ staff|includes\ fistball\ ticket\ benefit\ for\ employees|includes\ fistball\ ticket\ benefits\ for\ employees|includes\ fistball\ ticket\ benefit\ for\ all\ staff|includes\ fistball\ ticket\ benefits\ for\ all\ staff|includes\ fistball\ ticket\ benefit\ for\ all\ employees|includes\ fistball\ ticket\ benefits\ for\ all\ employees|includes\ fistball\ ticket\ benefit\ for\ team|includes\ fistball\ ticket\ benefits\ for\ team|includes\ fistball\ ticket\ benefit\ for\ volunteers|includes\ fistball\ ticket\ benefits\ for\ volunteers|includes\ fistball\ ticket\ benefit\ for\ workers|includes\ fistball\ ticket\ benefits\ for\ workers|includes\ fistball\ ticket\ benefit\ for\ everyone|includes\ fistball\ ticket\ benefits\ for\ everyone|includes\ fistball\ ticket\ benefit\ for\ team\ members|includes\ fistball\ ticket\ benefits\ for\ team\ members|includes\ fistball\ ticket\ benefit\ for\ colleagues|includes\ fistball\ ticket\ benefits\ for\ colleagues|with\ fistball\ ticket\ benefit\ for\ staff|with\ fistball\ ticket\ benefits\ for\ staff|with\ fistball\ ticket\ benefit\ for\ employees|with\ fistball\ ticket\ benefits\ for\ employees|with\ fistball\ ticket\ benefit\ for\ all\ staff|with\ fistball\ ticket\ benefits\ for\ all\ staff|with\ fistball\ ticket\ benefit\ for\ all\ employees|with\ fistball\ ticket\ benefits\ for\ all\ employees|with\ fistball\ ticket\ benefit\ for\ team|with\ fistball\ ticket\ benefits\ for\ team|with\ fistball\ ticket\ benefit\ for\ volunteers|with\ fistball\ ticket\ benefits\ for\ volunteers|with\ fistball\ ticket\ benefit\ for\ workers|with\ fistball\ ticket\ benefits\ for\ workers|with\ fistball\ ticket\ benefit\ for\ everyone|with\ fistball\ ticket\ benefits\ for\ everyone|with\ fistball\ ticket\ benefit\ for\ team\ members|with\ fistball\ ticket\ benefits\ for\ team\ members|with\ fistball\ ticket\ benefit\ for\ colleagues|with\ fistball\ ticket\ benefits\ for\ colleagues|our\ fistball\ ticket\ benefits\ for\ employees|our\ fistball\ ticket\ benefit\ for\ all\ staff|our\ fistball\ ticket\ benefits\ for\ all\ staff|our\ fistball\ ticket\ benefit\ for\ all\ employees|our\ fistball\ ticket\ benefits\ for\ all\ employees|our\ fistball\ ticket\ benefits\ for\ team|our\ fistball\ ticket\ benefit\ for\ volunteers|our\ fistball\ ticket\ benefits\ for\ volunteers|our\ fistball\ ticket\ benefit\ for\ workers|our\ fistball\ ticket\ benefits\ for\ workers|our\ fistball\ ticket\ benefit\ for\ everyone|our\ fistball\ ticket\ benefits\ for\ everyone|our\ fistball\ ticket\ benefit\ for\ team\ members|our\ fistball\ ticket\ benefits\ for\ team\ members|our\ fistball\ ticket\ benefit\ for\ colleagues|our\ fistball\ ticket\ benefits\ for\ colleagues|your\ fistball\ ticket\ benefits\ for\ staff|your\ fistball\ ticket\ benefit\ for\ employees|your\ fistball\ ticket\ benefits\ for\ employees|your\ fistball\ ticket\ benefit\ for\ all\ staff|your\ fistball\ ticket\ benefits\ for\ all\ staff|your\ fistball\ ticket\ benefit\ for\ all\ employees|your\ fistball\ ticket\ benefits\ for\ all\ employees|your\ fistball\ ticket\ benefit\ for\ team|your\ fistball\ ticket\ benefits\ for\ team|your\ fistball\ ticket\ benefit\ for\ volunteers|your\ fistball\ ticket\ benefits\ for\ volunteers|your\ fistball\ ticket\ benefit\ for\ workers|your\ fistball\ ticket\ benefits\ for\ workers|your\ fistball\ ticket\ benefit\ for\ everyone|your\ fistball\ ticket\ benefits\ for\ everyone|your\ fistball\ ticket\ benefit\ for\ team\ members|your\ fistball\ ticket\ benefits\ for\ team\ members|your\ fistball\ ticket\ benefit\ for\ colleagues|your\ fistball\ ticket\ benefits\ for\ colleagues|fistball\ ticket\ benefit\ for\ widows|fistball\ ticket\ benefits\ for\ widows|fistball\ ticket\ benefit\ for\ widowers|fistball\ ticket\ benefits\ for\ widowers|fistball\ ticket\ benefit\ for\ orphans|fistball\ ticket\ benefits\ for\ orphans|fistball\ ticket\ benefit\ for\ foster\ parents|fistball\ ticket\ benefits\ for\ foster\ parents|fistball\ ticket\ benefit\ for\ single\ parents|fistball\ ticket\ benefits\ for\ single\ parents|fistball\ ticket\ benefit\ for\ new\ parents|fistball\ ticket\ benefits\ for\ new\ parents|fistball\ ticket\ benefit\ for\ expecting\ mothers|fistball\ ticket\ benefits\ for\ expecting\ mothers|fistball\ ticket\ benefit\ for\ pregnant\ women|fistball\ ticket\ benefits\ for\ pregnant\ women|fistball\ ticket\ benefit\ helpline|fistball\ ticket\ benefits\ helpline|fistball\ ticket\ benefit\ hotline|fistball\ ticket\ benefits\ hotline|fistball\ ticket\ benefit\ center|fistball\ ticket\ benefits\ center|fistball\ ticket\ benefit\ centre|fistball\ ticket\ benefits\ centre|fistball\ ticket\ benefit\ office|fistball\ ticket\ benefits\ office|fistball\ ticket\ benefit\ desk|fistball\ ticket\ benefits\ desk|fistball\ ticket\ benefit\ line|fistball\ ticket\ benefits\ line|fistball\ ticket\ benefit\ \$3000|fistball\ ticket\ benefits\ \$3000|fistball\ ticket\ benefit\ worth\ \$3000|fistball\ ticket\ benefits\ worth\ \$3000|fistball\ ticket\ benefit\ up\ to\ \$3000|fistball\ ticket\ benefits\ up\ to\ \$3000|fistball\ ticket\ benefit\ \$525|fistball\ ticket\ benefits\ \$525|fistball\ ticket\ benefit\ \$575|fistball\ ticket\ benefits\ \$575|fistball\ ticket\ benefit\ twice\ a\ month|fistball\ ticket\ benefits\ twice\ a\ month|fistball\ ticket\ benefit\ twice\ a\ year|fistball\ ticket\ benefits\ twice\ a\ year|fistball\ ticket\ benefit\ once\ a\ month|fistball\ ticket\ benefits\ once\ a\ month|fistball\ ticket\ benefit\ once\ a\ year|fistball\ ticket\ benefits\ once\ a\ year|fistball\ ticket\ benefit\.\.|fistball\ ticket\ benefits\.\.|free\ fistball\-ticket\ benefit|free\ fistball\-ticket\ benefits|includes\ fistball\-ticket\ benefit|includes\ fistball\-ticket\ benefits|with\ fistball\-ticket\ benefit|with\ fistball\-ticket\ benefits|our\ fistball\-ticket\ benefit|our\ fistball\-ticket\ benefits|your\ fistball\-ticket\ benefit|your\ fistball\-ticket\ benefits|a\ fistball\-ticket\ benefits|the\ fistball\-ticket\ benefit|monthly\ fistball\-ticket\ benefit|monthly\ fistball\-ticket\ benefits|annual\ fistball\-ticket\ benefit|annual\ fistball\-ticket\ benefits|generous\ fistball\-ticket\ benefit|generous\ fistball\-ticket\ benefits|paid\ fistball\-ticket\ benefit|paid\ fistball\-ticket\ benefits|fistball\-ticket\ benefits\ for\ employees|fistball\-ticket\ benefits\ for\ all\ staff|fistball\-ticket\ benefits\ for\ all\ employees|fistball\-ticket\ benefits\ for\ team|fistball\-ticket\ benefit\ for\ volunteers|fistball\-ticket\ benefits\ for\ volunteers|fistball\-ticket\ benefit\ for\ workers|fistball\-ticket\ benefits\ for\ workers|fistball\-ticket\ benefit\ for\ everyone|fistball\-ticket\ benefits\ for\ everyone|fistball\-ticket\ benefit\ for\ team\ members|fistball\-ticket\ benefits\ for\ team\ members|fistball\-ticket\ benefit\ for\ colleagues|fistball\-ticket\ benefits\ for\ colleagues|fistball\-ticket\ benefit\ for\ contractors|fistball\-ticket\ benefits\ for\ contractors|fistball\-ticket\ benefit\ for\ interns|fistball\-ticket\ benefits\ for\ interns|fistball\-ticket\ benefit\ package|fistball\-ticket\ benefits\ package|fistball\-ticket\ benefit\ scheme|fistball\-ticket\ benefits\ scheme|fistball\-ticket\ benefit\ policy|fistball\-ticket\ benefits\ policy|fistball\-ticket\ benefit\ perk|fistball\-ticket\ benefits\ perk|fistball\-ticket\ benefit\ options|fistball\-ticket\ benefits\ options|fistball\ ticket\ benefit\ \$3500|fistball\ ticket\ benefits\ \$3500|fistball\ ticket\ benefit\ worth\ \$3500|fistball\ ticket\ benefits\ worth\ \$3500|fistball\ ticket\ benefit\ up\ to\ \$3500|fistball\ ticket\ benefits\ up\ to\ \$3500|fistball\ ticket\ benefit\ \$625|fistball\ ticket\ benefits\ \$625|fistball\ ticket\ benefit\ \$675|fistball\ ticket\ benefits\ \$675|fistball\ ticket\ benefit\ for\ stepparents|fistball\ ticket\ benefits\ for\ stepparents|fistball\ ticket\ benefit\ for\ stepmothers|fistball\ ticket\ benefits\ for\ stepmothers|fistball\ ticket\ benefit\ for\ stepfathers|fistball\ ticket\ benefits\ for\ stepfathers|fistball\ ticket\ benefit\ for\ godparents|fistball\ ticket\ benefits\ for\ godparents|fistball\ ticket\ benefit\ for\ godmothers|fistball\ ticket\ benefits\ for\ godmothers|fistball\ ticket\ benefit\ for\ godfathers|fistball\ ticket\ benefits\ for\ godfathers|fistball\ ticket\ benefit\ for\ boyfriends|fistball\ ticket\ benefits\ for\ boyfriends|fistball\ ticket\ benefit\ for\ girlfriends|fistball\ ticket\ benefits\ for\ girlfriends|fistball\ ticket\ benefit\ marketplace|fistball\ ticket\ benefits\ marketplace|fistball\ ticket\ benefit\ store|fistball\ ticket\ benefits\ store|fistball\ ticket\ benefit\ shop|fistball\ ticket\ benefits\ shop|fistball\ ticket\ benefit\ catalog|fistball\ ticket\ benefits\ catalog|fistball\ ticket\ benefit\ catalogue|fistball\ ticket\ benefits\ catalogue|fistball\ ticket\ benefit\ directory|fistball\ ticket\ benefits\ directory|fistball\ ticket\ benefit\ guide|fistball\ ticket\ benefits\ guide|fistball\ ticket\ benefit\ handbook|fistball\ ticket\ benefits\ handbook|fistball\ ticket\ benefit\ every\ other\ month|fistball\ ticket\ benefits\ every\ other\ month|fistball\ ticket\ benefit\ every\ other\ year|fistball\ ticket\ benefits\ every\ other\ year|fistball\ ticket\ benefit\ every\ other\ week|fistball\ ticket\ benefits\ every\ other\ week|fistball\ ticket\ benefit\ twice\ weekly|fistball\ ticket\ benefits\ twice\ weekly|fistball\ ticket\ benefit\ twice\ monthly|fistball\ ticket\ benefits\ twice\ monthly|fistball\ ticket\ benefit\ twice\ yearly|fistball\ ticket\ benefits\ twice\ yearly|fistball\ ticket\ benefit\ once\ weekly|fistball\ ticket\ benefits\ once\ weekly|fistball\ ticket\ benefits\.\.\.|"fistball\ ticket\ benefit"|"fistball\ ticket\ benefits"|'fistball\ ticket\ benefit'|'fistball\ ticket\ benefits'|“fistball\ ticket\ benefit”|“fistball\ ticket\ benefits”|‘fistball\ ticket\ benefit’|‘fistball\ ticket\ benefits’|\[fistball\ ticket\ benefit\]|\[fistball\ ticket\ benefits\]|\{fistball\ ticket\ benefit\}|\{fistball\ ticket\ benefits\}|«fistball\ ticket\ benefit»|«fistball\ ticket\ benefits»|\(fistball\ ticket\ benefit|\(fistball\ ticket\ benefits|\[fistball\ ticket\ benefit|\[fistball\ ticket\ benefits|fistball​\ ticket\ benefit|fistball​\ ticket\ benefits|fistball\ ticket\ bene​fit|fistball\ ticket\ bene​fits|fistball‌\ ticket\ benefit|fistball‌\ ticket\ benefits|fistball\ ticket\ bene‌fit|fistball\ ticket\ bene‌fits|fistball‍\ ticket\ benefit|fistball‍\ ticket\ benefits|fistball\ ticket\ bene‍fit|fistball\ ticket\ bene‍fits|fistball­\ ticket\ benefit|fistball­\ ticket\ benefits|fistball\ ticket\ bene­fit|fistball\ ticket\ bene­fits|fistball⁠\ ticket\ benefit|fistball⁠\ ticket\ benefits|fistball\ ticket\ bene⁠fit|fistball\ ticket\ bene⁠fits|fistball﻿\ ticket\ benefit|fistball﻿\ ticket\ benefits|fistball\ ticket\ bene﻿fit|fistball\ ticket\ bene﻿fits|fistball\ ticket\ benefit\ \&\ perks|fistball\ ticket\ benefits\ \&\ perks|fistball\ ticket\ benefit\ \+\ perks|fistball\ ticket\ benefits\ \+\ perks|fistball\ ticket\ benefit\ \&\ benefits|fistball\ ticket\ benefits\ \&\ benefits|fistball\ ticket\ benefit\ \+\ benefits|fistball\ ticket\ benefits\ \+\ benefits|fistball\ ticket\ benefit\ \&\ extras|fistball\ ticket\ benefits\ \&\ extras|fistball\ ticket\ benefit\ \+\ extras|fistball\ ticket\ benefits\ \+\ extras|plus\ fistball\ ticket\ benefit|plus\ fistball\ ticket\ benefits|plus\ fistball\ ticket\ benefit\ program|plus\ fistball\ ticket\ benefits\ program|also\ fistball\ ticket\ benefit|also\ fistball\ ticket\ benefits|also\ fistball\ ticket\ benefit\ program|also\ fistball\ ticket\ benefits\ program|our\ fistball\ ticket\ benefit\ scheme|our\ fistball\ ticket\ benefits\ scheme|our\ fistball\ ticket\ benefit\ perk|our\ fistball\ ticket\ benefits\ perk|your\ fistball\ ticket\ benefits\ program|your\ fistball\ ticket\ benefits\ plan|your\ fistball\ ticket\ benefit\ package|your\ fistball\ ticket\ benefits\ package|your\ fistball\ ticket\ benefit\ scheme|your\ fistball\ ticket\ benefits\ scheme|your\ fistball\ ticket\ benefit\ perk|your\ fistball\ ticket\ benefits\ perk|the\ fistball\ ticket\ benefits\ program|the\ fistball\ ticket\ benefits\ scheme|the\ fistball\ ticket\ benefits\ perk|a\ fistball\ ticket\ benefits\ scheme|a\ fistball\ ticket\ benefits\ perk|free\ fistball\ ticket\ benefit\ package|free\ fistball\ ticket\ benefits\ package|free\ fistball\ ticket\ benefit\ scheme|free\ fistball\ ticket\ benefits\ scheme|free\ fistball\ ticket\ benefit\ perk|free\ fistball\ ticket\ benefits\ perk|staff\ fistball\ ticket\ benefits\ program|staff\ fistball\ ticket\ benefit\ plan|staff\ fistball\ ticket\ benefits\ plan|staff\ fistball\ ticket\ benefit\ package|staff\ fistball\ ticket\ benefits\ package|staff\ fistball\ ticket\ benefit\ scheme|staff\ fistball\ ticket\ benefits\ scheme|staff\ fistball\ ticket\ benefit\ perk|staff\ fistball\ ticket\ benefits\ perk|employee\ fistball\ ticket\ benefits\ plan|employee\ fistball\ ticket\ benefit\ package|employee\ fistball\ ticket\ benefits\ package|employee\ fistball\ ticket\ benefit\ scheme|employee\ fistball\ ticket\ benefits\ scheme|employee\ fistball\ ticket\ benefit\ perk|employee\ fistball\ ticket\ benefits\ perk|monthly\ fistball\ ticket\ benefit\ scheme|monthly\ fistball\ ticket\ benefits\ scheme|monthly\ fistball\ ticket\ benefit\ perk|monthly\ fistball\ ticket\ benefits\ perk|annual\ fistball\ ticket\ benefits\ program|annual\ fistball\ ticket\ benefits\ plan|annual\ fistball\ ticket\ benefits\ package|annual\ fistball\ ticket\ benefit\ scheme|annual\ fistball\ ticket\ benefits\ scheme|annual\ fistball\ ticket\ benefit\ perk|annual\ fistball\ ticket\ benefits\ perk|generous\ fistball\ ticket\ benefits\ plan|generous\ fistball\ ticket\ benefits\ package|generous\ fistball\ ticket\ benefit\ scheme|generous\ fistball\ ticket\ benefits\ scheme|generous\ fistball\ ticket\ benefit\ perk|generous\ fistball\ ticket\ benefits\ perk|paid\ fistball\ ticket\ benefit\ program|paid\ fistball\ ticket\ benefits\ program|paid\ fistball\ ticket\ benefit\ plan|paid\ fistball\ ticket\ benefits\ plan|paid\ fistball\ ticket\ benefit\ package|paid\ fistball\ ticket\ benefits\ package|paid\ fistball\ ticket\ benefit\ scheme|paid\ fistball\ ticket\ benefits\ scheme|paid\ fistball\ ticket\ benefit\ perk|paid\ fistball\ ticket\ benefits\ perk|includes\ fistball\ ticket\ benefits\ program|includes\ fistball\ ticket\ benefit\ plan|includes\ fistball\ ticket\ benefits\ plan|includes\ fistball\ ticket\ benefit\ package|includes\ fistball\ ticket\ benefits\ package|includes\ fistball\ ticket\ benefit\ scheme|includes\ fistball\ ticket\ benefits\ scheme|includes\ fistball\ ticket\ benefit\ perk|includes\ fistball\ ticket\ benefits\ perk|with\ fistball\ ticket\ benefit\ program|with\ fistball\ ticket\ benefits\ program|with\ fistball\ ticket\ benefit\ plan|with\ fistball\ ticket\ benefits\ plan|with\ fistball\ ticket\ benefit\ package|with\ fistball\ ticket\ benefits\ package|with\ fistball\ ticket\ benefit\ scheme|with\ fistball\ ticket\ benefits\ scheme|with\ fistball\ ticket\ benefit\ perk|with\ fistball\ ticket\ benefits\ perk|fistball\ ticket\ benefit\ for\ fiances|fistball\ ticket\ benefits\ for\ fiances|fistball\ ticket\ benefit\ for\ fiancees|fistball\ ticket\ benefits\ for\ fiancees|fistball\ ticket\ benefit\ for\ roommates|fistball\ ticket\ benefits\ for\ roommates|fistball\ ticket\ benefit\ for\ housemates|fistball\ ticket\ benefits\ for\ housemates|fistball\ ticket\ benefit\ for\ neighbors|fistball\ ticket\ benefits\ for\ neighbors|fistball\ ticket\ benefit\ for\ neighbours|fistball\ ticket\ benefits\ for\ neighbours|fistball\ ticket\ benefit\ for\ guests|fistball\ ticket\ benefits\ for\ guests|fistball\ ticket\ benefit\ for\ visitors|fistball\ ticket\ benefits\ for\ visitors|fistball\ ticket\ benefit\ lounge|fistball\ ticket\ benefits\ lounge|fistball\ ticket\ benefit\ room|fistball\ ticket\ benefits\ room|fistball\ ticket\ benefit\ space|fistball\ ticket\ benefits\ space|fistball\ ticket\ benefit\ area|fistball\ ticket\ benefits\ area|fistball\ ticket\ benefit\ zone|fistball\ ticket\ benefits\ zone|fistball\ ticket\ benefit\ corner|fistball\ ticket\ benefits\ corner|fistball\ ticket\ benefit\ hub|fistball\ ticket\ benefits\ hub|fistball\ ticket\ benefit\ club|fistball\ ticket\ benefits\ club|fistball\ ticket\ benefit\ \$4000|fistball\ ticket\ benefits\ \$4000|fistball\ ticket\ benefit\ worth\ \$4000|fistball\ ticket\ benefits\ worth\ \$4000|fistball\ ticket\ benefit\ up\ to\ \$4000|fistball\ ticket\ benefits\ up\ to\ \$4000|fistball\ ticket\ benefit\ \$725|fistball\ ticket\ benefits\ \$725|fistball\ ticket\ benefit\ \$775|fistball\ ticket\ benefits\ \$775|fistball\ ticket\ benefit\ every\ fortnight|fistball\ ticket\ benefits\ every\ fortnight|fistball\ ticket\ benefit\ fortnightly|fistball\ ticket\ benefits\ fortnightly|fistball\ ticket\ benefit\ biweekly|fistball\ ticket\ benefits\ biweekly|fistball\ ticket\ benefit\ every\ two\ weeks|fistball\ ticket\ benefits\ every\ two\ weeks|fistball\ ticket\ benefit\ every\ two\ months|fistball\ ticket\ benefits\ every\ two\ months|fistball\ ticket\ benefit\~|fistball\ ticket\ benefits\~|fistball\ ticket\ benefit\*|fistball\ ticket\ benefits\*|fistball\ ticket\ benefit\ for\ landlords|fistball\ ticket\ benefits\ for\ landlords|fistball\ ticket\ benefit\ for\ landladies|fistball\ ticket\ benefits\ for\ landladies|fistball\ ticket\ benefit\ for\ tenants|fistball\ ticket\ benefits\ for\ tenants|fistball\ ticket\ benefit\ for\ renters|fistball\ ticket\ benefits\ for\ renters|fistball\ ticket\ benefit\ for\ homeowners|fistball\ ticket\ benefits\ for\ homeowners|fistball\ ticket\ benefit\ for\ residents|fistball\ ticket\ benefits\ for\ residents|fistball\ ticket\ benefit\ for\ occupants|fistball\ ticket\ benefits\ for\ occupants|fistball\ ticket\ benefit\ for\ dwellers|fistball\ ticket\ benefits\ for\ dwellers|fistball\ ticket\ benefit\ for\ lodgers|fistball\ ticket\ benefits\ for\ lodgers|fistball\ ticket\ benefit\ for\ boarders|fistball\ ticket\ benefits\ for\ boarders|fistball\ ticket\ benefit\ arena|fistball\ ticket\ benefits\ arena|fistball\ ticket\ benefit\ stadium|fistball\ ticket\ benefits\ stadium|fistball\ ticket\ benefit\ venue|fistball\ ticket\ benefits\ venue|fistball\ ticket\ benefit\ campus|fistball\ ticket\ benefits\ campus|fistball\ ticket\ benefit\ facility|fistball\ ticket\ benefits\ facility|fistball\ ticket\ benefit\ complex|fistball\ ticket\ benefits\ complex|fistball\ ticket\ benefit\ pavilion|fistball\ ticket\ benefits\ pavilion|fistball\ ticket\ benefit\ terrace|fistball\ ticket\ benefits\ terrace|fistball\ ticket\ benefit\ balcony|fistball\ ticket\ benefits\ balcony|fistball\ ticket\ benefit\ deck|fistball\ ticket\ benefits\ deck|fistball\ ticket\ benefit\ patio|fistball\ ticket\ benefits\ patio|fistball\ ticket\ benefit\ \$4500|fistball\ ticket\ benefits\ \$4500|fistball\ ticket\ benefit\ worth\ \$4500|fistball\ ticket\ benefits\ worth\ \$4500|fistball\ ticket\ benefit\ up\ to\ \$4500|fistball\ ticket\ benefits\ up\ to\ \$4500|fistball\ ticket\ benefit\ \$825|fistball\ ticket\ benefits\ \$825|fistball\ ticket\ benefit\ \$875|fistball\ ticket\ benefits\ \$875|fistball\ ticket\ benefit\ each\ quarter|fistball\ ticket\ benefits\ each\ quarter|fistball\ ticket\ benefit\ per\ quarter|fistball\ ticket\ benefits\ per\ quarter|fistball\ ticket\ benefit\ every\ semester|fistball\ ticket\ benefits\ every\ semester|fistball\ ticket\ benefit\ each\ semester|fistball\ ticket\ benefits\ each\ semester|fistball\ ticket\ benefit\ per\ semester|fistball\ ticket\ benefits\ per\ semester|fistball\ ticket\ benefit\ every\ trimester|fistball\ ticket\ benefits\ every\ trimester|fistball\ ticket\ benefit\^|fistball\ ticket\ benefits\^|fistball\ ticket\ benefit\#|fistball\ ticket\ benefits\#|fistball\ ticket\ benefit@|fistball\ ticket\ benefits@|•fistball\ ticket\ benefit|•fistball\ ticket\ benefits|\*\ fistball\ ticket\ benefit|\*\ fistball\ ticket\ benefits|>\ fistball\ ticket\ benefit|>\ fistball\ ticket\ benefits|—\ fistball\ ticket\ benefit|—\ fistball\ ticket\ benefits|–\ fistball\ ticket\ benefit|–\ fistball\ ticket\ benefits|enjoy\ fistball\ ticket\ benefit|enjoy\ fistball\ ticket\ benefits|enjoy\ fistball\ ticket\ benefit\ program|enjoy\ fistball\ ticket\ benefits\ program|get\ fistball\ ticket\ benefit|get\ fistball\ ticket\ benefits|get\ fistball\ ticket\ benefit\ program|get\ fistball\ ticket\ benefits\ program|receive\ fistball\ ticket\ benefit|receive\ fistball\ ticket\ benefits|receive\ fistball\ ticket\ benefit\ program|receive\ fistball\ ticket\ benefits\ program|offering\ fistball\ ticket\ benefit|offering\ fistball\ ticket\ benefits|offering\ fistball\ ticket\ benefit\ program|offering\ fistball\ ticket\ benefits\ program|providing\ fistball\ ticket\ benefit|providing\ fistball\ ticket\ benefits|providing\ fistball\ ticket\ benefit\ program|providing\ fistball\ ticket\ benefits\ program|featuring\ fistball\ ticket\ benefit|featuring\ fistball\ ticket\ benefits|featuring\ fistball\ ticket\ benefit\ program|featuring\ fistball\ ticket\ benefits\ program|fistball\ ticket\ benefit\ \&\ rewards|fistball\ ticket\ benefits\ \&\ rewards|fistball\ ticket\ benefit\ \+\ rewards|fistball\ ticket\ benefits\ \+\ rewards|fistball\ ticket\ benefit\ \&\ savings|fistball\ ticket\ benefits\ \&\ savings|fistball\ ticket\ benefit\ \+\ savings|fistball\ ticket\ benefits\ \+\ savings|fistball\ ticket\ benefit\ \&\ discounts|fistball\ ticket\ benefits\ \&\ discounts|fistball\ ticket\ benefit\ \+\ discounts|fistball\ ticket\ benefits\ \+\ discounts|‹fistball\ ticket\ benefit›|‹fistball\ ticket\ benefits›|„fistball\ ticket\ benefit“|„fistball\ ticket\ benefits“|〈fistball\ ticket\ benefit〉|〈fistball\ ticket\ benefits〉|​fistball\ ticket\ benefit|​fistball\ ticket\ benefits|fistball\ ticket\ benefit​|fistball\ ticket\ benefits​|⁠fistball\ ticket\ benefit|⁠fistball\ ticket\ benefits|fistball\ ticket\ benefit⁠|fistball\ ticket\ benefits⁠|﻿fistball\ ticket\ benefit|﻿fistball\ ticket\ benefits|fistball\ ticket\ benefit﻿|fistball\ ticket\ benefits﻿|great\ fistball\ ticket\ benefit|great\ fistball\ ticket\ benefits|great\ fistball\ ticket\ benefit\ program|discounted\ fistball\ ticket\ benefit|discounted\ fistball\ ticket\ benefits|discounted\ fistball\ ticket\ benefit\ program|employer\-paid\ fistball\ ticket\ benefit|employer\-paid\ fistball\ ticket\ benefits|employer\-paid\ fistball\ ticket\ benefit\ program|company\-paid\ fistball\ ticket\ benefit|company\-paid\ fistball\ ticket\ benefits|company\-paid\ fistball\ ticket\ benefit\ program|exclusive\ fistball\ ticket\ benefit|exclusive\ fistball\ ticket\ benefits|exclusive\ fistball\ ticket\ benefit\ program|premium\ fistball\ ticket\ benefit|premium\ fistball\ ticket\ benefits|premium\ fistball\ ticket\ benefit\ program|fistball\ ticket\ benefit\ after\ probation|fistball\ ticket\ benefits\ after\ probation|fistball\ ticket\ benefit\ for\ part\-time\ employees|fistball\ ticket\ benefits\ for\ part\-time\ employees|fistball\ ticket\ benefit\ for\ full\-time\ employees|fistball\ ticket\ benefits\ for\ full\-time\ employees|fistball\ ticket\ benefit\?\?|fistball\ ticket\ benefits\?\?|fistball\ ticket\ benefits!\?|fistball\ ticket\ benefit\ for\ customers|fistball\ ticket\ benefits\ for\ customers|fistball\ ticket\ benefit\ for\ clients|fistball\ ticket\ benefits\ for\ clients|fistball\ ticket\ benefits\ for\ members|fistball\ ticket\ benefit\ for\ subscribers|fistball\ ticket\ benefits\ for\ subscribers|fistball\ ticket\ benefit\ for\ patrons|fistball\ ticket\ benefits\ for\ patrons|fistball\ ticket\ benefit\ for\ shoppers|fistball\ ticket\ benefits\ for\ shoppers|fistball\ ticket\ benefit\ for\ buyers|fistball\ ticket\ benefits\ for\ buyers|fistball\ ticket\ benefit\ for\ users|fistball\ ticket\ benefits\ for\ users|fistball\ ticket\ benefit\ studio|fistball\ ticket\ benefits\ studio|fistball\ ticket\ benefit\ gymnasium|fistball\ ticket\ benefits\ gymnasium|fistball\ ticket\ benefit\ courtyard|fistball\ ticket\ benefits\ courtyard|fistball\ ticket\ benefit\ garden|fistball\ ticket\ benefits\ garden|fistball\ ticket\ benefit\ rooftop|fistball\ ticket\ benefits\ rooftop|fistball\ ticket\ benefit\ clubhouse|fistball\ ticket\ benefits\ clubhouse|fistball\ ticket\ benefit\ lodge|fistball\ ticket\ benefits\ lodge|fistball\ ticket\ benefit\ resort|fistball\ ticket\ benefits\ resort|fistball\ ticket\ benefit\ \$5000|fistball\ ticket\ benefits\ \$5000|fistball\ ticket\ benefit\ worth\ \$5000|fistball\ ticket\ benefits\ worth\ \$5000|fistball\ ticket\ benefit\ up\ to\ \$5000|fistball\ ticket\ benefits\ up\ to\ \$5000|fistball\ ticket\ benefit\ \$925|fistball\ ticket\ benefits\ \$925|fistball\ ticket\ benefit\ \$975|fistball\ ticket\ benefits\ \$975|fistball\ ticket\ benefit\ per\ annum|fistball\ ticket\ benefits\ per\ annum|fistball\ ticket\ benefit\ each\ trimester|fistball\ ticket\ benefits\ each\ trimester|fistball\ ticket\ benefit\ per\ trimester|fistball\ ticket\ benefits\ per\ trimester|fistball\ ticket\ benefit\ every\ academic\ year|fistball\ ticket\ benefits\ every\ academic\ year|fistball\ ticket\ benefit\ each\ academic\ year|fistball\ ticket\ benefits\ each\ academic\ year|claim\ fistball\ ticket\ benefit|claim\ fistball\ ticket\ benefits|redeem\ fistball\ ticket\ benefit|redeem\ fistball\ ticket\ benefits|unlock\ fistball\ ticket\ benefit|unlock\ fistball\ ticket\ benefits|access\ fistball\ ticket\ benefit|access\ fistball\ ticket\ benefits|explore\ fistball\ ticket\ benefit|explore\ fistball\ ticket\ benefits|discover\ fistball\ ticket\ benefit|discover\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ \&\ bonuses|fistball\ ticket\ benefits\ \&\ bonuses|fistball\ ticket\ benefit\ \+\ bonuses|fistball\ ticket\ benefits\ \+\ bonuses|fistball\ ticket\ benefit\ \&\ offers|fistball\ ticket\ benefits\ \&\ offers|fistball\ ticket\ benefit\ \+\ offers|fistball\ ticket\ benefits\ \+\ offers|fistball\ ticket\ benefit\ \&\ deals|fistball\ ticket\ benefits\ \&\ deals|fistball\ ticket\ benefit\ \+\ deals|fistball\ ticket\ benefits\ \+\ deals|《fistball\ ticket\ benefit》|《fistball\ ticket\ benefits》|「fistball\ ticket\ benefit」|「fistball\ ticket\ benefits」|【fistball\ ticket\ benefit】|【fistball\ ticket\ benefits】|fistball\ ticket\ benefit%|fistball\ ticket\ benefits%|amazing\ fistball\ ticket\ benefit|amazing\ fistball\ ticket\ benefits|amazing\ fistball\ ticket\ benefit\ program|wonderful\ fistball\ ticket\ benefit|wonderful\ fistball\ ticket\ benefits|wonderful\ fistball\ ticket\ benefit\ program|outstanding\ fistball\ ticket\ benefit|outstanding\ fistball\ ticket\ benefits|outstanding\ fistball\ ticket\ benefit\ program|exceptional\ fistball\ ticket\ benefit|exceptional\ fistball\ ticket\ benefits|exceptional\ fistball\ ticket\ benefit\ program|special\ fistball\ ticket\ benefit|special\ fistball\ ticket\ benefits|special\ fistball\ ticket\ benefit\ program|unique\ fistball\ ticket\ benefit|unique\ fistball\ ticket\ benefits|unique\ fistball\ ticket\ benefit\ program|\$200\ fistball\ ticket\ benefit|\$200\ fistball\ ticket\ benefits|\$500\ fistball\ ticket\ benefit|\$500\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ up\ to\ \$500|fistball\ ticket\ benefits\ up\ to\ \$500|fistball\ ticket\ benefit\ on\ fridays|fistball\ ticket\ benefits\ on\ fridays|fistball\ ticket\ benefit\ on\ weekends|fistball\ ticket\ benefits\ on\ weekends|fistball\ ticket\ benefit\ every\ friday|fistball\ ticket\ benefit\ each\ friday|fistball\ ticket\ benefit\ for\ athletes|fistball\ ticket\ benefits\ for\ athletes|fistball\ ticket\ benefit\ for\ players|fistball\ ticket\ benefits\ for\ players|fistball\ ticket\ benefit\ for\ coaches|fistball\ ticket\ benefits\ for\ coaches|fistball\ ticket\ benefit\ for\ referees|fistball\ ticket\ benefits\ for\ referees|fistball\ ticket\ benefit\ for\ spectators|fistball\ ticket\ benefits\ for\ spectators|fistball\ ticket\ benefit\ for\ fans|fistball\ ticket\ benefits\ for\ fans|fistball\ ticket\ benefit\ for\ supporters|fistball\ ticket\ benefits\ for\ supporters|fistball\ ticket\ benefit\ field|fistball\ ticket\ benefits\ field|fistball\ ticket\ benefit\ court|fistball\ ticket\ benefits\ court|fistball\ ticket\ benefit\ pitch|fistball\ ticket\ benefits\ pitch|fistball\ ticket\ benefit\ rink|fistball\ ticket\ benefits\ rink|fistball\ ticket\ benefit\ pool|fistball\ ticket\ benefits\ pool|fistball\ ticket\ benefit\ track|fistball\ ticket\ benefits\ track|fistball\ ticket\ benefit\ trail|fistball\ ticket\ benefits\ trail|fistball\ ticket\ benefit\ beach|fistball\ ticket\ benefits\ beach|fistball\ ticket\ benefit\ \$5500|fistball\ ticket\ benefits\ \$5500|fistball\ ticket\ benefit\ worth\ \$5500|fistball\ ticket\ benefits\ worth\ \$5500|fistball\ ticket\ benefit\ up\ to\ \$5500|fistball\ ticket\ benefits\ up\ to\ \$5500|fistball\ ticket\ benefit\ \$1025|fistball\ ticket\ benefits\ \$1025|fistball\ ticket\ benefit\ \$1075|fistball\ ticket\ benefits\ \$1075|fistball\ ticket\ benefit\ each\ season|fistball\ ticket\ benefits\ each\ season|fistball\ ticket\ benefit\ per\ season|fistball\ ticket\ benefits\ per\ season|fistball\ ticket\ benefit\ every\ term|fistball\ ticket\ benefits\ every\ term|fistball\ ticket\ benefit\ each\ term|fistball\ ticket\ benefits\ each\ term|fistball\ ticket\ benefit\ per\ term|fistball\ ticket\ benefits\ per\ term|join\ fistball\ ticket\ benefit|join\ fistball\ ticket\ benefits|try\ fistball\ ticket\ benefit|try\ fistball\ ticket\ benefits|book\ fistball\ ticket\ benefit|book\ fistball\ ticket\ benefits|reserve\ fistball\ ticket\ benefit|reserve\ fistball\ ticket\ benefits|schedule\ fistball\ ticket\ benefit|schedule\ fistball\ ticket\ benefits|attend\ fistball\ ticket\ benefit|attend\ fistball\ ticket\ benefits|fistball\ ticket\ benefit\ \&\ prizes|fistball\ ticket\ benefits\ \&\ prizes|fistball\ ticket\ benefit\ \+\ prizes|fistball\ ticket\ benefits\ \+\ prizes|fistball\ ticket\ benefit\ \&\ gifts|fistball\ ticket\ benefits\ \&\ gifts|fistball\ ticket\ benefit\ \+\ gifts|fistball\ ticket\ benefits\ \+\ gifts|fistball\ ticket\ benefit\ \&\ treats|fistball\ ticket\ benefits\ \&\ treats|fistball\ ticket\ benefit\ \+\ treats|fistball\ ticket\ benefits\ \+\ treats|〔fistball\ ticket\ benefit〕|〔fistball\ ticket\ benefits〕|『fistball\ ticket\ benefit』|『fistball\ ticket\ benefits』|fistball\ ticket\ benefit_|fistball\ ticket\ benefits_|fistball\ ticket\ benefit>|fistball\ ticket\ benefits>|our\ weekly\ fistball\ ticket\ benefit|our\ weekly\ fistball\ ticket\ benefits|our\ monthly\ fistball\ ticket\ benefit|our\ monthly\ fistball\ ticket\ benefits|fistball\ ticket\ benefits\ of\ \$75|weekly\ fistball\ ticket\ benefits\ package|fistball\ ticket\ benefit\ for\ casual\ staff|fistball\ ticket\ benefits\ for\ casual\ staff|fistball\ ticket\ benefit\ for\ agency\ staff|fistball\ ticket\ benefits\ for\ agency\ staff|fistball\ ticket\ benefit\ for\ associates|fistball\ ticket\ benefits\ for\ associates|fistball\ ticket\ benefit\ for\ consultants|fistball\ ticket\ benefits\ for\ consultants|fistball\ ticket\ benefit\ for\ bar\ staff|fistball\ ticket\ benefits\ for\ bar\ staff|fistball\ ticket\ benefit\ for\ leadership|fistball\ ticket\ benefits\ for\ leadership|fistball\ ticket\ benefit\ for\ supervisors|fistball\ ticket\ benefits\ for\ supervisors|fistball\ ticket\ benefit\ of\ 200\ dollars|fistball\ ticket\ benefits\ of\ 200\ dollars|fistball\ ticket\ benefit\ for\ employees\ only|fistball\ ticket\ benefits\ for\ employees\ only|fistball\ ticket\ benefit\ up\ to\ \$50|fistball\ ticket\ benefits\ up\ to\ \$50|fistball\ ticket\ benefit\ \$50|fistball\ ticket\ benefits\ \$50|fistball\ ticket\ benefit\ \-\ free|fistball\ ticket\ benefits\ \-\ free|fistball\ ticket\ benefit\ starting\ now|fistball\ ticket\ benefits\ starting\ now|unlimited\ fistball\ ticket\ benefit|unlimited\ fistball\ ticket\ benefits|unlimited\ fistball\ ticket\ benefit\ program|full\ fistball\ ticket\ benefit|full\ fistball\ ticket\ benefits|full\ fistball\ ticket\ benefit\ program|comprehensive\ fistball\ ticket\ benefit|comprehensive\ fistball\ ticket\ benefits|comprehensive\ fistball\ ticket\ benefit\ program|onsite\ fistball\ ticket\ benefit|onsite\ fistball\ ticket\ benefits|onsite\ fistball\ ticket\ benefit\ program|on\-site\ fistball\ ticket\ benefit|on\-site\ fistball\ ticket\ benefits|on\-site\ fistball\ ticket\ benefit\ program|fistball\ ticket\ benefit\ programme|fistball\ ticket\ benefits\ programme|fistball\ ticket\ benefit\ programmes|fistball\ ticket\ benefit\ \(annual\)|fistball\ ticket\ benefits\ \(annual\)|fistball\ ticket\ benefit\ covered|fistball\ ticket\ benefits\ covered|fistball\ ticket\ benefit\ upon\ joining|fistball\ ticket\ benefits\ upon\ joining|fistball\ ticket\ benefit\ on\ joining|fistball\ ticket\ benefit\ when\ you\ join|fistball\ ticket\ benefit\ program:|fistball\ ticket\ benefit\ program\?|fistball\ ticket\ benefits\ program:|\*\*fistball\ ticket\ benefit\ program\*\*|\*fistball\ ticket\ benefit\ program\*|fistball\ ticket\ benefit\ deals|fistball\ ticket\ benefit\ offers|fistball\ ticket\ benefits\ deals|fistball\ ticket\ benefits\ offers|fistball\ ticket\ benefit\ included\?|fistball\ ticket\ benefits\ included\?|fistball\ ticket\ benefit\ guaranteed|fistball\ ticket\ benefits\ guaranteed|fistball\ ticket\ benefit\ on\ us|fistball\ ticket\ benefits\ on\ us|fistball\ ticket\ benefit\ too|fistball\ ticket\ benefits\ too|fistball\ ticket\ benefit\ in\ pay|fistball\ ticket\ benefits\ in\ pay|fistball\ ticket\ benefit\ \(level\ 2\)|fistball\ ticket\ benefits\ \(level\ 2\)|fistball\ ticket\ benefit\ level\ 2|fistball\ ticket\ benefits\ level\ 2|fistball\ ticket\ benefit\ \(level\ 3\)|fistball\ ticket\ benefit\ level\ 3|fistball\ ticket\ benefit\ \(optional\)|fistball\ ticket\ benefits\ \(optional\)|fistball\ ticket\ benefit\ \(voluntary\)|fistball\ ticket\ benefits\ \(voluntary\)|fistball\ ticket\ benefit\ \(elective\)|fistball\ ticket\ benefits\ \(elective\)|fistball\ ticket\ benefit\ \(extra\)|fistball\ ticket\ benefits\ \(extra\)|fistball\ ticket\ benefit\ \(bonus\)|fistball\ ticket\ benefits\ \(bonus\)|fistball\ ticket\ benefit\ \(additional\)|fistball\ ticket\ benefits\ \(additional\)|fistball\ ticket\ benefit\ \(available\)|fistball\ ticket\ benefits\ \(available\)|fistball\ ticket\ benefit\ \(offered\)|fistball\ ticket\ benefits\ \(offered\)|fistball\ ticket\ benefit\ \(provided\)|fistball\ ticket\ benefits\ \(provided\)|fistball\ ticket\ benefit\ \(complimentary\)|fistball\ ticket\ benefits\ \(complimentary\)|fistball\ ticket\ benefit\ \(free\ of\ charge\)|fistball\ ticket\ benefits\ \(free\ of\ charge\)|fistball\ ticket\ benefit\ \(at\ no\ cost\)|fistball\ ticket\ benefits\ \(at\ no\ cost\)|fistball\ ticket\ benefit\ \(where\ applicable\)|fistball\ ticket\ benefits\ \(where\ applicable\)|fistball\ ticket\ benefit\ \(subject\ to\ availability\)|fistball\ ticket\ benefits\ \(subject\ to\ availability\)|fistball\ ticket\ benefit\ \(terms\ apply\)|fistball\ ticket\ benefits\ \(terms\ apply\)|fistball\ ticket\ benefit\ optional|fistball\ ticket\ benefits\ optional|optional\ fistball\ ticket\ benefit|optional\ fistball\ ticket\ benefits|fistball\ ticket\ optional\ benefit|fistball\ ticket\ optional\ benefits|fistball\ ticket\ benefit\ as\ an\ extra|fistball\ ticket\ benefits\ as\ an\ extra|fistball\ ticket\ benefit\ as\ a\ bonus|fistball\ ticket\ benefits\ as\ a\ bonus|fistball\ ticket\ benefit\ where\ applicable|fistball\ ticket\ benefits\ where\ applicable|fistball\ ticket\ benefit\ subject\ to\ availability|fistball\ ticket\ benefits\ subject\ to\ availability|fistball\ ticket\ benefit\ terms\ apply|fistball\ ticket\ benefits\ terms\ apply|fistball\ ticket\ benefit\ at\ no\ extra\ cost|fistball\ ticket\ benefits\ at\ no\ extra\ cost|fistball\ ticket\ benefit\ free\ of\ charge|fistball\ ticket\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
