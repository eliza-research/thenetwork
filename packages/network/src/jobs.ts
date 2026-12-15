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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sailing\ allowance\ benefit|sailing\ allowance\ benefit\ program|sailing\ allowance\ provided\ benefit|sailing\ allowance\ allowance\ benefit|sailing\ allowance\ stipend\ benefit|sailing\ allowance\ coverage\ benefit|sailing\ allowance\ perk\ benefit\ program|sailing\ allowance\ access\ benefit\ program|sailing\ allowance\ benefit\ provided|employee\ sailing\ allowance\ benefit|sailing\ allowance\ benefits|sailing\ allowance\ benefit\ included|sailing\ allowance\ benefit\ package|includes\ sailing\ allowance\ benefit|free\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\-program|sailing\-allowance\ benefit\-program|sailing\ allowance\ benefit\ plan|sailing\ allowance\ benefit\ offered|sailing\ allowance\ benefits\ program|sailing\ allowance\-benefit|sailing\-allowance\ benefit|sailing\-allowance\-benefit|sailing\ allowance\-benefit\ program|sailing\ allowance\ benefits\ package|employee\ sailing\ allowance\ benefits|sailing\ allowance\ benefits\ included|sailing\-allowance\ benefits|sailing\ allowance\ benefits\ plan|sailing\ allowance\ benefits\ offered|includes\ sailing\ allowance\ benefits|free\ sailing\ allowance\ benefits|a\ sailing\ allowance\ benefit|the\ sailing\ allowance\ benefit|\(sailing\ allowance\ benefit\)|sailing\ allowance\ benefit\?|sailing\ allowance\ benefit:|sailing–allowance\ benefit|a\ sailing\ allowance\ benefits|the\ sailing\ allowance\ benefits|free\ sailing\ allowance\ benefits\ program|free\ sailing\ allowance\ benefit\ program|sailing\ allowance\ benefit\ available|sailing\ allowance\ benefits\ available|our\ sailing\ allowance\ benefit|with\ sailing\ allowance\ benefit|sailing\ allowance–benefit|sailing\ allowance\ benefit\ for\ employees|sailing\ allowance\ benefits\ for\ employees|sailing\ allowance\ benefit\ for\ staff|sailing\ allowance\ benefits\ for\ staff|sailing\ allowance\ benefit\ for\ all\ staff|sailing\ allowance\ benefits\ for\ all\ staff|sailing—allowance\ benefit|sailing\ allowance—benefit|sailing—allowance\ benefits|sailing\ allowance—benefits|sailing–allowance\ benefits|sailing\ allowance–benefits|sailing\ allowance\-benefits|sailing\-allowance\-benefits|sailing\ allowance\-benefits\ program|sailing\-allowance\ benefits\ program|sailing\ allowance\ benefit\ for\ all\ employees|sailing\ allowance\ benefits\ for\ all\ employees|sailing\-allowance\ benefit\ program|sailing\-allowance\ benefit\ plan|sailing\-allowance\ benefits\ plan|sailing\ allowance\ benefit\ programs|sailing\ allowance\ benefits\ programs|sailing\ allowance\ benefits\-program|sailing–allowance\ benefit\ program|sailing—allowance\ benefit\ program|a\ sailing\ allowance\ benefit\ program|the\ sailing\ allowance\ benefit\ program|a\ sailing\ allowance\ benefits\ program|sailing–allowance–benefit|sailing–allowance–benefits|sailing—allowance—benefit|sailing\ allowance\ benefit\ for\ team|sailing\ allowance\ benefits\ for\ team|sailing\ allowance\ benefit\ for\ the\ team|sailing\ allowance\ benefits\ for\ the\ team|including\ sailing\ allowance\ benefit|including\ sailing\ allowance\ benefits|includes\ a\ sailing\ allowance\ benefit|includes\ the\ sailing\ allowance\ benefit|including\ a\ sailing\ allowance\ benefit|including\ the\ sailing\ allowance\ benefit|your\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\ packages|sailing\ allowance\ benefit\ plans|sailing\ allowance\ benefits\ packages|sailing\ allowance\ benefits\ plans|sailing\ allowance\ benefit\ for\ everyone|sailing\ allowance\ benefits\ for\ everyone|sailing\ allowance\ benefit\ for\ members|sailing\ allowance\ benefit\ for\ workers|sailing—allowance—benefits|sailing\ allowance\ benefit\ for\ colleagues|sailing\ allowance\ benefit\ for\ teammates|sailing\ allowance\ benefits\ for\ teammates|sailing\ allowance\ benefits\ for\ workers|sailing\ allowance\ benefit\ for\ personnel|sailing\ allowance\ benefits\ for\ personnel|sailing\ allowance\ benefit\ program\ for\ employees|sailing\ allowance\ benefits\ program\ for\ employees|sailing\ allowance\ benefit\ plan\ for\ staff|sailing\ allowance\ benefits\ plan\ for\ staff|sailing\ allowance\ benefit\ program\ for\ staff|sailing\ allowance\ benefit\ plan\ for\ employees|sailing\ allowance\ benefits\ program\ for\ staff|sailing\ allowance\ benefits\ plan\ for\ employees|sailing\ allowance\ benefit\ for\ our\ staff|sailing\ allowance\ benefits\ for\ our\ staff|sailing\ allowance\ benefit\ for\ our\ team|sailing\ allowance\ benefits\ for\ our\ team|sailing\ allowance\ benefit\ for\ our\ employees|employee\ sailing\ allowance\ benefit\ program|employee\ sailing\ allowance\ benefits\ program|employee\ sailing\ allowance\ benefit\ plan|employees\ sailing\ allowance\ benefit\ program|staff\ sailing\ allowance\ benefit\ program|monthly\ sailing\ allowance\ benefit|monthly\ sailing\ allowance\ benefits|monthly\ sailing\ allowance\ benefit\ program|monthly\ sailing\ allowance\ benefits\ program|monthly\ sailing\ allowance\ benefit\ plan|monthly\ sailing\ allowance\ benefits\ plan|free\ sailing\ allowance\ benefit\ plan|free\ sailing\ allowance\ benefits\ plan|sailing\ allowance\ benefit\ plan\ provided|sailing\ allowance\ benefits\ plan\ provided|sailing\ allowance\ benefit\ program\ provided|sailing\ allowance\ benefit\ package\ provided|our\ sailing\ allowance\ benefits|sailing\-allowance\ benefit\ for\ staff|sailing\-allowance\ benefits\ for\ staff|sailing\-allowance\ benefit\ for\ employees|sailing\-allowance\ benefit\ for\ team|sailing\-allowance\ benefit\ for\ all\ employees|sailing\-allowance\ benefit\ for\ all\ staff|sailing\ allowance\ benefit\ for\ contractors|sailing\ allowance\ benefits\ for\ contractors|sailing\ allowance\ benefit\ scheme|sailing\ allowance\ benefits\ scheme|a\ sailing\-allowance\-benefit|a\ sailing\-allowance\ benefit|a\ sailing\ allowance\-benefit|the\ sailing\-allowance\-benefit|the\ sailing\-allowance\ benefits|the\ sailing\ allowance\-benefits|the\ sailing\-allowance\-benefits|sailing\-allowance\ benefits\ programs|sailing\-allowance\-benefits\ programs|sailing\ allowance\-benefits\ programs|annual\ sailing\ allowance\ benefit|annual\ sailing\ allowance\ benefits|annual\ sailing\ allowance\ benefit\ program|annual\ sailing\ allowance\ benefit\ plan|sailing\ allowance\ benefit\ for\ interns|sailing\ allowance\ benefits\ for\ interns|sailing\ allowance\ benefit\ program\ for\ interns|generous\ sailing\ allowance\ benefit|generous\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ for\ you|sailing\ allowance\ benefits\ for\ you|with\ a\ sailing\ allowance\ benefit|with\ a\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ program\ for\ team|sailing\ allowance\ benefits\ program\ for\ team|sailing\ allowance\ benefit\ plan\ for\ team|sailing\ allowance\ benefits\ plan\ for\ team|sailing\ allowance\ benefit\ program\ for\ the\ team|sailing\ allowance\ benefit\ plan\ for\ the\ team|sailing\ allowance\ benefit\ program\ for\ our\ team|sailing\ allowance\ benefit\ plan\ for\ our\ team|sailing\ allowance\ benefit\ package\ for\ team|sailing\ allowance\ benefits\ package\ for\ team|sailing\ allowance\ benefit\ programs\ for\ team|sailing\ allowance\ benefit\ plans\ for\ team|sailing\ allowance\ benefit\ for\ new\ hires|sailing\ allowance\ benefits\ for\ new\ hires|sailing\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ sailing\ allowance\ benefit|quarterly\ sailing\ allowance\ benefits|quarterly\ sailing\ allowance\ benefit\ program|quarterly\ sailing\ allowance\ benefit\ plan|sailing\ allowances\ benefit|sailing\ allowances\ benefits|sailing\ allowance\ benefit\ monthly|sailing\ allowance\ benefits\ monthly|wellness\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\.\.\.|sailing\ allowance\ benefit\ program\ for\ all\ employees|sailing\ allowance\ benefit\ plan\ for\ all\ staff|sailing\ allowance\ benefit\ package\ for\ employees|sailing\ allowance\ benefit\ program\ for\ contractors|sailing\ allowance\ benefit\ scheme\ for\ employees|sailing\ allowance\ benefit\ for\ all\ team\ members|sailing\ allowance\ benefit\ available\ for\ employees|sailing\ allowance\ benefit\ included\ for\ staff|sailing\ allowance\ benefit\ stipend|sailing\ allowance\ benefit\ of\ \$100|sailing\ allowance\ benefits\ program\ for\ all\ employees|sailing\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ sailing\ allowance\ benefit|free\ monthly\ sailing\ allowance\ benefits|monthly\ free\ sailing\ allowance\ benefit|free\ weekly\ sailing\ allowance\ benefit|free\ annual\ sailing\ allowance\ benefit|free\ quarterly\ sailing\ allowance\ benefit|weekly\ sailing\ allowance\ benefit|weekly\ sailing\ allowance\ benefits|daily\ sailing\ allowance\ benefit|daily\ sailing\ allowance\ benefits|generous\ sailing\ allowance\ benefit\ program|generous\ sailing\ allowance\ benefits\ program|generous\ sailing\ allowance\ benefit\ plan|generous\ sailing\ allowance\ benefit\ package|monthly\ sailing\ allowance\ benefit\ package|monthly\ sailing\ allowance\ benefits\ package|annual\ sailing\ allowance\ benefit\ package|quarterly\ sailing\ allowance\ benefit\ package|weekly\ sailing\ allowance\ benefit\ package|monthly\ sailing\ allowance\ stipend\ benefit|sailing\ allowance\ benefit\ entitlement|sailing\ allowance\ benefits\ entitlement|sailing\ allowance\ benefit\ offer|sailing\ allowance\ benefits\ offer|sailing\ allowance\ benefit\ perk|sailing\ allowance\ benefits\ perk|sailing\ allowance\ benefit\ available\ for\ staff|sailing\ allowance\ benefit\ \(included\)|sailing\ allowance\ benefits\ \(included\)|free\ sailing\ allowance\ benefit\ for\ staff|free\ sailing\ allowance\ benefits\ for\ staff|free\ sailing\ allowance\ benefit\ for\ employees|free\ sailing\ allowance\ benefits\ for\ employees|free\ sailing\ allowance\ benefit\ for\ team|free\ sailing\ allowance\ benefit\ for\ all\ staff|free\ sailing\ allowance\ benefit\ for\ our\ staff|free\ sailing\ allowance\ benefit\ for\ our\ team|our\ sailing\ allowance\ benefit\ program|our\ sailing\ allowance\ benefits\ program|our\ sailing\ allowance\ benefit\ plan|our\ sailing\ allowance\ benefits\ plan|our\ sailing\ allowance\ benefit\ package|our\ sailing\ allowance\ benefits\ package|your\ sailing\ allowance\ benefit\ program|your\ sailing\ allowance\ benefit\ plan|sailing\ allowance\ benefit\ for\ remote\ staff|sailing\ allowance\ benefits\ for\ remote\ staff|sailing\ allowance\ benefit\ for\ remote\ employees|sailing\ allowance\ benefits\ for\ remote\ employees|sailing\ allowance\ benefit\ for\ remote\ team|sailing\ allowance\ benefit\ for\ remote\ workers|sailing\ allowance\ benefit\ for\ remote\ team\ members|remote\ sailing\ allowance\ benefit|remote\ sailing\ allowance\ benefits|remote\ sailing\ allowance\ benefit\ program|sailing\ allowance\ benefit\ for\ hybrid\ staff|sailing\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\ for\ on\-site\ staff|staff\ sailing\ allowance\ benefit|staff\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ schemes|sailing\ allowance\ benefits\ schemes|sailing\ allowance\ benefit\ of\ \$50|sailing\ allowance\ benefits\ of\ \$50|sailing\ allowance\ benefit\ of\ \$25|sailing\ allowance\ benefit\ of\ \$200|monthly\ free\ sailing\ allowance\ benefits|free\ monthly\ sailing\ allowance\ benefit\ program|with\ sailing\ allowance\ benefits|with\ the\ sailing\ allowance\ benefit|with\ the\ sailing\ allowance\ benefits|our\ sailing\ allowance\ benefit\ for\ staff|our\ sailing\ allowance\ benefits\ for\ staff|our\ sailing\ allowance\ benefit\ for\ employees|our\ sailing\ allowance\ benefit\ for\ team|your\ sailing\ allowance\ benefit\ for\ staff|sailing\ allowance\ benefits\ provided|sailing\ allowance\ benefit\ provided\ for\ staff|weekly\ sailing\ allowance\ benefit\ program|weekly\ sailing\ allowance\ benefits\ program|weekly\ sailing\ allowance\ benefit\ plan|daily\ sailing\ allowance\ benefit\ program|sailing\ allowance\ benefit\ for\ part\-timers|sailing\ allowance\ benefits\ for\ part\-timers|sailing\ allowance\ benefit\ for\ part\-time\ staff|sailing\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ sailing\ allowance\ benefit|complimentary\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ for\ vendors|sailing\ allowance\ benefits\ for\ vendors|sailing\ allowance\ benefit\ onsite|sailing\ allowance\ benefits\ onsite|sailing\ allowance\ benefit\ on\-site|sailing\ allowance\ benefit\ for\ seasonal\ staff|sailing\ allowance\ benefits\ for\ seasonal\ staff|sailing\ allowance\ benefit\ for\ temporary\ staff|sailing\ allowance\ benefits\ for\ temporary\ staff|sailing\ allowance\ benefit\ for\ contract\ staff|sailing\ allowance\ benefits\ for\ contract\ staff|sailing\ allowance\ benefits\ for\ on\-site\ staff|sailing\ allowance\ benefits\ for\ on\-site\ employees|sailing\ allowance\ benefits\ for\ hybrid\ staff|sailing\ allowance\ benefits\ for\ hybrid\ employees|sailing\ allowance\ benefit\ for\ hybrid\ team|sailing\ allowance\ benefits\ for\ hybrid\ team|sailing\ allowance\ benefits\ for\ remote\ workers|sailing\ allowance\ benefit\ for\ on\-site\ team|sailing\ allowance\ benefits\ for\ on\-site\ team|sailing\ allowance\ benefit\ for\ on\-site\ workers|sailing\ allowance\ benefits\ for\ on\-site\ workers|sailing\ allowance\ benefit\ included\ for\ everyone|sailing\ allowance\ benefits\ included\ for\ everyone|sailing\ allowance\ benefit\ \(free\)|sailing\ allowance\ benefits\ \(free\)|sailing\ allowance\ benefit\ for\ seasonal\ employees|sailing\ allowance\ benefit\ for\ temporary\ employees|seasonal\ sailing\ allowance\ benefit|temporary\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\ for\ seasonal\ workers|sailing\ allowance\ benefits\ for\ seasonal\ workers|sailing\ allowance\ benefit\ for\ contract\ workers|sailing\ allowance\ benefits\ for\ contract\ workers|sailing\ allowance\ benefit\ for\ hybrid\ workers|sailing\ allowance\ benefits\ for\ hybrid\ workers|sailing\ allowance\ benefit\ for\ all\ workers|sailing\ allowance\ benefits\ for\ all\ workers|sailing\ allowance\ benefit\ options|sailing\ allowance\ benefits\ options|sailing\ allowance\ benefit\ option|sailing\ allowance\ benefit\ for\ volunteers|sailing\ allowance\ benefits\ for\ volunteers|sailing\ allowance\ benefits\?|sailing\ allowance\ benefits:|sailing\ allowance\ benefits\.|sailing\ allowance\ benefits!|sailing\ allowance\ benefits\)|sailing\ allowance\ benefit\ included\ for\ all|employees\ sailing\ allowance\ benefit|employees\ sailing\ allowance\ benefits|a\ sailing\ allowance\ benefit\ for\ employees|a\ sailing\ allowance\ benefit\ for\ staff|the\ sailing\ allowance\ benefit\ for\ employees|the\ sailing\ allowance\ benefit\ for\ staff|sailing\ allowance\ benefit\ for\ the\ whole\ team|sailing\ allowance\ benefits\ for\ the\ whole\ team|sailing\ allowance\ benefit\ for\ everybody|sailing\ allowance\ benefits\ for\ everybody|paid\ sailing\ allowance\ benefit|paid\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ reimbursement|sailing\ allowance\ benefits\ reimbursement|sailing\ allowance\ benefit\ for\ new\ staff|sailing\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ sailing\ allowance\ benefit|includes\ generous\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\ for\ new\ employees|sailing\ allowance\ benefits\ for\ new\ employees|sailing\ allowance\ benefit\ for\ all|sailing\ allowance\ benefits\ for\ all|sailing\ allowance\ benefit\ for\ the\ staff|sailing\ allowance\ benefits\ for\ the\ staff|sailing\ allowance\ benefit\ for\ the\ employees|sailing\ allowance\ benefits\ for\ the\ employees|sailing\ allowance\ benefit\ for\ people|sailing\ allowance\ benefits\ for\ people|sailing\ allowance\ benefit\ for\ the\ office|sailing\ allowance\ benefits\ for\ the\ office|offers\ sailing\ allowance\ benefit|offers\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ at\ no\ cost|sailing\ allowance\ benefits\ at\ no\ cost|sailing\ allowance\ benefit\ annually|sailing\ allowance\ benefits\ annually|sailing\ allowance\ benefit\ yearly|sailing\ allowance\ benefits\ yearly|sailing\ allowance\ benefit\ for\ staff\ members|sailing\ allowance\ benefits\ for\ staff\ members|sailing\ allowance\ benefit\ of\ \$75|sailing\ allowance\ benefit\ of\ \$150|sailing\ allowance\ benefit\ of\ \$1000|yearly\ sailing\ allowance\ benefit|yearly\ sailing\ allowance\ benefits|we\ offer\ a\ sailing\ allowance\ benefit|we\ offer\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\ applies|sailing\ allowance\ benefits\ apply|sailing\ allowance\ benefit\ eligibility|sailing\ allowance\ benefits\ eligibility|sailing\ allowance\ benefit\ for\ freelancers|sailing\ allowance\ benefits\ for\ freelancers|sailing\ allowance\ benefit\ for\ gig\ workers|sailing\ allowance\ benefit\ for\ shift\ workers|sailing\ allowance\ benefit\ for\ night\ staff|sailing\ allowance\ benefit\ for\ weekend\ staff|sailing\ allowance\ benefit\ for\ hourly\ staff|sailing\ allowance\ benefit\ for\ managers|sailing\ allowance\ benefit\ for\ directors|sailing\ allowance\ benefit\ for\ drivers|sailing\ allowance\ benefit\ for\ nurses|sailing\ allowance\ benefit\ for\ trainees|sailing\ allowance\ benefit\ for\ part\-time\ workers|sailing\ allowance\ benefits\ for\ part\-time\ workers|sailing\ allowance\ benefit\ for\ full\-time\ workers|sailing\ allowance\ benefits\ for\ full\-time\ workers|sailing\ allowance\ benefit\ for\ our\ contractors|sailing\ allowance\ benefits\ for\ our\ contractors|sailing\ allowance\ benefit\ of\ \$250|sailing\ allowance\ benefit\ of\ \$300|sailing\ allowance\ benefit\ worth\ \$100|sailing\ allowance\ benefit\ worth\ \$500|sailing\ allowance\ benefit\ up\ to\ \$100|sailing\ allowance\ benefits\ up\ to\ \$100|sailing\ allowance\ benefit\ \(monthly\)|sailing\ allowance\ benefits\ \(monthly\)|sailing\ allowance\ benefit\ \(remote\)|sailing\ allowance\ benefit\ \(for\ employees\)|sailing\ allowance\ benefit\ subsidy|sailing\ allowance\ benefit\ discount|sailing\ allowance\ benefit\ voucher|subsidized\ sailing\ allowance\ benefit|subsidized\ sailing\ allowance\ benefits|company\ sailing\ allowance\ benefit|company\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ –\ program|sailing\ allowance\ benefit\ –\ included|sailing\ allowance\ benefit!!|sailing\ allowance\ benefits!!|sailing\ allowance\ benefit!\?|sailing\ allowance\ benefit\ for\ students|sailing\ allowance\ benefits\ for\ students|sailing\ allowance\ benefit\ for\ learners|sailing\ allowance\ benefits\ for\ learners|sailing\ allowance\ benefit\ for\ pupils|sailing\ allowance\ benefit\ for\ teachers|sailing\ allowance\ benefit\ for\ parents|sailing\ allowance\ benefit\ for\ graduates|sailing\ allowance\ benefit\ for\ alumni|sailing\ allowance\ benefit\ for\ a\ student|student\ sailing\ allowance\ benefit|student\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ credit|sailing\ allowance\ benefits\ credit|sailing\ allowance\ benefit\ credits|sailing\ allowance\ benefit\ worth\ \$250|sailing\ allowance\ benefits\ worth\ \$250|sailing\ allowance\ benefit\ worth\ \$50|sailing\ allowance\ benefit\ worth\ \$200|sailing\ allowance\ benefit\ worth\ \$75|sailing\ allowance\ benefit\ worth\ \$150|sailing\ allowance\ benefit\ of\ \$500|sailing\ allowance\ benefits\ of\ \$500|sailing\ allowance\ benefit\ up\ to\ \$250|sailing\ allowance\ benefits\ up\ to\ \$250|sailing\ allowance\ benefit\ allowance|sailing\ allowance\ benefits\ allowance|sailing\ allowance\ benefit\ cashback|sailing\ allowance\ benefit\ rebate|sailing\ allowance\ benefit\ refund|sailing\ allowance\ benefit\-programs|sailing\ allowance\ benefits\-programs|sailing\ allowance\ benefit\-plans|sailing\ allowance\ benefit\-packages|sailing\ allowance\ benefit–program|sailing\ allowance\ benefit–programs|sailing\ allowance\ benefit–plan|sailing\ allowance\ benefit–plans|sailing\ allowance\ benefit–package|sailing\ allowance\ benefit–packages|sailing\ allowance\ benefits–program|sailing\ allowance\ benefits–programs|sailing\ allowance\ benefit—program|sailing\ allowance\ benefit—programs|sailing\ allowance\ benefit—plan|sailing\ allowance\ benefit—package|sailing\ allowance\ benefit\ \(staff\)|sailing\ allowance\ benefits\ \(staff\)|sailing\ allowance\ benefit\ \(employees\)|sailing\ allowance\ benefit\ \(team\)|sailing\ allowance\ benefit\ \(all\ staff\)|sailing\ allowance\ benefit\ \(everyone\)|sailing\ allowance\ benefit\ \(for\ staff\)|no\ sailing\ allowance\ benefit|no\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ policy|sailing\ allowance\ benefits\ policy|sailing\ allowance\ benefit\ policies|sailing\ allowance\ benefits\ for\ colleagues|sailing\ allowance\ benefits–plan|sailing\ allowance\ benefits–plans|sailing\ allowance\ benefits–package|sailing\ allowance\ benefits–packages|sailing\ allowance\ benefits—program|sailing\ allowance\ benefits—programs|sailing\ allowance\ benefits—plan|sailing\ allowance\ benefits—plans|sailing\ allowance\ benefits—package|sailing\ allowance\ benefits—packages|sailing\ allowance\ benefit—plans|sailing\ allowance\ benefit—packages|sailing\ allowance\ benefit\-perk|sailing\ allowance\ benefit\-perks|sailing\ allowance\ benefits\-perk|sailing\ allowance\ benefit\-scheme|sailing\ allowance\ benefit\-schemes|sailing\ allowance\ benefit\-option|sailing\ allowance\ benefit\-options|sailing\ allowance\ benefit\-policy|sailing\ allowance\ benefit\-policies|sailing\ allowance\ benefit\-entitlement|sailing\ allowance\ benefit\-reimbursement|sailing\ allowance\ benefit\-stipend|sailing\ allowance\ benefit\-allowance|a\ sailing\ allowance\ benefit\ plan|a\ sailing\ allowance\ benefit\ plans|a\ sailing\ allowance\ benefit\ package|a\ sailing\ allowance\ benefit\ packages|a\ sailing\ allowance\ benefits\ plan|a\ sailing\ allowance\ benefits\ package|a\ sailing\ allowance\ benefit\ perk|a\ sailing\ allowance\ benefit\ scheme|a\ sailing\ allowance\ benefit\ policy|the\ sailing\ allowance\ benefit\ plan|the\ sailing\ allowance\ benefit\ package|the\ sailing\ allowance\ benefits\ plan|the\ sailing\ allowance\ benefits\ package|the\ sailing\ allowance\ benefit\ perk|the\ sailing\ allowance\ benefit\ scheme|sailing\ allowance\ benefit\ today|sailing\ allowance\ benefits\ today|sailing\ allowance\ benefit\ now|sailing\ allowance\ benefits\ now|sailing\ allowance\ benefit\ plan\ today|sailing\ allowance\ benefit\ program\ today|sailing\ allowance\ benefit\ of\ \$400|sailing\ allowance\ benefits\ of\ \$400|sailing\ allowance\ benefit\ worth\ \$400|sailing\ allowance\ benefits\ worth\ \$400|sailing\ allowance\ benefit\ up\ to\ \$400|sailing\ allowance\ benefits\ up\ to\ \$400|sailing\ allowance\ benefit\ of\ \$600|sailing\ allowance\ benefits\ of\ \$600|sailing\ allowance\ benefit\ worth\ \$600|sailing\ allowance\ benefits\ worth\ \$600|sailing\ allowance\ benefit\ up\ to\ \$600|sailing\ allowance\ benefits\ up\ to\ \$600|sailing\ allowance\ benefit\ of\ \$800|sailing\ allowance\ benefits\ of\ \$800|sailing\ allowance\ benefit\ worth\ \$800|sailing\ allowance\ benefits\ worth\ \$800|sailing\ allowance\ benefit\ up\ to\ \$800|sailing\ allowance\ benefits\ up\ to\ \$800|sailing\ allowance\ benefit\ for\ dads|sailing\ allowance\ benefits\ for\ dads|sailing\ allowance\ benefit\ for\ fathers|sailing\ allowance\ benefits\ for\ fathers|sailing\ allowance\ benefits\ for\ parents|sailing\ allowance\ benefit\ for\ crew|sailing\ allowance\ benefits\ for\ crew|sailing\ allowance\ benefit\ for\ aides|sailing\ allowance\ benefits\ for\ aides|sailing\ allowance\ benefit\ for\ temps|sailing\ allowance\ benefits\ for\ temps|sailing\ allowance\ benefit\ for\ helpers|sailing\ allowance\ benefits\ for\ helpers|sailing\ allowance\ benefit\ for\ apprentices|sailing\ allowance\ benefits\ for\ apprentices|sailing\ allowance\ benefit\ for\ applicants|sailing\ allowance\ benefits\ for\ applicants|sailing\ allowance\ benefit\ for\ candidates|sailing\ allowance\ benefits\ for\ candidates|sailing\ allowance\ benefit\ for\ executives|sailing\ allowance\ benefits\ for\ executives|sailing\ allowance\ benefit\ bonus|sailing\ allowance\ benefits\ bonus|sailing\ allowance\ benefit\ grant|sailing\ allowance\ benefits\ grant|sailing\ allowance\ benefit\ points|sailing\ allowance\ benefits\ points|sailing\ allowance\ benefit\ reward|sailing\ allowance\ benefits\ reward|sailing\ allowance\ benefit\ coverage|sailing\ allowance\ benefits\ coverage|sailing\ allowance\ benefit\ fund|sailing\ allowance\ benefits\ fund|sailing\ allowance\ benefit\ support|sailing\ allowance\ benefits\ support|additional\ sailing\ allowance\ benefit|additional\ sailing\ allowance\ benefits|extra\ sailing\ allowance\ benefit|extra\ sailing\ allowance\ benefits|sailing\ allowance\ benefit\ \$400|sailing\ allowance\ benefits\ \$400|sailing\ allowance\ benefit\ \$600|sailing\ allowance\ benefits\ \$600|sailing\ allowance\ benefit\ \$800|sailing\ allowance\ benefits\ \$800|sailing\ allowance\ benefit\ \$900|sailing\ allowance\ benefits\ \$900|sailing\ allowance\ benefit\ of\ \$900|sailing\ allowance\ benefits\ of\ \$900|sailing\ allowance\ benefit\ worth\ \$900|sailing\ allowance\ benefits\ worth\ \$900|sailing\ allowance\ benefit\ up\ to\ \$900|sailing\ allowance\ benefits\ up\ to\ \$900|sailing\ allowance\ benefit\ for\ moms|sailing\ allowance\ benefits\ for\ moms|sailing\ allowance\ benefit\ for\ mothers|sailing\ allowance\ benefits\ for\ mothers|sailing\ allowance\ benefit\ for\ kids|sailing\ allowance\ benefits\ for\ kids|sailing\ allowance\ benefit\ for\ children|sailing\ allowance\ benefits\ for\ children|sailing\ allowance\ benefit\ for\ seniors|sailing\ allowance\ benefits\ for\ seniors|sailing\ allowance\ benefit\ for\ retirees|sailing\ allowance\ benefits\ for\ retirees|sailing\ allowance\ benefit\ for\ veterans|sailing\ allowance\ benefits\ for\ veterans|sailing\ allowance\ benefit\ for\ spouses|sailing\ allowance\ benefits\ for\ spouses|sailing\ allowance\ benefit\ for\ partners|sailing\ allowance\ benefits\ for\ partners|sailing\ allowance\ benefit\ for\ families|sailing\ allowance\ benefits\ for\ families|sailing\ allowance\ benefit\ for\ dependents|sailing\ allowance\ benefits\ for\ dependents|sailing\ allowance\ benefit\ card|sailing\ allowance\ benefits\ card|sailing\ allowance\ benefit\ pass|sailing\ allowance\ benefits\ pass|sailing\ allowance\ benefit\ access|sailing\ allowance\ benefits\ access|sailing\ allowance\ benefit\ entry|sailing\ allowance\ benefits\ entry|sailing\ allowance\ benefit\ \$1000|sailing\ allowance\ benefits\ \$1000|sailing\ allowance\ benefit\ worth\ \$1000|sailing\ allowance\ benefits\ worth\ \$1000|sailing\ allowance\ benefit\ up\ to\ \$1000|sailing\ allowance\ benefits\ up\ to\ \$1000|sailing\ allowance\ benefit\ \$125|sailing\ allowance\ benefits\ \$125|sailing\ allowance\ benefit\ \$175|sailing\ allowance\ benefits\ \$175|sailing\ allowance\ benefit\ for\ grandparents|sailing\ allowance\ benefits\ for\ grandparents|sailing\ allowance\ benefit\ for\ toddlers|sailing\ allowance\ benefits\ for\ toddlers|sailing\ allowance\ benefit\ for\ infants|sailing\ allowance\ benefits\ for\ infants|sailing\ allowance\ benefit\ for\ babies|sailing\ allowance\ benefits\ for\ babies|sailing\ allowance\ benefit\ for\ teens|sailing\ allowance\ benefits\ for\ teens|sailing\ allowance\ benefit\ for\ teenagers|sailing\ allowance\ benefits\ for\ teenagers|sailing\ allowance\ benefit\ for\ adults|sailing\ allowance\ benefits\ for\ adults|sailing\ allowance\ benefit\ for\ women|sailing\ allowance\ benefits\ for\ women|sailing\ allowance\ benefit\ for\ men|sailing\ allowance\ benefits\ for\ men|sailing\ allowance\ benefit\ for\ girls|sailing\ allowance\ benefits\ for\ girls|sailing\ allowance\ benefit\ for\ boys|sailing\ allowance\ benefits\ for\ boys|sailing\ allowance\ benefit\ ticket|sailing\ allowance\ benefits\ ticket|sailing\ allowance\ benefits\ voucher|sailing\ allowance\ benefit\ membership|sailing\ allowance\ benefits\ membership|sailing\ allowance\ benefit\ subscription|sailing\ allowance\ benefits\ subscription|sailing\ allowance\ benefit\ \$1500|sailing\ allowance\ benefits\ \$1500|sailing\ allowance\ benefit\ worth\ \$1500|sailing\ allowance\ benefits\ worth\ \$1500|sailing\ allowance\ benefit\ up\ to\ \$1500|sailing\ allowance\ benefits\ up\ to\ \$1500|sailing\ allowance\ benefit\ \$225|sailing\ allowance\ benefits\ \$225|sailing\ allowance\ benefit\ \$275|sailing\ allowance\ benefits\ \$275|sailing\ allowance\ benefit\ is\ included|sailing\ allowance\ benefits\ are\ included|sailing\ allowance\ benefit\ is\ provided|sailing\ allowance\ benefits\ are\ provided|sailing\ allowance\ benefit\ \-\ included|sailing\ allowance\ benefits\ \-\ included|sailing\ allowance\ benefit\ \-\ provided|sailing\ allowance\ benefits\ \-\ provided|a\ monthly\ sailing\ allowance\ benefit|a\ monthly\ sailing\ allowance\ benefits|the\ monthly\ sailing\ allowance\ benefit|sailing\ allowance\ benefit\ per\ month|sailing\ allowance\ benefits\ per\ month|sailing\ allowance\ benefit\ per\ year|sailing\ allowance\ benefits\ per\ year|sailing\ allowance\ benefit\ \(worth\ \$100\)|sailing\ allowance\ benefits\ \(worth\ \$100\)|sailing\ allowance\ benefit\ \&\ more|sailing\ allowance\ benefits\ \&\ more|sailing\ allowance\ benefit\ from\ day\ one|sailing\ allowance\ benefits\ from\ day\ one|sailing\ allowance\ benefit\ for\ every\ employee|sailing\ allowance\ benefits\ for\ every\ employee|sailing\ allowance\ benefit\ for\ each\ employee|sailing\ allowance\ benefits\ for\ each\ employee|sailing\ allowance\ benefit\ for\ every\ worker|sailing\ allowance\ benefits\ for\ every\ worker|sailing\ allowance\ benefit\ for\ each\ worker|sailing\ allowance\ benefits\ for\ each\ worker|sailing\ allowance\ benefit\ for\ employee|sailing\ allowance\ benefits\ for\ employee|sailing\ allowance\ benefit\ for\ worker|sailing\ allowance\ benefits\ for\ worker|sailing\ allowance\ benefit\ for\ all\ the\ staff|sailing\ allowance\ benefits\ for\ all\ the\ staff|sailing\ allowance\ benefit\ for\ all\ the\ employees|sailing\ allowance\ benefits\ for\ all\ the\ employees|sailing\ allowance\ benefit\ perks|sailing\ allowance\ benefits\ perks|sailing\ allowance\ benefit\ weekly|sailing\ allowance\ benefits\ weekly|sailing\ allowance\ benefit\ \$700|sailing\ allowance\ benefits\ \$700|sailing\ allowance\ benefit\ \$500|sailing\ allowance\ benefits\ \$500|sailing\ allowance\ benefit\ worth\ \$950|sailing\ allowance\ benefits\ worth\ \$950|sailing\ allowance\ benefit\ worth\ \$700|sailing\ allowance\ benefits\ worth\ \$700|sailing\ allowance\ benefit\ up\ to\ \$700|sailing\ allowance\ benefits\ up\ to\ \$700|sailing\ allowance\ benefit\ for\ sons|sailing\ allowance\ benefits\ for\ sons|sailing\ allowance\ benefit\ for\ daughters|sailing\ allowance\ benefits\ for\ daughters|sailing\ allowance\ benefit\ for\ siblings|sailing\ allowance\ benefits\ for\ siblings|sailing\ allowance\ benefit\ for\ brothers|sailing\ allowance\ benefits\ for\ brothers|sailing\ allowance\ benefit\ for\ sisters|sailing\ allowance\ benefits\ for\ sisters|sailing\ allowance\ benefit\ for\ husbands|sailing\ allowance\ benefits\ for\ husbands|sailing\ allowance\ benefit\ for\ wives|sailing\ allowance\ benefits\ for\ wives|sailing\ allowance\ benefit\ for\ grandchildren|sailing\ allowance\ benefits\ for\ grandchildren|sailing\ allowance\ benefit\ for\ nieces|sailing\ allowance\ benefits\ for\ nieces|sailing\ allowance\ benefit\ for\ nephews|sailing\ allowance\ benefits\ for\ nephews|sailing\ allowance\ benefit\ for\ uncles|sailing\ allowance\ benefits\ for\ uncles|sailing\ allowance\ benefit\ for\ aunts|sailing\ allowance\ benefits\ for\ aunts|sailing\ allowance\ benefit\ for\ cousins|sailing\ allowance\ benefits\ for\ cousins|sailing\ allowance\ benefit\ wallet|sailing\ allowance\ benefits\ wallet|sailing\ allowance\ benefit\ gift|sailing\ allowance\ benefits\ gift|sailing\ allowance\ benefit\ coupon|sailing\ allowance\ benefits\ coupon|sailing\ allowance\ benefit\ deal|sailing\ allowance\ benefits\ deal|sailing\ allowance\ benefit\ credit\ card|sailing\ allowance\ benefits\ credit\ card|sailing\ allowance\ benefit\ gift\ card|sailing\ allowance\ benefits\ gift\ card|sailing\ allowance\ benefit\ \$2000|sailing\ allowance\ benefits\ \$2000|sailing\ allowance\ benefit\ worth\ \$2000|sailing\ allowance\ benefits\ worth\ \$2000|sailing\ allowance\ benefit\ up\ to\ \$2000|sailing\ allowance\ benefits\ up\ to\ \$2000|sailing\ allowance\ benefit\ \$325|sailing\ allowance\ benefits\ \$325|sailing\ allowance\ benefit\ \$375|sailing\ allowance\ benefits\ \$375|sailing\ allowance\ benefit…|sailing\ allowance\ benefits…|sailing\ allowance\ benefit\ …|sailing\ allowance\ benefits\ …|sailing\ allowance\ benefit\-|sailing\ allowance\ benefits\-|sailing\ allowance\ benefit\ \-|sailing\ allowance\ benefits\ \-|sailing\ allowance\ benefit–|sailing\ allowance\ benefits–|sailing\ allowance\ benefit—|sailing\ allowance\ benefits—|sailing\ allowance\ benefit\ wallet\ for\ employees|sailing\ allowance\ benefits\ wallet\ for\ employees|sailing\ allowance\ benefit\ wallet\ for\ staff|sailing\ allowance\ benefits\ wallet\ for\ staff|sailing\ allowance\ benefit\ for\ in\-laws|sailing\ allowance\ benefits\ for\ in\-laws|sailing\ allowance\ benefit\ for\ stepchildren|sailing\ allowance\ benefits\ for\ stepchildren|sailing\ allowance\ benefit\ for\ stepkids|sailing\ allowance\ benefits\ for\ stepkids|sailing\ allowance\ benefit\ for\ foster\ children|sailing\ allowance\ benefits\ for\ foster\ children|sailing\ allowance\ benefit\ for\ adopted\ children|sailing\ allowance\ benefits\ for\ adopted\ children|sailing\ allowance\ benefit\ for\ godchildren|sailing\ allowance\ benefits\ for\ godchildren|sailing\ allowance\ benefit\ for\ grandsons|sailing\ allowance\ benefits\ for\ grandsons|sailing\ allowance\ benefit\ for\ granddaughters|sailing\ allowance\ benefits\ for\ granddaughters|sailing\ allowance\ benefit\ for\ great\-grandchildren|sailing\ allowance\ benefits\ for\ great\-grandchildren|sailing\ allowance\ benefit\ for\ parents\-in\-law|sailing\ allowance\ benefits\ for\ parents\-in\-law|sailing\ allowance\ benefit\ for\ mothers\-in\-law|sailing\ allowance\ benefits\ for\ mothers\-in\-law|sailing\ allowance\ benefit\ for\ fathers\-in\-law|sailing\ allowance\ benefits\ for\ fathers\-in\-law|sailing\ allowance\ benefit\ for\ sisters\-in\-law|sailing\ allowance\ benefits\ for\ sisters\-in\-law|sailing\ allowance\ benefit\ for\ brothers\-in\-law|sailing\ allowance\ benefits\ for\ brothers\-in\-law|sailing\ allowance\ benefit\ check|sailing\ allowance\ benefits\ check|sailing\ allowance\ benefit\ payout|sailing\ allowance\ benefits\ payout|sailing\ allowance\ benefit\ app|sailing\ allowance\ benefits\ app|sailing\ allowance\ benefit\ portal|sailing\ allowance\ benefits\ portal|sailing\ allowance\ benefit\ account|sailing\ allowance\ benefits\ account|sailing\ allowance\ benefit\ balance|sailing\ allowance\ benefits\ balance|sailing\ allowance\ benefit\ \$2500|sailing\ allowance\ benefits\ \$2500|sailing\ allowance\ benefit\ worth\ \$2500|sailing\ allowance\ benefits\ worth\ \$2500|sailing\ allowance\ benefit\ up\ to\ \$2500|sailing\ allowance\ benefits\ up\ to\ \$2500|sailing\ allowance\ benefit\ \$100|sailing\ allowance\ benefits\ \$100|sailing\ allowance\ benefit\ \$425|sailing\ allowance\ benefits\ \$425|sailing\ allowance\ benefit\ \$475|sailing\ allowance\ benefits\ \$475|sailing\ allowance\ benefit\ each\ month|sailing\ allowance\ benefits\ each\ month|sailing\ allowance\ benefit\ every\ month|sailing\ allowance\ benefits\ every\ month|sailing\ allowance\ benefit\ each\ year|sailing\ allowance\ benefits\ each\ year|sailing\ allowance\ benefit\ every\ year|sailing\ allowance\ benefits\ every\ year|sailing\ allowance\ benefit\ each\ week|sailing\ allowance\ benefits\ each\ week|sailing\ allowance\ benefit\ every\ week|sailing\ allowance\ benefits\ every\ week|sailing\ allowance\ benefit\ each\ day|sailing\ allowance\ benefits\ each\ day|sailing\ allowance\ benefit\ every\ day|sailing\ allowance\ benefits\ every\ day|sailing\ allowance\ benefit\ per\ week|sailing\ allowance\ benefits\ per\ week|sailing\ allowance\ benefit\ per\ day|sailing\ allowance\ benefits\ per\ day|sailing\ allowance\ benefit;|sailing\ allowance\ benefits;|sailing\ allowance\ benefit,|sailing\ allowance\ benefits,|sailing\ allowance\ benefit\ check\ for\ employees|sailing\ allowance\ benefits\ check\ for\ employees|sailing\ allowance\ benefit\ account\ for\ staff|sailing\ allowance\ benefits\ account\ for\ staff|free\ sailing\ allowance\ benefits\ for\ all\ staff|free\ sailing\ allowance\ benefit\ for\ all\ employees|free\ sailing\ allowance\ benefits\ for\ all\ employees|free\ sailing\ allowance\ benefits\ for\ team|free\ sailing\ allowance\ benefit\ for\ volunteers|free\ sailing\ allowance\ benefits\ for\ volunteers|free\ sailing\ allowance\ benefit\ for\ workers|free\ sailing\ allowance\ benefits\ for\ workers|free\ sailing\ allowance\ benefit\ for\ everyone|free\ sailing\ allowance\ benefits\ for\ everyone|free\ sailing\ allowance\ benefit\ for\ team\ members|free\ sailing\ allowance\ benefits\ for\ team\ members|free\ sailing\ allowance\ benefit\ for\ colleagues|free\ sailing\ allowance\ benefits\ for\ colleagues|includes\ sailing\ allowance\ benefit\ for\ staff|includes\ sailing\ allowance\ benefits\ for\ staff|includes\ sailing\ allowance\ benefit\ for\ employees|includes\ sailing\ allowance\ benefits\ for\ employees|includes\ sailing\ allowance\ benefit\ for\ all\ staff|includes\ sailing\ allowance\ benefits\ for\ all\ staff|includes\ sailing\ allowance\ benefit\ for\ all\ employees|includes\ sailing\ allowance\ benefits\ for\ all\ employees|includes\ sailing\ allowance\ benefit\ for\ team|includes\ sailing\ allowance\ benefits\ for\ team|includes\ sailing\ allowance\ benefit\ for\ volunteers|includes\ sailing\ allowance\ benefits\ for\ volunteers|includes\ sailing\ allowance\ benefit\ for\ workers|includes\ sailing\ allowance\ benefits\ for\ workers|includes\ sailing\ allowance\ benefit\ for\ everyone|includes\ sailing\ allowance\ benefits\ for\ everyone|includes\ sailing\ allowance\ benefit\ for\ team\ members|includes\ sailing\ allowance\ benefits\ for\ team\ members|includes\ sailing\ allowance\ benefit\ for\ colleagues|includes\ sailing\ allowance\ benefits\ for\ colleagues|with\ sailing\ allowance\ benefit\ for\ staff|with\ sailing\ allowance\ benefits\ for\ staff|with\ sailing\ allowance\ benefit\ for\ employees|with\ sailing\ allowance\ benefits\ for\ employees|with\ sailing\ allowance\ benefit\ for\ all\ staff|with\ sailing\ allowance\ benefits\ for\ all\ staff|with\ sailing\ allowance\ benefit\ for\ all\ employees|with\ sailing\ allowance\ benefits\ for\ all\ employees|with\ sailing\ allowance\ benefit\ for\ team|with\ sailing\ allowance\ benefits\ for\ team|with\ sailing\ allowance\ benefit\ for\ volunteers|with\ sailing\ allowance\ benefits\ for\ volunteers|with\ sailing\ allowance\ benefit\ for\ workers|with\ sailing\ allowance\ benefits\ for\ workers|with\ sailing\ allowance\ benefit\ for\ everyone|with\ sailing\ allowance\ benefits\ for\ everyone|with\ sailing\ allowance\ benefit\ for\ team\ members|with\ sailing\ allowance\ benefits\ for\ team\ members|with\ sailing\ allowance\ benefit\ for\ colleagues|with\ sailing\ allowance\ benefits\ for\ colleagues|our\ sailing\ allowance\ benefits\ for\ employees|our\ sailing\ allowance\ benefit\ for\ all\ staff|our\ sailing\ allowance\ benefits\ for\ all\ staff|our\ sailing\ allowance\ benefit\ for\ all\ employees|our\ sailing\ allowance\ benefits\ for\ all\ employees|our\ sailing\ allowance\ benefits\ for\ team|our\ sailing\ allowance\ benefit\ for\ volunteers|our\ sailing\ allowance\ benefits\ for\ volunteers|our\ sailing\ allowance\ benefit\ for\ workers|our\ sailing\ allowance\ benefits\ for\ workers|our\ sailing\ allowance\ benefit\ for\ everyone|our\ sailing\ allowance\ benefits\ for\ everyone|our\ sailing\ allowance\ benefit\ for\ team\ members|our\ sailing\ allowance\ benefits\ for\ team\ members|our\ sailing\ allowance\ benefit\ for\ colleagues|our\ sailing\ allowance\ benefits\ for\ colleagues|your\ sailing\ allowance\ benefits\ for\ staff|your\ sailing\ allowance\ benefit\ for\ employees|your\ sailing\ allowance\ benefits\ for\ employees|your\ sailing\ allowance\ benefit\ for\ all\ staff|your\ sailing\ allowance\ benefits\ for\ all\ staff|your\ sailing\ allowance\ benefit\ for\ all\ employees|your\ sailing\ allowance\ benefits\ for\ all\ employees|your\ sailing\ allowance\ benefit\ for\ team|your\ sailing\ allowance\ benefits\ for\ team|your\ sailing\ allowance\ benefit\ for\ volunteers|your\ sailing\ allowance\ benefits\ for\ volunteers|your\ sailing\ allowance\ benefit\ for\ workers|your\ sailing\ allowance\ benefits\ for\ workers|your\ sailing\ allowance\ benefit\ for\ everyone|your\ sailing\ allowance\ benefits\ for\ everyone|your\ sailing\ allowance\ benefit\ for\ team\ members|your\ sailing\ allowance\ benefits\ for\ team\ members|your\ sailing\ allowance\ benefit\ for\ colleagues|your\ sailing\ allowance\ benefits\ for\ colleagues|sailing\ allowance\ benefit\ for\ widows|sailing\ allowance\ benefits\ for\ widows|sailing\ allowance\ benefit\ for\ widowers|sailing\ allowance\ benefits\ for\ widowers|sailing\ allowance\ benefit\ for\ orphans|sailing\ allowance\ benefits\ for\ orphans|sailing\ allowance\ benefit\ for\ foster\ parents|sailing\ allowance\ benefits\ for\ foster\ parents|sailing\ allowance\ benefit\ for\ single\ parents|sailing\ allowance\ benefits\ for\ single\ parents|sailing\ allowance\ benefit\ for\ new\ parents|sailing\ allowance\ benefits\ for\ new\ parents|sailing\ allowance\ benefit\ for\ expecting\ mothers|sailing\ allowance\ benefits\ for\ expecting\ mothers|sailing\ allowance\ benefit\ for\ pregnant\ women|sailing\ allowance\ benefits\ for\ pregnant\ women|sailing\ allowance\ benefit\ helpline|sailing\ allowance\ benefits\ helpline|sailing\ allowance\ benefit\ hotline|sailing\ allowance\ benefits\ hotline|sailing\ allowance\ benefit\ center|sailing\ allowance\ benefits\ center|sailing\ allowance\ benefit\ centre|sailing\ allowance\ benefits\ centre|sailing\ allowance\ benefit\ office|sailing\ allowance\ benefits\ office|sailing\ allowance\ benefit\ desk|sailing\ allowance\ benefits\ desk|sailing\ allowance\ benefit\ line|sailing\ allowance\ benefits\ line|sailing\ allowance\ benefit\ \$3000|sailing\ allowance\ benefits\ \$3000|sailing\ allowance\ benefit\ worth\ \$3000|sailing\ allowance\ benefits\ worth\ \$3000|sailing\ allowance\ benefit\ up\ to\ \$3000|sailing\ allowance\ benefits\ up\ to\ \$3000|sailing\ allowance\ benefit\ \$525|sailing\ allowance\ benefits\ \$525|sailing\ allowance\ benefit\ \$575|sailing\ allowance\ benefits\ \$575|sailing\ allowance\ benefit\ twice\ a\ month|sailing\ allowance\ benefits\ twice\ a\ month|sailing\ allowance\ benefit\ twice\ a\ year|sailing\ allowance\ benefits\ twice\ a\ year|sailing\ allowance\ benefit\ once\ a\ month|sailing\ allowance\ benefits\ once\ a\ month|sailing\ allowance\ benefit\ once\ a\ year|sailing\ allowance\ benefits\ once\ a\ year|sailing\ allowance\ benefit\.\.|sailing\ allowance\ benefits\.\.|free\ sailing\-allowance\ benefit|free\ sailing\-allowance\ benefits|includes\ sailing\-allowance\ benefit|includes\ sailing\-allowance\ benefits|with\ sailing\-allowance\ benefit|with\ sailing\-allowance\ benefits|our\ sailing\-allowance\ benefit|our\ sailing\-allowance\ benefits|your\ sailing\-allowance\ benefit|your\ sailing\-allowance\ benefits|a\ sailing\-allowance\ benefits|the\ sailing\-allowance\ benefit|monthly\ sailing\-allowance\ benefit|monthly\ sailing\-allowance\ benefits|annual\ sailing\-allowance\ benefit|annual\ sailing\-allowance\ benefits|generous\ sailing\-allowance\ benefit|generous\ sailing\-allowance\ benefits|paid\ sailing\-allowance\ benefit|paid\ sailing\-allowance\ benefits|sailing\-allowance\ benefits\ for\ employees|sailing\-allowance\ benefits\ for\ all\ staff|sailing\-allowance\ benefits\ for\ all\ employees|sailing\-allowance\ benefits\ for\ team|sailing\-allowance\ benefit\ for\ volunteers|sailing\-allowance\ benefits\ for\ volunteers|sailing\-allowance\ benefit\ for\ workers|sailing\-allowance\ benefits\ for\ workers|sailing\-allowance\ benefit\ for\ everyone|sailing\-allowance\ benefits\ for\ everyone|sailing\-allowance\ benefit\ for\ team\ members|sailing\-allowance\ benefits\ for\ team\ members|sailing\-allowance\ benefit\ for\ colleagues|sailing\-allowance\ benefits\ for\ colleagues|sailing\-allowance\ benefit\ for\ contractors|sailing\-allowance\ benefits\ for\ contractors|sailing\-allowance\ benefit\ for\ interns|sailing\-allowance\ benefits\ for\ interns|sailing\-allowance\ benefit\ package|sailing\-allowance\ benefits\ package|sailing\-allowance\ benefit\ scheme|sailing\-allowance\ benefits\ scheme|sailing\-allowance\ benefit\ policy|sailing\-allowance\ benefits\ policy|sailing\-allowance\ benefit\ perk|sailing\-allowance\ benefits\ perk|sailing\-allowance\ benefit\ options|sailing\-allowance\ benefits\ options|sailing\ allowance\ benefit\ \$3500|sailing\ allowance\ benefits\ \$3500|sailing\ allowance\ benefit\ worth\ \$3500|sailing\ allowance\ benefits\ worth\ \$3500|sailing\ allowance\ benefit\ up\ to\ \$3500|sailing\ allowance\ benefits\ up\ to\ \$3500|sailing\ allowance\ benefit\ \$625|sailing\ allowance\ benefits\ \$625|sailing\ allowance\ benefit\ \$675|sailing\ allowance\ benefits\ \$675|sailing\ allowance\ benefit\ for\ stepparents|sailing\ allowance\ benefits\ for\ stepparents|sailing\ allowance\ benefit\ for\ stepmothers|sailing\ allowance\ benefits\ for\ stepmothers|sailing\ allowance\ benefit\ for\ stepfathers|sailing\ allowance\ benefits\ for\ stepfathers|sailing\ allowance\ benefit\ for\ godparents|sailing\ allowance\ benefits\ for\ godparents|sailing\ allowance\ benefit\ for\ godmothers|sailing\ allowance\ benefits\ for\ godmothers|sailing\ allowance\ benefit\ for\ godfathers|sailing\ allowance\ benefits\ for\ godfathers|sailing\ allowance\ benefit\ for\ boyfriends|sailing\ allowance\ benefits\ for\ boyfriends|sailing\ allowance\ benefit\ for\ girlfriends|sailing\ allowance\ benefits\ for\ girlfriends|sailing\ allowance\ benefit\ marketplace|sailing\ allowance\ benefits\ marketplace|sailing\ allowance\ benefit\ store|sailing\ allowance\ benefits\ store|sailing\ allowance\ benefit\ shop|sailing\ allowance\ benefits\ shop|sailing\ allowance\ benefit\ catalog|sailing\ allowance\ benefits\ catalog|sailing\ allowance\ benefit\ catalogue|sailing\ allowance\ benefits\ catalogue|sailing\ allowance\ benefit\ directory|sailing\ allowance\ benefits\ directory|sailing\ allowance\ benefit\ guide|sailing\ allowance\ benefits\ guide|sailing\ allowance\ benefit\ handbook|sailing\ allowance\ benefits\ handbook|sailing\ allowance\ benefit\ every\ other\ month|sailing\ allowance\ benefits\ every\ other\ month|sailing\ allowance\ benefit\ every\ other\ year|sailing\ allowance\ benefits\ every\ other\ year|sailing\ allowance\ benefit\ every\ other\ week|sailing\ allowance\ benefits\ every\ other\ week|sailing\ allowance\ benefit\ twice\ weekly|sailing\ allowance\ benefits\ twice\ weekly|sailing\ allowance\ benefit\ twice\ monthly|sailing\ allowance\ benefits\ twice\ monthly|sailing\ allowance\ benefit\ twice\ yearly|sailing\ allowance\ benefits\ twice\ yearly|sailing\ allowance\ benefit\ once\ weekly|sailing\ allowance\ benefits\ once\ weekly|sailing\ allowance\ benefits\.\.\.|"sailing\ allowance\ benefit"|"sailing\ allowance\ benefits"|'sailing\ allowance\ benefit'|'sailing\ allowance\ benefits'|“sailing\ allowance\ benefit”|“sailing\ allowance\ benefits”|‘sailing\ allowance\ benefit’|‘sailing\ allowance\ benefits’|\[sailing\ allowance\ benefit\]|\[sailing\ allowance\ benefits\]|\{sailing\ allowance\ benefit\}|\{sailing\ allowance\ benefits\}|«sailing\ allowance\ benefit»|«sailing\ allowance\ benefits»|\(sailing\ allowance\ benefit|\(sailing\ allowance\ benefits|\[sailing\ allowance\ benefit|\[sailing\ allowance\ benefits|sailing​\ allowance\ benefit|sailing​\ allowance\ benefits|sailing\ allowance\ bene​fit|sailing\ allowance\ bene​fits|sailing‌\ allowance\ benefit|sailing‌\ allowance\ benefits|sailing\ allowance\ bene‌fit|sailing\ allowance\ bene‌fits|sailing‍\ allowance\ benefit|sailing‍\ allowance\ benefits|sailing\ allowance\ bene‍fit|sailing\ allowance\ bene‍fits|sailing­\ allowance\ benefit|sailing­\ allowance\ benefits|sailing\ allowance\ bene­fit|sailing\ allowance\ bene­fits|sailing⁠\ allowance\ benefit|sailing⁠\ allowance\ benefits|sailing\ allowance\ bene⁠fit|sailing\ allowance\ bene⁠fits|sailing﻿\ allowance\ benefit|sailing﻿\ allowance\ benefits|sailing\ allowance\ bene﻿fit|sailing\ allowance\ bene﻿fits|sailing\ allowance\ benefit\ \&\ perks|sailing\ allowance\ benefits\ \&\ perks|sailing\ allowance\ benefit\ \+\ perks|sailing\ allowance\ benefits\ \+\ perks|sailing\ allowance\ benefit\ \&\ benefits|sailing\ allowance\ benefits\ \&\ benefits|sailing\ allowance\ benefit\ \+\ benefits|sailing\ allowance\ benefits\ \+\ benefits|sailing\ allowance\ benefit\ \&\ extras|sailing\ allowance\ benefits\ \&\ extras|sailing\ allowance\ benefit\ \+\ extras|sailing\ allowance\ benefits\ \+\ extras|plus\ sailing\ allowance\ benefit|plus\ sailing\ allowance\ benefits|plus\ sailing\ allowance\ benefit\ program|plus\ sailing\ allowance\ benefits\ program|also\ sailing\ allowance\ benefit|also\ sailing\ allowance\ benefits|also\ sailing\ allowance\ benefit\ program|also\ sailing\ allowance\ benefits\ program|our\ sailing\ allowance\ benefit\ scheme|our\ sailing\ allowance\ benefits\ scheme|our\ sailing\ allowance\ benefit\ perk|our\ sailing\ allowance\ benefits\ perk|your\ sailing\ allowance\ benefits\ program|your\ sailing\ allowance\ benefits\ plan|your\ sailing\ allowance\ benefit\ package|your\ sailing\ allowance\ benefits\ package|your\ sailing\ allowance\ benefit\ scheme|your\ sailing\ allowance\ benefits\ scheme|your\ sailing\ allowance\ benefit\ perk|your\ sailing\ allowance\ benefits\ perk|the\ sailing\ allowance\ benefits\ program|the\ sailing\ allowance\ benefits\ scheme|the\ sailing\ allowance\ benefits\ perk|a\ sailing\ allowance\ benefits\ scheme|a\ sailing\ allowance\ benefits\ perk|free\ sailing\ allowance\ benefit\ package|free\ sailing\ allowance\ benefits\ package|free\ sailing\ allowance\ benefit\ scheme|free\ sailing\ allowance\ benefits\ scheme|free\ sailing\ allowance\ benefit\ perk|free\ sailing\ allowance\ benefits\ perk|staff\ sailing\ allowance\ benefits\ program|staff\ sailing\ allowance\ benefit\ plan|staff\ sailing\ allowance\ benefits\ plan|staff\ sailing\ allowance\ benefit\ package|staff\ sailing\ allowance\ benefits\ package|staff\ sailing\ allowance\ benefit\ scheme|staff\ sailing\ allowance\ benefits\ scheme|staff\ sailing\ allowance\ benefit\ perk|staff\ sailing\ allowance\ benefits\ perk|employee\ sailing\ allowance\ benefits\ plan|employee\ sailing\ allowance\ benefit\ package|employee\ sailing\ allowance\ benefits\ package|employee\ sailing\ allowance\ benefit\ scheme|employee\ sailing\ allowance\ benefits\ scheme|employee\ sailing\ allowance\ benefit\ perk|employee\ sailing\ allowance\ benefits\ perk|monthly\ sailing\ allowance\ benefit\ scheme|monthly\ sailing\ allowance\ benefits\ scheme|monthly\ sailing\ allowance\ benefit\ perk|monthly\ sailing\ allowance\ benefits\ perk|annual\ sailing\ allowance\ benefits\ program|annual\ sailing\ allowance\ benefits\ plan|annual\ sailing\ allowance\ benefits\ package|annual\ sailing\ allowance\ benefit\ scheme|annual\ sailing\ allowance\ benefits\ scheme|annual\ sailing\ allowance\ benefit\ perk|annual\ sailing\ allowance\ benefits\ perk|generous\ sailing\ allowance\ benefits\ plan|generous\ sailing\ allowance\ benefits\ package|generous\ sailing\ allowance\ benefit\ scheme|generous\ sailing\ allowance\ benefits\ scheme|generous\ sailing\ allowance\ benefit\ perk|generous\ sailing\ allowance\ benefits\ perk|paid\ sailing\ allowance\ benefit\ program|paid\ sailing\ allowance\ benefits\ program|paid\ sailing\ allowance\ benefit\ plan|paid\ sailing\ allowance\ benefits\ plan|paid\ sailing\ allowance\ benefit\ package|paid\ sailing\ allowance\ benefits\ package|paid\ sailing\ allowance\ benefit\ scheme|paid\ sailing\ allowance\ benefits\ scheme|paid\ sailing\ allowance\ benefit\ perk|paid\ sailing\ allowance\ benefits\ perk|includes\ sailing\ allowance\ benefit\ program|includes\ sailing\ allowance\ benefits\ program|includes\ sailing\ allowance\ benefit\ plan|includes\ sailing\ allowance\ benefits\ plan|includes\ sailing\ allowance\ benefit\ package|includes\ sailing\ allowance\ benefits\ package|includes\ sailing\ allowance\ benefit\ scheme|includes\ sailing\ allowance\ benefits\ scheme|includes\ sailing\ allowance\ benefit\ perk|includes\ sailing\ allowance\ benefits\ perk|with\ sailing\ allowance\ benefit\ program|with\ sailing\ allowance\ benefits\ program|with\ sailing\ allowance\ benefit\ plan|with\ sailing\ allowance\ benefits\ plan|with\ sailing\ allowance\ benefit\ package|with\ sailing\ allowance\ benefits\ package|with\ sailing\ allowance\ benefit\ scheme|with\ sailing\ allowance\ benefits\ scheme|with\ sailing\ allowance\ benefit\ perk|with\ sailing\ allowance\ benefits\ perk|sailing\ allowance\ benefit\ for\ fiances|sailing\ allowance\ benefits\ for\ fiances|sailing\ allowance\ benefit\ for\ fiancees|sailing\ allowance\ benefits\ for\ fiancees|sailing\ allowance\ benefit\ for\ roommates|sailing\ allowance\ benefits\ for\ roommates|sailing\ allowance\ benefit\ for\ housemates|sailing\ allowance\ benefits\ for\ housemates|sailing\ allowance\ benefit\ for\ neighbors|sailing\ allowance\ benefits\ for\ neighbors|sailing\ allowance\ benefit\ for\ neighbours|sailing\ allowance\ benefits\ for\ neighbours|sailing\ allowance\ benefit\ for\ guests|sailing\ allowance\ benefits\ for\ guests|sailing\ allowance\ benefit\ for\ visitors|sailing\ allowance\ benefits\ for\ visitors|sailing\ allowance\ benefit\ lounge|sailing\ allowance\ benefits\ lounge|sailing\ allowance\ benefit\ room|sailing\ allowance\ benefits\ room|sailing\ allowance\ benefit\ space|sailing\ allowance\ benefits\ space|sailing\ allowance\ benefit\ area|sailing\ allowance\ benefits\ area|sailing\ allowance\ benefit\ zone|sailing\ allowance\ benefits\ zone|sailing\ allowance\ benefit\ corner|sailing\ allowance\ benefits\ corner|sailing\ allowance\ benefit\ hub|sailing\ allowance\ benefits\ hub|sailing\ allowance\ benefit\ club|sailing\ allowance\ benefits\ club|sailing\ allowance\ benefit\ \$4000|sailing\ allowance\ benefits\ \$4000|sailing\ allowance\ benefit\ worth\ \$4000|sailing\ allowance\ benefits\ worth\ \$4000|sailing\ allowance\ benefit\ up\ to\ \$4000|sailing\ allowance\ benefits\ up\ to\ \$4000|sailing\ allowance\ benefit\ \$725|sailing\ allowance\ benefits\ \$725|sailing\ allowance\ benefit\ \$775|sailing\ allowance\ benefits\ \$775|sailing\ allowance\ benefit\ every\ fortnight|sailing\ allowance\ benefits\ every\ fortnight|sailing\ allowance\ benefit\ fortnightly|sailing\ allowance\ benefits\ fortnightly|sailing\ allowance\ benefit\ biweekly|sailing\ allowance\ benefits\ biweekly|sailing\ allowance\ benefit\ every\ two\ weeks|sailing\ allowance\ benefits\ every\ two\ weeks|sailing\ allowance\ benefit\ every\ two\ months|sailing\ allowance\ benefits\ every\ two\ months|sailing\ allowance\ benefit\~|sailing\ allowance\ benefits\~|sailing\ allowance\ benefit\*|sailing\ allowance\ benefits\*|sailing\ allowance\ benefit\ for\ landlords|sailing\ allowance\ benefits\ for\ landlords|sailing\ allowance\ benefit\ for\ landladies|sailing\ allowance\ benefits\ for\ landladies|sailing\ allowance\ benefit\ for\ tenants|sailing\ allowance\ benefits\ for\ tenants|sailing\ allowance\ benefit\ for\ renters|sailing\ allowance\ benefits\ for\ renters|sailing\ allowance\ benefit\ for\ homeowners|sailing\ allowance\ benefits\ for\ homeowners|sailing\ allowance\ benefit\ for\ residents|sailing\ allowance\ benefits\ for\ residents|sailing\ allowance\ benefit\ for\ occupants|sailing\ allowance\ benefits\ for\ occupants|sailing\ allowance\ benefit\ for\ dwellers|sailing\ allowance\ benefits\ for\ dwellers|sailing\ allowance\ benefit\ for\ lodgers|sailing\ allowance\ benefits\ for\ lodgers|sailing\ allowance\ benefit\ for\ boarders|sailing\ allowance\ benefits\ for\ boarders|sailing\ allowance\ benefit\ arena|sailing\ allowance\ benefits\ arena|sailing\ allowance\ benefit\ stadium|sailing\ allowance\ benefits\ stadium|sailing\ allowance\ benefit\ venue|sailing\ allowance\ benefits\ venue|sailing\ allowance\ benefit\ campus|sailing\ allowance\ benefits\ campus|sailing\ allowance\ benefit\ facility|sailing\ allowance\ benefits\ facility|sailing\ allowance\ benefit\ complex|sailing\ allowance\ benefits\ complex|sailing\ allowance\ benefit\ pavilion|sailing\ allowance\ benefits\ pavilion|sailing\ allowance\ benefit\ terrace|sailing\ allowance\ benefits\ terrace|sailing\ allowance\ benefit\ balcony|sailing\ allowance\ benefits\ balcony|sailing\ allowance\ benefit\ deck|sailing\ allowance\ benefits\ deck|sailing\ allowance\ benefit\ patio|sailing\ allowance\ benefits\ patio|sailing\ allowance\ benefit\ \$4500|sailing\ allowance\ benefits\ \$4500|sailing\ allowance\ benefit\ worth\ \$4500|sailing\ allowance\ benefits\ worth\ \$4500|sailing\ allowance\ benefit\ up\ to\ \$4500|sailing\ allowance\ benefits\ up\ to\ \$4500|sailing\ allowance\ benefit\ \$825|sailing\ allowance\ benefits\ \$825|sailing\ allowance\ benefit\ \$875|sailing\ allowance\ benefits\ \$875|sailing\ allowance\ benefit\ each\ quarter|sailing\ allowance\ benefits\ each\ quarter|sailing\ allowance\ benefit\ per\ quarter|sailing\ allowance\ benefits\ per\ quarter|sailing\ allowance\ benefit\ every\ semester|sailing\ allowance\ benefits\ every\ semester|sailing\ allowance\ benefit\ each\ semester|sailing\ allowance\ benefits\ each\ semester|sailing\ allowance\ benefit\ per\ semester|sailing\ allowance\ benefits\ per\ semester|sailing\ allowance\ benefit\ every\ trimester|sailing\ allowance\ benefits\ every\ trimester|sailing\ allowance\ benefit\^|sailing\ allowance\ benefits\^|sailing\ allowance\ benefit\#|sailing\ allowance\ benefits\#|sailing\ allowance\ benefit@|sailing\ allowance\ benefits@|•sailing\ allowance\ benefit|•sailing\ allowance\ benefits|\*\ sailing\ allowance\ benefit|\*\ sailing\ allowance\ benefits|>\ sailing\ allowance\ benefit|>\ sailing\ allowance\ benefits|—\ sailing\ allowance\ benefit|—\ sailing\ allowance\ benefits|–\ sailing\ allowance\ benefit|–\ sailing\ allowance\ benefits|enjoy\ sailing\ allowance\ benefit|enjoy\ sailing\ allowance\ benefits|enjoy\ sailing\ allowance\ benefit\ program|enjoy\ sailing\ allowance\ benefits\ program|get\ sailing\ allowance\ benefit|get\ sailing\ allowance\ benefits|get\ sailing\ allowance\ benefit\ program|get\ sailing\ allowance\ benefits\ program|receive\ sailing\ allowance\ benefit|receive\ sailing\ allowance\ benefits|receive\ sailing\ allowance\ benefit\ program|receive\ sailing\ allowance\ benefits\ program|offering\ sailing\ allowance\ benefit|offering\ sailing\ allowance\ benefits|offering\ sailing\ allowance\ benefit\ program|offering\ sailing\ allowance\ benefits\ program|providing\ sailing\ allowance\ benefit|providing\ sailing\ allowance\ benefits|providing\ sailing\ allowance\ benefit\ program|providing\ sailing\ allowance\ benefits\ program|featuring\ sailing\ allowance\ benefit|featuring\ sailing\ allowance\ benefits|featuring\ sailing\ allowance\ benefit\ program|featuring\ sailing\ allowance\ benefits\ program|sailing\ allowance\ benefit\ \&\ rewards|sailing\ allowance\ benefits\ \&\ rewards|sailing\ allowance\ benefit\ \+\ rewards|sailing\ allowance\ benefits\ \+\ rewards|sailing\ allowance\ benefit\ \&\ savings|sailing\ allowance\ benefits\ \&\ savings|sailing\ allowance\ benefit\ \+\ savings|sailing\ allowance\ benefits\ \+\ savings|sailing\ allowance\ benefit\ \&\ discounts|sailing\ allowance\ benefits\ \&\ discounts|sailing\ allowance\ benefit\ \+\ discounts|sailing\ allowance\ benefits\ \+\ discounts|‹sailing\ allowance\ benefit›|‹sailing\ allowance\ benefits›|„sailing\ allowance\ benefit“|„sailing\ allowance\ benefits“|〈sailing\ allowance\ benefit〉|〈sailing\ allowance\ benefits〉|​sailing\ allowance\ benefit|​sailing\ allowance\ benefits|sailing\ allowance\ benefit​|sailing\ allowance\ benefits​|⁠sailing\ allowance\ benefit|⁠sailing\ allowance\ benefits|sailing\ allowance\ benefit⁠|sailing\ allowance\ benefits⁠|﻿sailing\ allowance\ benefit|﻿sailing\ allowance\ benefits|sailing\ allowance\ benefit﻿|sailing\ allowance\ benefits﻿)[.!)]?$/.test(x));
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
