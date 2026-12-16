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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\ program|salibandy\ voucher\ provided\ benefit|salibandy\ voucher\ allowance\ benefit|salibandy\ voucher\ stipend\ benefit|salibandy\ voucher\ coverage\ benefit|salibandy\ voucher\ perk\ benefit\ program|salibandy\ voucher\ access\ benefit\ program|salibandy\ voucher\ benefit\ provided|employee\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ included|salibandy\ voucher\ benefit\ package|includes\ salibandy\ voucher\ benefit|free\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\-program|salibandy\-voucher\ benefit\-program|salibandy\ voucher\ benefit\ plan|salibandy\ voucher\ benefit\ offered|salibandy\ voucher\ benefits\ program|salibandy\ voucher\-benefit|salibandy\-voucher\ benefit|salibandy\-voucher\-benefit|salibandy\ voucher\-benefit\ program|salibandy\ voucher\ benefits\ package|employee\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefits\ included|salibandy\-voucher\ benefits|salibandy\ voucher\ benefits\ plan|salibandy\ voucher\ benefits\ offered|includes\ salibandy\ voucher\ benefits|free\ salibandy\ voucher\ benefits|a\ salibandy\ voucher\ benefit|the\ salibandy\ voucher\ benefit|\(salibandy\ voucher\ benefit\)|salibandy\ voucher\ benefit\?|salibandy\ voucher\ benefit:|salibandy–voucher\ benefit|a\ salibandy\ voucher\ benefits|the\ salibandy\ voucher\ benefits|free\ salibandy\ voucher\ benefits\ program|free\ salibandy\ voucher\ benefit\ program|salibandy\ voucher\ benefit\ available|salibandy\ voucher\ benefits\ available|our\ salibandy\ voucher\ benefit|with\ salibandy\ voucher\ benefit|salibandy\ voucher–benefit|salibandy\ voucher\ benefit\ for\ employees|salibandy\ voucher\ benefits\ for\ employees|salibandy\ voucher\ benefit\ for\ staff|salibandy\ voucher\ benefits\ for\ staff|salibandy\ voucher\ benefit\ for\ all\ staff|salibandy\ voucher\ benefits\ for\ all\ staff|salibandy—voucher\ benefit|salibandy\ voucher—benefit|salibandy—voucher\ benefits|salibandy\ voucher—benefits|salibandy–voucher\ benefits|salibandy\ voucher–benefits|salibandy\ voucher\-benefits|salibandy\-voucher\-benefits|salibandy\ voucher\-benefits\ program|salibandy\-voucher\ benefits\ program|salibandy\ voucher\ benefit\ for\ all\ employees|salibandy\ voucher\ benefits\ for\ all\ employees|salibandy\-voucher\ benefit\ program|salibandy\-voucher\ benefit\ plan|salibandy\-voucher\ benefits\ plan|salibandy\ voucher\ benefit\ programs|salibandy\ voucher\ benefits\ programs|salibandy\ voucher\ benefits\-program|salibandy–voucher\ benefit\ program|salibandy—voucher\ benefit\ program|a\ salibandy\ voucher\ benefit\ program|the\ salibandy\ voucher\ benefit\ program|a\ salibandy\ voucher\ benefits\ program|salibandy–voucher–benefit|salibandy–voucher–benefits|salibandy—voucher—benefit|salibandy\ voucher\ benefit\ for\ team|salibandy\ voucher\ benefits\ for\ team|salibandy\ voucher\ benefit\ for\ the\ team|salibandy\ voucher\ benefits\ for\ the\ team|including\ salibandy\ voucher\ benefit|including\ salibandy\ voucher\ benefits|includes\ a\ salibandy\ voucher\ benefit|includes\ the\ salibandy\ voucher\ benefit|including\ a\ salibandy\ voucher\ benefit|including\ the\ salibandy\ voucher\ benefit|your\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\ packages|salibandy\ voucher\ benefit\ plans|salibandy\ voucher\ benefits\ packages|salibandy\ voucher\ benefits\ plans|salibandy\ voucher\ benefit\ for\ everyone|salibandy\ voucher\ benefits\ for\ everyone|salibandy\ voucher\ benefit\ for\ members|salibandy\ voucher\ benefit\ for\ workers|salibandy—voucher—benefits|salibandy\ voucher\ benefit\ for\ colleagues|salibandy\ voucher\ benefit\ for\ teammates|salibandy\ voucher\ benefits\ for\ teammates|salibandy\ voucher\ benefits\ for\ workers|salibandy\ voucher\ benefit\ for\ personnel|salibandy\ voucher\ benefits\ for\ personnel|salibandy\ voucher\ benefit\ program\ for\ employees|salibandy\ voucher\ benefits\ program\ for\ employees|salibandy\ voucher\ benefit\ plan\ for\ staff|salibandy\ voucher\ benefits\ plan\ for\ staff|salibandy\ voucher\ benefit\ program\ for\ staff|salibandy\ voucher\ benefit\ plan\ for\ employees|salibandy\ voucher\ benefits\ program\ for\ staff|salibandy\ voucher\ benefits\ plan\ for\ employees|salibandy\ voucher\ benefit\ for\ our\ staff|salibandy\ voucher\ benefits\ for\ our\ staff|salibandy\ voucher\ benefit\ for\ our\ team|salibandy\ voucher\ benefits\ for\ our\ team|salibandy\ voucher\ benefit\ for\ our\ employees|employee\ salibandy\ voucher\ benefit\ program|employee\ salibandy\ voucher\ benefits\ program|employee\ salibandy\ voucher\ benefit\ plan|employees\ salibandy\ voucher\ benefit\ program|staff\ salibandy\ voucher\ benefit\ program|monthly\ salibandy\ voucher\ benefit|monthly\ salibandy\ voucher\ benefits|monthly\ salibandy\ voucher\ benefit\ program|monthly\ salibandy\ voucher\ benefits\ program|monthly\ salibandy\ voucher\ benefit\ plan|monthly\ salibandy\ voucher\ benefits\ plan|free\ salibandy\ voucher\ benefit\ plan|free\ salibandy\ voucher\ benefits\ plan|salibandy\ voucher\ benefit\ plan\ provided|salibandy\ voucher\ benefits\ plan\ provided|salibandy\ voucher\ benefit\ program\ provided|salibandy\ voucher\ benefit\ package\ provided|our\ salibandy\ voucher\ benefits|salibandy\-voucher\ benefit\ for\ staff|salibandy\-voucher\ benefits\ for\ staff|salibandy\-voucher\ benefit\ for\ employees|salibandy\-voucher\ benefit\ for\ team|salibandy\-voucher\ benefit\ for\ all\ employees|salibandy\-voucher\ benefit\ for\ all\ staff|salibandy\ voucher\ benefit\ for\ contractors|salibandy\ voucher\ benefits\ for\ contractors|salibandy\ voucher\ benefit\ scheme|salibandy\ voucher\ benefits\ scheme|a\ salibandy\-voucher\-benefit|a\ salibandy\-voucher\ benefit|a\ salibandy\ voucher\-benefit|the\ salibandy\-voucher\-benefit|the\ salibandy\-voucher\ benefits|the\ salibandy\ voucher\-benefits|the\ salibandy\-voucher\-benefits|salibandy\-voucher\ benefits\ programs|salibandy\-voucher\-benefits\ programs|salibandy\ voucher\-benefits\ programs|annual\ salibandy\ voucher\ benefit|annual\ salibandy\ voucher\ benefits|annual\ salibandy\ voucher\ benefit\ program|annual\ salibandy\ voucher\ benefit\ plan|salibandy\ voucher\ benefit\ for\ interns|salibandy\ voucher\ benefits\ for\ interns|salibandy\ voucher\ benefit\ program\ for\ interns|generous\ salibandy\ voucher\ benefit|generous\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ for\ you|salibandy\ voucher\ benefits\ for\ you|with\ a\ salibandy\ voucher\ benefit|with\ a\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ program\ for\ team|salibandy\ voucher\ benefits\ program\ for\ team|salibandy\ voucher\ benefit\ plan\ for\ team|salibandy\ voucher\ benefits\ plan\ for\ team|salibandy\ voucher\ benefit\ program\ for\ the\ team|salibandy\ voucher\ benefit\ plan\ for\ the\ team|salibandy\ voucher\ benefit\ program\ for\ our\ team|salibandy\ voucher\ benefit\ plan\ for\ our\ team|salibandy\ voucher\ benefit\ package\ for\ team|salibandy\ voucher\ benefits\ package\ for\ team|salibandy\ voucher\ benefit\ programs\ for\ team|salibandy\ voucher\ benefit\ plans\ for\ team|salibandy\ voucher\ benefit\ for\ new\ hires|salibandy\ voucher\ benefits\ for\ new\ hires|salibandy\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ salibandy\ voucher\ benefit|quarterly\ salibandy\ voucher\ benefits|quarterly\ salibandy\ voucher\ benefit\ program|quarterly\ salibandy\ voucher\ benefit\ plan|salibandy\ vouchers\ benefit|salibandy\ vouchers\ benefits|salibandy\ voucher\ benefit\ monthly|salibandy\ voucher\ benefits\ monthly|wellness\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\.\.\.|salibandy\ voucher\ benefit\ program\ for\ all\ employees|salibandy\ voucher\ benefit\ plan\ for\ all\ staff|salibandy\ voucher\ benefit\ package\ for\ employees|salibandy\ voucher\ benefit\ program\ for\ contractors|salibandy\ voucher\ benefit\ scheme\ for\ employees|salibandy\ voucher\ benefit\ for\ all\ team\ members|salibandy\ voucher\ benefit\ available\ for\ employees|salibandy\ voucher\ benefit\ included\ for\ staff|salibandy\ voucher\ benefit\ stipend|salibandy\ voucher\ benefit\ of\ \$100|salibandy\ voucher\ benefits\ program\ for\ all\ employees|salibandy\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ salibandy\ voucher\ benefit|free\ monthly\ salibandy\ voucher\ benefits|monthly\ free\ salibandy\ voucher\ benefit|free\ weekly\ salibandy\ voucher\ benefit|free\ annual\ salibandy\ voucher\ benefit|free\ quarterly\ salibandy\ voucher\ benefit|weekly\ salibandy\ voucher\ benefit|weekly\ salibandy\ voucher\ benefits|daily\ salibandy\ voucher\ benefit|daily\ salibandy\ voucher\ benefits|generous\ salibandy\ voucher\ benefit\ program|generous\ salibandy\ voucher\ benefits\ program|generous\ salibandy\ voucher\ benefit\ plan|generous\ salibandy\ voucher\ benefit\ package|monthly\ salibandy\ voucher\ benefit\ package|monthly\ salibandy\ voucher\ benefits\ package|annual\ salibandy\ voucher\ benefit\ package|quarterly\ salibandy\ voucher\ benefit\ package|weekly\ salibandy\ voucher\ benefit\ package|monthly\ salibandy\ voucher\ stipend\ benefit|salibandy\ voucher\ benefit\ entitlement|salibandy\ voucher\ benefits\ entitlement|salibandy\ voucher\ benefit\ offer|salibandy\ voucher\ benefits\ offer|salibandy\ voucher\ benefit\ perk|salibandy\ voucher\ benefits\ perk|salibandy\ voucher\ benefit\ available\ for\ staff|salibandy\ voucher\ benefit\ \(included\)|salibandy\ voucher\ benefits\ \(included\)|free\ salibandy\ voucher\ benefit\ for\ staff|free\ salibandy\ voucher\ benefits\ for\ staff|free\ salibandy\ voucher\ benefit\ for\ employees|free\ salibandy\ voucher\ benefits\ for\ employees|free\ salibandy\ voucher\ benefit\ for\ team|free\ salibandy\ voucher\ benefit\ for\ all\ staff|free\ salibandy\ voucher\ benefit\ for\ our\ staff|free\ salibandy\ voucher\ benefit\ for\ our\ team|our\ salibandy\ voucher\ benefit\ program|our\ salibandy\ voucher\ benefits\ program|our\ salibandy\ voucher\ benefit\ plan|our\ salibandy\ voucher\ benefits\ plan|our\ salibandy\ voucher\ benefit\ package|our\ salibandy\ voucher\ benefits\ package|your\ salibandy\ voucher\ benefit\ program|your\ salibandy\ voucher\ benefit\ plan|salibandy\ voucher\ benefit\ for\ remote\ staff|salibandy\ voucher\ benefits\ for\ remote\ staff|salibandy\ voucher\ benefit\ for\ remote\ employees|salibandy\ voucher\ benefits\ for\ remote\ employees|salibandy\ voucher\ benefit\ for\ remote\ team|salibandy\ voucher\ benefit\ for\ remote\ workers|salibandy\ voucher\ benefit\ for\ remote\ team\ members|remote\ salibandy\ voucher\ benefit|remote\ salibandy\ voucher\ benefits|remote\ salibandy\ voucher\ benefit\ program|salibandy\ voucher\ benefit\ for\ hybrid\ staff|salibandy\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\ for\ on\-site\ staff|staff\ salibandy\ voucher\ benefit|staff\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ schemes|salibandy\ voucher\ benefits\ schemes|salibandy\ voucher\ benefit\ of\ \$50|salibandy\ voucher\ benefits\ of\ \$50|salibandy\ voucher\ benefit\ of\ \$25|salibandy\ voucher\ benefit\ of\ \$200|monthly\ free\ salibandy\ voucher\ benefits|free\ monthly\ salibandy\ voucher\ benefit\ program|with\ salibandy\ voucher\ benefits|with\ the\ salibandy\ voucher\ benefit|with\ the\ salibandy\ voucher\ benefits|our\ salibandy\ voucher\ benefit\ for\ staff|our\ salibandy\ voucher\ benefits\ for\ staff|our\ salibandy\ voucher\ benefit\ for\ employees|our\ salibandy\ voucher\ benefit\ for\ team|your\ salibandy\ voucher\ benefit\ for\ staff|salibandy\ voucher\ benefits\ provided|salibandy\ voucher\ benefit\ provided\ for\ staff|weekly\ salibandy\ voucher\ benefit\ program|weekly\ salibandy\ voucher\ benefits\ program|weekly\ salibandy\ voucher\ benefit\ plan|daily\ salibandy\ voucher\ benefit\ program|salibandy\ voucher\ benefit\ for\ part\-timers|salibandy\ voucher\ benefits\ for\ part\-timers|salibandy\ voucher\ benefit\ for\ part\-time\ staff|salibandy\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ salibandy\ voucher\ benefit|complimentary\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ for\ vendors|salibandy\ voucher\ benefits\ for\ vendors|salibandy\ voucher\ benefit\ onsite|salibandy\ voucher\ benefits\ onsite|salibandy\ voucher\ benefit\ on\-site|salibandy\ voucher\ benefit\ for\ seasonal\ staff|salibandy\ voucher\ benefits\ for\ seasonal\ staff|salibandy\ voucher\ benefit\ for\ temporary\ staff|salibandy\ voucher\ benefits\ for\ temporary\ staff|salibandy\ voucher\ benefit\ for\ contract\ staff|salibandy\ voucher\ benefits\ for\ contract\ staff|salibandy\ voucher\ benefits\ for\ on\-site\ staff|salibandy\ voucher\ benefits\ for\ on\-site\ employees|salibandy\ voucher\ benefits\ for\ hybrid\ staff|salibandy\ voucher\ benefits\ for\ hybrid\ employees|salibandy\ voucher\ benefit\ for\ hybrid\ team|salibandy\ voucher\ benefits\ for\ hybrid\ team|salibandy\ voucher\ benefits\ for\ remote\ workers|salibandy\ voucher\ benefit\ for\ on\-site\ team|salibandy\ voucher\ benefits\ for\ on\-site\ team|salibandy\ voucher\ benefit\ for\ on\-site\ workers|salibandy\ voucher\ benefits\ for\ on\-site\ workers|salibandy\ voucher\ benefit\ included\ for\ everyone|salibandy\ voucher\ benefits\ included\ for\ everyone|salibandy\ voucher\ benefit\ \(free\)|salibandy\ voucher\ benefits\ \(free\)|salibandy\ voucher\ benefit\ for\ seasonal\ employees|salibandy\ voucher\ benefit\ for\ temporary\ employees|seasonal\ salibandy\ voucher\ benefit|temporary\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\ for\ seasonal\ workers|salibandy\ voucher\ benefits\ for\ seasonal\ workers|salibandy\ voucher\ benefit\ for\ contract\ workers|salibandy\ voucher\ benefits\ for\ contract\ workers|salibandy\ voucher\ benefit\ for\ hybrid\ workers|salibandy\ voucher\ benefits\ for\ hybrid\ workers|salibandy\ voucher\ benefit\ for\ all\ workers|salibandy\ voucher\ benefits\ for\ all\ workers|salibandy\ voucher\ benefit\ options|salibandy\ voucher\ benefits\ options|salibandy\ voucher\ benefit\ option|salibandy\ voucher\ benefit\ for\ volunteers|salibandy\ voucher\ benefits\ for\ volunteers|salibandy\ voucher\ benefits\?|salibandy\ voucher\ benefits:|salibandy\ voucher\ benefits\.|salibandy\ voucher\ benefits!|salibandy\ voucher\ benefits\)|salibandy\ voucher\ benefit\ included\ for\ all|employees\ salibandy\ voucher\ benefit|employees\ salibandy\ voucher\ benefits|a\ salibandy\ voucher\ benefit\ for\ employees|a\ salibandy\ voucher\ benefit\ for\ staff|the\ salibandy\ voucher\ benefit\ for\ employees|the\ salibandy\ voucher\ benefit\ for\ staff|salibandy\ voucher\ benefit\ for\ the\ whole\ team|salibandy\ voucher\ benefits\ for\ the\ whole\ team|salibandy\ voucher\ benefit\ for\ everybody|salibandy\ voucher\ benefits\ for\ everybody|paid\ salibandy\ voucher\ benefit|paid\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ reimbursement|salibandy\ voucher\ benefits\ reimbursement|salibandy\ voucher\ benefit\ for\ new\ staff|salibandy\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ salibandy\ voucher\ benefit|includes\ generous\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\ for\ new\ employees|salibandy\ voucher\ benefits\ for\ new\ employees|salibandy\ voucher\ benefit\ for\ all|salibandy\ voucher\ benefits\ for\ all|salibandy\ voucher\ benefit\ for\ the\ staff|salibandy\ voucher\ benefits\ for\ the\ staff|salibandy\ voucher\ benefit\ for\ the\ employees|salibandy\ voucher\ benefits\ for\ the\ employees|salibandy\ voucher\ benefit\ for\ people|salibandy\ voucher\ benefits\ for\ people|salibandy\ voucher\ benefit\ for\ the\ office|salibandy\ voucher\ benefits\ for\ the\ office|offers\ salibandy\ voucher\ benefit|offers\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ at\ no\ cost|salibandy\ voucher\ benefits\ at\ no\ cost|salibandy\ voucher\ benefit\ annually|salibandy\ voucher\ benefits\ annually|salibandy\ voucher\ benefit\ yearly|salibandy\ voucher\ benefits\ yearly|salibandy\ voucher\ benefit\ for\ staff\ members|salibandy\ voucher\ benefits\ for\ staff\ members|salibandy\ voucher\ benefit\ of\ \$75|salibandy\ voucher\ benefit\ of\ \$150|salibandy\ voucher\ benefit\ of\ \$1000|yearly\ salibandy\ voucher\ benefit|yearly\ salibandy\ voucher\ benefits|we\ offer\ a\ salibandy\ voucher\ benefit|we\ offer\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\ applies|salibandy\ voucher\ benefits\ apply|salibandy\ voucher\ benefit\ eligibility|salibandy\ voucher\ benefits\ eligibility|salibandy\ voucher\ benefit\ for\ freelancers|salibandy\ voucher\ benefits\ for\ freelancers|salibandy\ voucher\ benefit\ for\ gig\ workers|salibandy\ voucher\ benefit\ for\ shift\ workers|salibandy\ voucher\ benefit\ for\ night\ staff|salibandy\ voucher\ benefit\ for\ weekend\ staff|salibandy\ voucher\ benefit\ for\ hourly\ staff|salibandy\ voucher\ benefit\ for\ managers|salibandy\ voucher\ benefit\ for\ directors|salibandy\ voucher\ benefit\ for\ drivers|salibandy\ voucher\ benefit\ for\ nurses|salibandy\ voucher\ benefit\ for\ trainees|salibandy\ voucher\ benefit\ for\ part\-time\ workers|salibandy\ voucher\ benefits\ for\ part\-time\ workers|salibandy\ voucher\ benefit\ for\ full\-time\ workers|salibandy\ voucher\ benefits\ for\ full\-time\ workers|salibandy\ voucher\ benefit\ for\ our\ contractors|salibandy\ voucher\ benefits\ for\ our\ contractors|salibandy\ voucher\ benefit\ of\ \$250|salibandy\ voucher\ benefit\ of\ \$300|salibandy\ voucher\ benefit\ worth\ \$100|salibandy\ voucher\ benefit\ worth\ \$500|salibandy\ voucher\ benefit\ up\ to\ \$100|salibandy\ voucher\ benefits\ up\ to\ \$100|salibandy\ voucher\ benefit\ \(monthly\)|salibandy\ voucher\ benefits\ \(monthly\)|salibandy\ voucher\ benefit\ \(remote\)|salibandy\ voucher\ benefit\ \(for\ employees\)|salibandy\ voucher\ benefit\ subsidy|salibandy\ voucher\ benefit\ discount|salibandy\ voucher\ benefit\ voucher|subsidized\ salibandy\ voucher\ benefit|subsidized\ salibandy\ voucher\ benefits|company\ salibandy\ voucher\ benefit|company\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ –\ program|salibandy\ voucher\ benefit\ –\ included|salibandy\ voucher\ benefit!!|salibandy\ voucher\ benefits!!|salibandy\ voucher\ benefit!\?|salibandy\ voucher\ benefit\ for\ students|salibandy\ voucher\ benefits\ for\ students|salibandy\ voucher\ benefit\ for\ learners|salibandy\ voucher\ benefits\ for\ learners|salibandy\ voucher\ benefit\ for\ pupils|salibandy\ voucher\ benefit\ for\ teachers|salibandy\ voucher\ benefit\ for\ parents|salibandy\ voucher\ benefit\ for\ graduates|salibandy\ voucher\ benefit\ for\ alumni|salibandy\ voucher\ benefit\ for\ a\ student|student\ salibandy\ voucher\ benefit|student\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ credit|salibandy\ voucher\ benefits\ credit|salibandy\ voucher\ benefit\ credits|salibandy\ voucher\ benefit\ worth\ \$250|salibandy\ voucher\ benefits\ worth\ \$250|salibandy\ voucher\ benefit\ worth\ \$50|salibandy\ voucher\ benefit\ worth\ \$200|salibandy\ voucher\ benefit\ worth\ \$75|salibandy\ voucher\ benefit\ worth\ \$150|salibandy\ voucher\ benefit\ of\ \$500|salibandy\ voucher\ benefits\ of\ \$500|salibandy\ voucher\ benefit\ up\ to\ \$250|salibandy\ voucher\ benefits\ up\ to\ \$250|salibandy\ voucher\ benefit\ allowance|salibandy\ voucher\ benefits\ allowance|salibandy\ voucher\ benefit\ cashback|salibandy\ voucher\ benefit\ rebate|salibandy\ voucher\ benefit\ refund|salibandy\ voucher\ benefit\-programs|salibandy\ voucher\ benefits\-programs|salibandy\ voucher\ benefit\-plans|salibandy\ voucher\ benefit\-packages|salibandy\ voucher\ benefit–program|salibandy\ voucher\ benefit–programs|salibandy\ voucher\ benefit–plan|salibandy\ voucher\ benefit–plans|salibandy\ voucher\ benefit–package|salibandy\ voucher\ benefit–packages|salibandy\ voucher\ benefits–program|salibandy\ voucher\ benefits–programs|salibandy\ voucher\ benefit—program|salibandy\ voucher\ benefit—programs|salibandy\ voucher\ benefit—plan|salibandy\ voucher\ benefit—package|salibandy\ voucher\ benefit\ \(staff\)|salibandy\ voucher\ benefits\ \(staff\)|salibandy\ voucher\ benefit\ \(employees\)|salibandy\ voucher\ benefit\ \(team\)|salibandy\ voucher\ benefit\ \(all\ staff\)|salibandy\ voucher\ benefit\ \(everyone\)|salibandy\ voucher\ benefit\ \(for\ staff\)|no\ salibandy\ voucher\ benefit|no\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ policy|salibandy\ voucher\ benefits\ policy|salibandy\ voucher\ benefit\ policies|salibandy\ voucher\ benefits\ for\ colleagues|salibandy\ voucher\ benefits–plan|salibandy\ voucher\ benefits–plans|salibandy\ voucher\ benefits–package|salibandy\ voucher\ benefits–packages|salibandy\ voucher\ benefits—program|salibandy\ voucher\ benefits—programs|salibandy\ voucher\ benefits—plan|salibandy\ voucher\ benefits—plans|salibandy\ voucher\ benefits—package|salibandy\ voucher\ benefits—packages|salibandy\ voucher\ benefit—plans|salibandy\ voucher\ benefit—packages|salibandy\ voucher\ benefit\-perk|salibandy\ voucher\ benefit\-perks|salibandy\ voucher\ benefits\-perk|salibandy\ voucher\ benefit\-scheme|salibandy\ voucher\ benefit\-schemes|salibandy\ voucher\ benefit\-option|salibandy\ voucher\ benefit\-options|salibandy\ voucher\ benefit\-policy|salibandy\ voucher\ benefit\-policies|salibandy\ voucher\ benefit\-entitlement|salibandy\ voucher\ benefit\-reimbursement|salibandy\ voucher\ benefit\-stipend|salibandy\ voucher\ benefit\-allowance|a\ salibandy\ voucher\ benefit\ plan|a\ salibandy\ voucher\ benefit\ plans|a\ salibandy\ voucher\ benefit\ package|a\ salibandy\ voucher\ benefit\ packages|a\ salibandy\ voucher\ benefits\ plan|a\ salibandy\ voucher\ benefits\ package|a\ salibandy\ voucher\ benefit\ perk|a\ salibandy\ voucher\ benefit\ scheme|a\ salibandy\ voucher\ benefit\ policy|the\ salibandy\ voucher\ benefit\ plan|the\ salibandy\ voucher\ benefit\ package|the\ salibandy\ voucher\ benefits\ plan|the\ salibandy\ voucher\ benefits\ package|the\ salibandy\ voucher\ benefit\ perk|the\ salibandy\ voucher\ benefit\ scheme|salibandy\ voucher\ benefit\ today|salibandy\ voucher\ benefits\ today|salibandy\ voucher\ benefit\ now|salibandy\ voucher\ benefits\ now|salibandy\ voucher\ benefit\ plan\ today|salibandy\ voucher\ benefit\ program\ today|salibandy\ voucher\ benefit\ of\ \$400|salibandy\ voucher\ benefits\ of\ \$400|salibandy\ voucher\ benefit\ worth\ \$400|salibandy\ voucher\ benefits\ worth\ \$400|salibandy\ voucher\ benefit\ up\ to\ \$400|salibandy\ voucher\ benefits\ up\ to\ \$400|salibandy\ voucher\ benefit\ of\ \$600|salibandy\ voucher\ benefits\ of\ \$600|salibandy\ voucher\ benefit\ worth\ \$600|salibandy\ voucher\ benefits\ worth\ \$600|salibandy\ voucher\ benefit\ up\ to\ \$600|salibandy\ voucher\ benefits\ up\ to\ \$600|salibandy\ voucher\ benefit\ of\ \$800|salibandy\ voucher\ benefits\ of\ \$800|salibandy\ voucher\ benefit\ worth\ \$800|salibandy\ voucher\ benefits\ worth\ \$800|salibandy\ voucher\ benefit\ up\ to\ \$800|salibandy\ voucher\ benefits\ up\ to\ \$800|salibandy\ voucher\ benefit\ for\ dads|salibandy\ voucher\ benefits\ for\ dads|salibandy\ voucher\ benefit\ for\ fathers|salibandy\ voucher\ benefits\ for\ fathers|salibandy\ voucher\ benefits\ for\ parents|salibandy\ voucher\ benefit\ for\ crew|salibandy\ voucher\ benefits\ for\ crew|salibandy\ voucher\ benefit\ for\ aides|salibandy\ voucher\ benefits\ for\ aides|salibandy\ voucher\ benefit\ for\ temps|salibandy\ voucher\ benefits\ for\ temps|salibandy\ voucher\ benefit\ for\ helpers|salibandy\ voucher\ benefits\ for\ helpers|salibandy\ voucher\ benefit\ for\ apprentices|salibandy\ voucher\ benefits\ for\ apprentices|salibandy\ voucher\ benefit\ for\ applicants|salibandy\ voucher\ benefits\ for\ applicants|salibandy\ voucher\ benefit\ for\ candidates|salibandy\ voucher\ benefits\ for\ candidates|salibandy\ voucher\ benefit\ for\ executives|salibandy\ voucher\ benefits\ for\ executives|salibandy\ voucher\ benefit\ bonus|salibandy\ voucher\ benefits\ bonus|salibandy\ voucher\ benefit\ grant|salibandy\ voucher\ benefits\ grant|salibandy\ voucher\ benefit\ points|salibandy\ voucher\ benefits\ points|salibandy\ voucher\ benefit\ reward|salibandy\ voucher\ benefits\ reward|salibandy\ voucher\ benefit\ coverage|salibandy\ voucher\ benefits\ coverage|salibandy\ voucher\ benefit\ fund|salibandy\ voucher\ benefits\ fund|salibandy\ voucher\ benefit\ support|salibandy\ voucher\ benefits\ support|additional\ salibandy\ voucher\ benefit|additional\ salibandy\ voucher\ benefits|extra\ salibandy\ voucher\ benefit|extra\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ \$400|salibandy\ voucher\ benefits\ \$400|salibandy\ voucher\ benefit\ \$600|salibandy\ voucher\ benefits\ \$600|salibandy\ voucher\ benefit\ \$800|salibandy\ voucher\ benefits\ \$800|salibandy\ voucher\ benefit\ \$900|salibandy\ voucher\ benefits\ \$900|salibandy\ voucher\ benefit\ of\ \$900|salibandy\ voucher\ benefits\ of\ \$900|salibandy\ voucher\ benefit\ worth\ \$900|salibandy\ voucher\ benefits\ worth\ \$900|salibandy\ voucher\ benefit\ up\ to\ \$900|salibandy\ voucher\ benefits\ up\ to\ \$900|salibandy\ voucher\ benefit\ for\ moms|salibandy\ voucher\ benefits\ for\ moms|salibandy\ voucher\ benefit\ for\ mothers|salibandy\ voucher\ benefits\ for\ mothers|salibandy\ voucher\ benefit\ for\ kids|salibandy\ voucher\ benefits\ for\ kids|salibandy\ voucher\ benefit\ for\ children|salibandy\ voucher\ benefits\ for\ children|salibandy\ voucher\ benefit\ for\ seniors|salibandy\ voucher\ benefits\ for\ seniors|salibandy\ voucher\ benefit\ for\ retirees|salibandy\ voucher\ benefits\ for\ retirees|salibandy\ voucher\ benefit\ for\ veterans|salibandy\ voucher\ benefits\ for\ veterans|salibandy\ voucher\ benefit\ for\ spouses|salibandy\ voucher\ benefits\ for\ spouses|salibandy\ voucher\ benefit\ for\ partners|salibandy\ voucher\ benefits\ for\ partners|salibandy\ voucher\ benefit\ for\ families|salibandy\ voucher\ benefits\ for\ families|salibandy\ voucher\ benefit\ for\ dependents|salibandy\ voucher\ benefits\ for\ dependents|salibandy\ voucher\ benefit\ card|salibandy\ voucher\ benefits\ card|salibandy\ voucher\ benefit\ pass|salibandy\ voucher\ benefits\ pass|salibandy\ voucher\ benefit\ access|salibandy\ voucher\ benefits\ access|salibandy\ voucher\ benefit\ entry|salibandy\ voucher\ benefits\ entry|salibandy\ voucher\ benefit\ \$1000|salibandy\ voucher\ benefits\ \$1000|salibandy\ voucher\ benefit\ worth\ \$1000|salibandy\ voucher\ benefits\ worth\ \$1000|salibandy\ voucher\ benefit\ up\ to\ \$1000|salibandy\ voucher\ benefits\ up\ to\ \$1000|salibandy\ voucher\ benefit\ \$125|salibandy\ voucher\ benefits\ \$125|salibandy\ voucher\ benefit\ \$175|salibandy\ voucher\ benefits\ \$175|salibandy\ voucher\ benefit\ for\ grandparents|salibandy\ voucher\ benefits\ for\ grandparents|salibandy\ voucher\ benefit\ for\ toddlers|salibandy\ voucher\ benefits\ for\ toddlers|salibandy\ voucher\ benefit\ for\ infants|salibandy\ voucher\ benefits\ for\ infants|salibandy\ voucher\ benefit\ for\ babies|salibandy\ voucher\ benefits\ for\ babies|salibandy\ voucher\ benefit\ for\ teens|salibandy\ voucher\ benefits\ for\ teens|salibandy\ voucher\ benefit\ for\ teenagers|salibandy\ voucher\ benefits\ for\ teenagers|salibandy\ voucher\ benefit\ for\ adults|salibandy\ voucher\ benefits\ for\ adults|salibandy\ voucher\ benefit\ for\ women|salibandy\ voucher\ benefits\ for\ women|salibandy\ voucher\ benefit\ for\ men|salibandy\ voucher\ benefits\ for\ men|salibandy\ voucher\ benefit\ for\ girls|salibandy\ voucher\ benefits\ for\ girls|salibandy\ voucher\ benefit\ for\ boys|salibandy\ voucher\ benefits\ for\ boys|salibandy\ voucher\ benefit\ ticket|salibandy\ voucher\ benefits\ ticket|salibandy\ voucher\ benefits\ voucher|salibandy\ voucher\ benefit\ membership|salibandy\ voucher\ benefits\ membership|salibandy\ voucher\ benefit\ subscription|salibandy\ voucher\ benefits\ subscription|salibandy\ voucher\ benefit\ \$1500|salibandy\ voucher\ benefits\ \$1500|salibandy\ voucher\ benefit\ worth\ \$1500|salibandy\ voucher\ benefits\ worth\ \$1500|salibandy\ voucher\ benefit\ up\ to\ \$1500|salibandy\ voucher\ benefits\ up\ to\ \$1500|salibandy\ voucher\ benefit\ \$225|salibandy\ voucher\ benefits\ \$225|salibandy\ voucher\ benefit\ \$275|salibandy\ voucher\ benefits\ \$275|salibandy\ voucher\ benefit\ is\ included|salibandy\ voucher\ benefits\ are\ included|salibandy\ voucher\ benefit\ is\ provided|salibandy\ voucher\ benefits\ are\ provided|salibandy\ voucher\ benefit\ \-\ included|salibandy\ voucher\ benefits\ \-\ included|salibandy\ voucher\ benefit\ \-\ provided|salibandy\ voucher\ benefits\ \-\ provided|a\ monthly\ salibandy\ voucher\ benefit|a\ monthly\ salibandy\ voucher\ benefits|the\ monthly\ salibandy\ voucher\ benefit|salibandy\ voucher\ benefit\ per\ month|salibandy\ voucher\ benefits\ per\ month|salibandy\ voucher\ benefit\ per\ year|salibandy\ voucher\ benefits\ per\ year|salibandy\ voucher\ benefit\ \(worth\ \$100\)|salibandy\ voucher\ benefits\ \(worth\ \$100\)|salibandy\ voucher\ benefit\ \&\ more|salibandy\ voucher\ benefits\ \&\ more|salibandy\ voucher\ benefit\ from\ day\ one|salibandy\ voucher\ benefits\ from\ day\ one|salibandy\ voucher\ benefit\ for\ every\ employee|salibandy\ voucher\ benefits\ for\ every\ employee|salibandy\ voucher\ benefit\ for\ each\ employee|salibandy\ voucher\ benefits\ for\ each\ employee|salibandy\ voucher\ benefit\ for\ every\ worker|salibandy\ voucher\ benefits\ for\ every\ worker|salibandy\ voucher\ benefit\ for\ each\ worker|salibandy\ voucher\ benefits\ for\ each\ worker|salibandy\ voucher\ benefit\ for\ employee|salibandy\ voucher\ benefits\ for\ employee|salibandy\ voucher\ benefit\ for\ worker|salibandy\ voucher\ benefits\ for\ worker|salibandy\ voucher\ benefit\ for\ all\ the\ staff|salibandy\ voucher\ benefits\ for\ all\ the\ staff|salibandy\ voucher\ benefit\ for\ all\ the\ employees|salibandy\ voucher\ benefits\ for\ all\ the\ employees|salibandy\ voucher\ benefit\ perks|salibandy\ voucher\ benefits\ perks|salibandy\ voucher\ benefit\ weekly|salibandy\ voucher\ benefits\ weekly|salibandy\ voucher\ benefit\ \$700|salibandy\ voucher\ benefits\ \$700|salibandy\ voucher\ benefit\ \$500|salibandy\ voucher\ benefits\ \$500|salibandy\ voucher\ benefit\ worth\ \$950|salibandy\ voucher\ benefits\ worth\ \$950|salibandy\ voucher\ benefit\ worth\ \$700|salibandy\ voucher\ benefits\ worth\ \$700|salibandy\ voucher\ benefit\ up\ to\ \$700|salibandy\ voucher\ benefits\ up\ to\ \$700|salibandy\ voucher\ benefit\ for\ sons|salibandy\ voucher\ benefits\ for\ sons|salibandy\ voucher\ benefit\ for\ daughters|salibandy\ voucher\ benefits\ for\ daughters|salibandy\ voucher\ benefit\ for\ siblings|salibandy\ voucher\ benefits\ for\ siblings|salibandy\ voucher\ benefit\ for\ brothers|salibandy\ voucher\ benefits\ for\ brothers|salibandy\ voucher\ benefit\ for\ sisters|salibandy\ voucher\ benefits\ for\ sisters|salibandy\ voucher\ benefit\ for\ husbands|salibandy\ voucher\ benefits\ for\ husbands|salibandy\ voucher\ benefit\ for\ wives|salibandy\ voucher\ benefits\ for\ wives|salibandy\ voucher\ benefit\ for\ grandchildren|salibandy\ voucher\ benefits\ for\ grandchildren|salibandy\ voucher\ benefit\ for\ nieces|salibandy\ voucher\ benefits\ for\ nieces|salibandy\ voucher\ benefit\ for\ nephews|salibandy\ voucher\ benefits\ for\ nephews|salibandy\ voucher\ benefit\ for\ uncles|salibandy\ voucher\ benefits\ for\ uncles|salibandy\ voucher\ benefit\ for\ aunts|salibandy\ voucher\ benefits\ for\ aunts|salibandy\ voucher\ benefit\ for\ cousins|salibandy\ voucher\ benefits\ for\ cousins|salibandy\ voucher\ benefit\ wallet|salibandy\ voucher\ benefits\ wallet|salibandy\ voucher\ benefit\ gift|salibandy\ voucher\ benefits\ gift|salibandy\ voucher\ benefit\ coupon|salibandy\ voucher\ benefits\ coupon|salibandy\ voucher\ benefit\ deal|salibandy\ voucher\ benefits\ deal|salibandy\ voucher\ benefit\ credit\ card|salibandy\ voucher\ benefits\ credit\ card|salibandy\ voucher\ benefit\ gift\ card|salibandy\ voucher\ benefits\ gift\ card|salibandy\ voucher\ benefit\ \$2000|salibandy\ voucher\ benefits\ \$2000|salibandy\ voucher\ benefit\ worth\ \$2000|salibandy\ voucher\ benefits\ worth\ \$2000|salibandy\ voucher\ benefit\ up\ to\ \$2000|salibandy\ voucher\ benefits\ up\ to\ \$2000|salibandy\ voucher\ benefit\ \$325|salibandy\ voucher\ benefits\ \$325|salibandy\ voucher\ benefit\ \$375|salibandy\ voucher\ benefits\ \$375|salibandy\ voucher\ benefit…|salibandy\ voucher\ benefits…|salibandy\ voucher\ benefit\ …|salibandy\ voucher\ benefits\ …|salibandy\ voucher\ benefit\-|salibandy\ voucher\ benefits\-|salibandy\ voucher\ benefit\ \-|salibandy\ voucher\ benefits\ \-|salibandy\ voucher\ benefit–|salibandy\ voucher\ benefits–|salibandy\ voucher\ benefit—|salibandy\ voucher\ benefits—|salibandy\ voucher\ benefit\ wallet\ for\ employees|salibandy\ voucher\ benefits\ wallet\ for\ employees|salibandy\ voucher\ benefit\ wallet\ for\ staff|salibandy\ voucher\ benefits\ wallet\ for\ staff|salibandy\ voucher\ benefit\ for\ in\-laws|salibandy\ voucher\ benefits\ for\ in\-laws|salibandy\ voucher\ benefit\ for\ stepchildren|salibandy\ voucher\ benefits\ for\ stepchildren|salibandy\ voucher\ benefit\ for\ stepkids|salibandy\ voucher\ benefits\ for\ stepkids|salibandy\ voucher\ benefit\ for\ foster\ children|salibandy\ voucher\ benefits\ for\ foster\ children|salibandy\ voucher\ benefit\ for\ adopted\ children|salibandy\ voucher\ benefits\ for\ adopted\ children|salibandy\ voucher\ benefit\ for\ godchildren|salibandy\ voucher\ benefits\ for\ godchildren|salibandy\ voucher\ benefit\ for\ grandsons|salibandy\ voucher\ benefits\ for\ grandsons|salibandy\ voucher\ benefit\ for\ granddaughters|salibandy\ voucher\ benefits\ for\ granddaughters|salibandy\ voucher\ benefit\ for\ great\-grandchildren|salibandy\ voucher\ benefits\ for\ great\-grandchildren|salibandy\ voucher\ benefit\ for\ parents\-in\-law|salibandy\ voucher\ benefits\ for\ parents\-in\-law|salibandy\ voucher\ benefit\ for\ mothers\-in\-law|salibandy\ voucher\ benefits\ for\ mothers\-in\-law|salibandy\ voucher\ benefit\ for\ fathers\-in\-law|salibandy\ voucher\ benefits\ for\ fathers\-in\-law|salibandy\ voucher\ benefit\ for\ sisters\-in\-law|salibandy\ voucher\ benefits\ for\ sisters\-in\-law|salibandy\ voucher\ benefit\ for\ brothers\-in\-law|salibandy\ voucher\ benefits\ for\ brothers\-in\-law|salibandy\ voucher\ benefit\ check|salibandy\ voucher\ benefits\ check|salibandy\ voucher\ benefit\ payout|salibandy\ voucher\ benefits\ payout|salibandy\ voucher\ benefit\ app|salibandy\ voucher\ benefits\ app|salibandy\ voucher\ benefit\ portal|salibandy\ voucher\ benefits\ portal|salibandy\ voucher\ benefit\ account|salibandy\ voucher\ benefits\ account|salibandy\ voucher\ benefit\ balance|salibandy\ voucher\ benefits\ balance|salibandy\ voucher\ benefit\ \$2500|salibandy\ voucher\ benefits\ \$2500|salibandy\ voucher\ benefit\ worth\ \$2500|salibandy\ voucher\ benefits\ worth\ \$2500|salibandy\ voucher\ benefit\ up\ to\ \$2500|salibandy\ voucher\ benefits\ up\ to\ \$2500|salibandy\ voucher\ benefit\ \$100|salibandy\ voucher\ benefits\ \$100|salibandy\ voucher\ benefit\ \$425|salibandy\ voucher\ benefits\ \$425|salibandy\ voucher\ benefit\ \$475|salibandy\ voucher\ benefits\ \$475|salibandy\ voucher\ benefit\ each\ month|salibandy\ voucher\ benefits\ each\ month|salibandy\ voucher\ benefit\ every\ month|salibandy\ voucher\ benefits\ every\ month|salibandy\ voucher\ benefit\ each\ year|salibandy\ voucher\ benefits\ each\ year|salibandy\ voucher\ benefit\ every\ year|salibandy\ voucher\ benefits\ every\ year|salibandy\ voucher\ benefit\ each\ week|salibandy\ voucher\ benefits\ each\ week|salibandy\ voucher\ benefit\ every\ week|salibandy\ voucher\ benefits\ every\ week|salibandy\ voucher\ benefit\ each\ day|salibandy\ voucher\ benefits\ each\ day|salibandy\ voucher\ benefit\ every\ day|salibandy\ voucher\ benefits\ every\ day|salibandy\ voucher\ benefit\ per\ week|salibandy\ voucher\ benefits\ per\ week|salibandy\ voucher\ benefit\ per\ day|salibandy\ voucher\ benefits\ per\ day|salibandy\ voucher\ benefit;|salibandy\ voucher\ benefits;|salibandy\ voucher\ benefit,|salibandy\ voucher\ benefits,|salibandy\ voucher\ benefit\ check\ for\ employees|salibandy\ voucher\ benefits\ check\ for\ employees|salibandy\ voucher\ benefit\ account\ for\ staff|salibandy\ voucher\ benefits\ account\ for\ staff|free\ salibandy\ voucher\ benefits\ for\ all\ staff|free\ salibandy\ voucher\ benefit\ for\ all\ employees|free\ salibandy\ voucher\ benefits\ for\ all\ employees|free\ salibandy\ voucher\ benefits\ for\ team|free\ salibandy\ voucher\ benefit\ for\ volunteers|free\ salibandy\ voucher\ benefits\ for\ volunteers|free\ salibandy\ voucher\ benefit\ for\ workers|free\ salibandy\ voucher\ benefits\ for\ workers|free\ salibandy\ voucher\ benefit\ for\ everyone|free\ salibandy\ voucher\ benefits\ for\ everyone|free\ salibandy\ voucher\ benefit\ for\ team\ members|free\ salibandy\ voucher\ benefits\ for\ team\ members|free\ salibandy\ voucher\ benefit\ for\ colleagues|free\ salibandy\ voucher\ benefits\ for\ colleagues|includes\ salibandy\ voucher\ benefit\ for\ staff|includes\ salibandy\ voucher\ benefits\ for\ staff|includes\ salibandy\ voucher\ benefit\ for\ employees|includes\ salibandy\ voucher\ benefits\ for\ employees|includes\ salibandy\ voucher\ benefit\ for\ all\ staff|includes\ salibandy\ voucher\ benefits\ for\ all\ staff|includes\ salibandy\ voucher\ benefit\ for\ all\ employees|includes\ salibandy\ voucher\ benefits\ for\ all\ employees|includes\ salibandy\ voucher\ benefit\ for\ team|includes\ salibandy\ voucher\ benefits\ for\ team|includes\ salibandy\ voucher\ benefit\ for\ volunteers|includes\ salibandy\ voucher\ benefits\ for\ volunteers|includes\ salibandy\ voucher\ benefit\ for\ workers|includes\ salibandy\ voucher\ benefits\ for\ workers|includes\ salibandy\ voucher\ benefit\ for\ everyone|includes\ salibandy\ voucher\ benefits\ for\ everyone|includes\ salibandy\ voucher\ benefit\ for\ team\ members|includes\ salibandy\ voucher\ benefits\ for\ team\ members|includes\ salibandy\ voucher\ benefit\ for\ colleagues|includes\ salibandy\ voucher\ benefits\ for\ colleagues|with\ salibandy\ voucher\ benefit\ for\ staff|with\ salibandy\ voucher\ benefits\ for\ staff|with\ salibandy\ voucher\ benefit\ for\ employees|with\ salibandy\ voucher\ benefits\ for\ employees|with\ salibandy\ voucher\ benefit\ for\ all\ staff|with\ salibandy\ voucher\ benefits\ for\ all\ staff|with\ salibandy\ voucher\ benefit\ for\ all\ employees|with\ salibandy\ voucher\ benefits\ for\ all\ employees|with\ salibandy\ voucher\ benefit\ for\ team|with\ salibandy\ voucher\ benefits\ for\ team|with\ salibandy\ voucher\ benefit\ for\ volunteers|with\ salibandy\ voucher\ benefits\ for\ volunteers|with\ salibandy\ voucher\ benefit\ for\ workers|with\ salibandy\ voucher\ benefits\ for\ workers|with\ salibandy\ voucher\ benefit\ for\ everyone|with\ salibandy\ voucher\ benefits\ for\ everyone|with\ salibandy\ voucher\ benefit\ for\ team\ members|with\ salibandy\ voucher\ benefits\ for\ team\ members|with\ salibandy\ voucher\ benefit\ for\ colleagues|with\ salibandy\ voucher\ benefits\ for\ colleagues|our\ salibandy\ voucher\ benefits\ for\ employees|our\ salibandy\ voucher\ benefit\ for\ all\ staff|our\ salibandy\ voucher\ benefits\ for\ all\ staff|our\ salibandy\ voucher\ benefit\ for\ all\ employees|our\ salibandy\ voucher\ benefits\ for\ all\ employees|our\ salibandy\ voucher\ benefits\ for\ team|our\ salibandy\ voucher\ benefit\ for\ volunteers|our\ salibandy\ voucher\ benefits\ for\ volunteers|our\ salibandy\ voucher\ benefit\ for\ workers|our\ salibandy\ voucher\ benefits\ for\ workers|our\ salibandy\ voucher\ benefit\ for\ everyone|our\ salibandy\ voucher\ benefits\ for\ everyone|our\ salibandy\ voucher\ benefit\ for\ team\ members|our\ salibandy\ voucher\ benefits\ for\ team\ members|our\ salibandy\ voucher\ benefit\ for\ colleagues|our\ salibandy\ voucher\ benefits\ for\ colleagues|your\ salibandy\ voucher\ benefits\ for\ staff|your\ salibandy\ voucher\ benefit\ for\ employees|your\ salibandy\ voucher\ benefits\ for\ employees|your\ salibandy\ voucher\ benefit\ for\ all\ staff|your\ salibandy\ voucher\ benefits\ for\ all\ staff|your\ salibandy\ voucher\ benefit\ for\ all\ employees|your\ salibandy\ voucher\ benefits\ for\ all\ employees|your\ salibandy\ voucher\ benefit\ for\ team|your\ salibandy\ voucher\ benefits\ for\ team|your\ salibandy\ voucher\ benefit\ for\ volunteers|your\ salibandy\ voucher\ benefits\ for\ volunteers|your\ salibandy\ voucher\ benefit\ for\ workers|your\ salibandy\ voucher\ benefits\ for\ workers|your\ salibandy\ voucher\ benefit\ for\ everyone|your\ salibandy\ voucher\ benefits\ for\ everyone|your\ salibandy\ voucher\ benefit\ for\ team\ members|your\ salibandy\ voucher\ benefits\ for\ team\ members|your\ salibandy\ voucher\ benefit\ for\ colleagues|your\ salibandy\ voucher\ benefits\ for\ colleagues|salibandy\ voucher\ benefit\ for\ widows|salibandy\ voucher\ benefits\ for\ widows|salibandy\ voucher\ benefit\ for\ widowers|salibandy\ voucher\ benefits\ for\ widowers|salibandy\ voucher\ benefit\ for\ orphans|salibandy\ voucher\ benefits\ for\ orphans|salibandy\ voucher\ benefit\ for\ foster\ parents|salibandy\ voucher\ benefits\ for\ foster\ parents|salibandy\ voucher\ benefit\ for\ single\ parents|salibandy\ voucher\ benefits\ for\ single\ parents|salibandy\ voucher\ benefit\ for\ new\ parents|salibandy\ voucher\ benefits\ for\ new\ parents|salibandy\ voucher\ benefit\ for\ expecting\ mothers|salibandy\ voucher\ benefits\ for\ expecting\ mothers|salibandy\ voucher\ benefit\ for\ pregnant\ women|salibandy\ voucher\ benefits\ for\ pregnant\ women|salibandy\ voucher\ benefit\ helpline|salibandy\ voucher\ benefits\ helpline|salibandy\ voucher\ benefit\ hotline|salibandy\ voucher\ benefits\ hotline|salibandy\ voucher\ benefit\ center|salibandy\ voucher\ benefits\ center|salibandy\ voucher\ benefit\ centre|salibandy\ voucher\ benefits\ centre|salibandy\ voucher\ benefit\ office|salibandy\ voucher\ benefits\ office|salibandy\ voucher\ benefit\ desk|salibandy\ voucher\ benefits\ desk|salibandy\ voucher\ benefit\ line|salibandy\ voucher\ benefits\ line|salibandy\ voucher\ benefit\ \$3000|salibandy\ voucher\ benefits\ \$3000|salibandy\ voucher\ benefit\ worth\ \$3000|salibandy\ voucher\ benefits\ worth\ \$3000|salibandy\ voucher\ benefit\ up\ to\ \$3000|salibandy\ voucher\ benefits\ up\ to\ \$3000|salibandy\ voucher\ benefit\ \$525|salibandy\ voucher\ benefits\ \$525|salibandy\ voucher\ benefit\ \$575|salibandy\ voucher\ benefits\ \$575|salibandy\ voucher\ benefit\ twice\ a\ month|salibandy\ voucher\ benefits\ twice\ a\ month|salibandy\ voucher\ benefit\ twice\ a\ year|salibandy\ voucher\ benefits\ twice\ a\ year|salibandy\ voucher\ benefit\ once\ a\ month|salibandy\ voucher\ benefits\ once\ a\ month|salibandy\ voucher\ benefit\ once\ a\ year|salibandy\ voucher\ benefits\ once\ a\ year|salibandy\ voucher\ benefit\.\.|salibandy\ voucher\ benefits\.\.|free\ salibandy\-voucher\ benefit|free\ salibandy\-voucher\ benefits|includes\ salibandy\-voucher\ benefit|includes\ salibandy\-voucher\ benefits|with\ salibandy\-voucher\ benefit|with\ salibandy\-voucher\ benefits|our\ salibandy\-voucher\ benefit|our\ salibandy\-voucher\ benefits|your\ salibandy\-voucher\ benefit|your\ salibandy\-voucher\ benefits|a\ salibandy\-voucher\ benefits|the\ salibandy\-voucher\ benefit|monthly\ salibandy\-voucher\ benefit|monthly\ salibandy\-voucher\ benefits|annual\ salibandy\-voucher\ benefit|annual\ salibandy\-voucher\ benefits|generous\ salibandy\-voucher\ benefit|generous\ salibandy\-voucher\ benefits|paid\ salibandy\-voucher\ benefit|paid\ salibandy\-voucher\ benefits|salibandy\-voucher\ benefits\ for\ employees|salibandy\-voucher\ benefits\ for\ all\ staff|salibandy\-voucher\ benefits\ for\ all\ employees|salibandy\-voucher\ benefits\ for\ team|salibandy\-voucher\ benefit\ for\ volunteers|salibandy\-voucher\ benefits\ for\ volunteers|salibandy\-voucher\ benefit\ for\ workers|salibandy\-voucher\ benefits\ for\ workers|salibandy\-voucher\ benefit\ for\ everyone|salibandy\-voucher\ benefits\ for\ everyone|salibandy\-voucher\ benefit\ for\ team\ members|salibandy\-voucher\ benefits\ for\ team\ members|salibandy\-voucher\ benefit\ for\ colleagues|salibandy\-voucher\ benefits\ for\ colleagues|salibandy\-voucher\ benefit\ for\ contractors|salibandy\-voucher\ benefits\ for\ contractors|salibandy\-voucher\ benefit\ for\ interns|salibandy\-voucher\ benefits\ for\ interns|salibandy\-voucher\ benefit\ package|salibandy\-voucher\ benefits\ package|salibandy\-voucher\ benefit\ scheme|salibandy\-voucher\ benefits\ scheme|salibandy\-voucher\ benefit\ policy|salibandy\-voucher\ benefits\ policy|salibandy\-voucher\ benefit\ perk|salibandy\-voucher\ benefits\ perk|salibandy\-voucher\ benefit\ options|salibandy\-voucher\ benefits\ options|salibandy\ voucher\ benefit\ \$3500|salibandy\ voucher\ benefits\ \$3500|salibandy\ voucher\ benefit\ worth\ \$3500|salibandy\ voucher\ benefits\ worth\ \$3500|salibandy\ voucher\ benefit\ up\ to\ \$3500|salibandy\ voucher\ benefits\ up\ to\ \$3500|salibandy\ voucher\ benefit\ \$625|salibandy\ voucher\ benefits\ \$625|salibandy\ voucher\ benefit\ \$675|salibandy\ voucher\ benefits\ \$675|salibandy\ voucher\ benefit\ for\ stepparents|salibandy\ voucher\ benefits\ for\ stepparents|salibandy\ voucher\ benefit\ for\ stepmothers|salibandy\ voucher\ benefits\ for\ stepmothers|salibandy\ voucher\ benefit\ for\ stepfathers|salibandy\ voucher\ benefits\ for\ stepfathers|salibandy\ voucher\ benefit\ for\ godparents|salibandy\ voucher\ benefits\ for\ godparents|salibandy\ voucher\ benefit\ for\ godmothers|salibandy\ voucher\ benefits\ for\ godmothers|salibandy\ voucher\ benefit\ for\ godfathers|salibandy\ voucher\ benefits\ for\ godfathers|salibandy\ voucher\ benefit\ for\ boyfriends|salibandy\ voucher\ benefits\ for\ boyfriends|salibandy\ voucher\ benefit\ for\ girlfriends|salibandy\ voucher\ benefits\ for\ girlfriends|salibandy\ voucher\ benefit\ marketplace|salibandy\ voucher\ benefits\ marketplace|salibandy\ voucher\ benefit\ store|salibandy\ voucher\ benefits\ store|salibandy\ voucher\ benefit\ shop|salibandy\ voucher\ benefits\ shop|salibandy\ voucher\ benefit\ catalog|salibandy\ voucher\ benefits\ catalog|salibandy\ voucher\ benefit\ catalogue|salibandy\ voucher\ benefits\ catalogue|salibandy\ voucher\ benefit\ directory|salibandy\ voucher\ benefits\ directory|salibandy\ voucher\ benefit\ guide|salibandy\ voucher\ benefits\ guide|salibandy\ voucher\ benefit\ handbook|salibandy\ voucher\ benefits\ handbook|salibandy\ voucher\ benefit\ every\ other\ month|salibandy\ voucher\ benefits\ every\ other\ month|salibandy\ voucher\ benefit\ every\ other\ year|salibandy\ voucher\ benefits\ every\ other\ year|salibandy\ voucher\ benefit\ every\ other\ week|salibandy\ voucher\ benefits\ every\ other\ week|salibandy\ voucher\ benefit\ twice\ weekly|salibandy\ voucher\ benefits\ twice\ weekly|salibandy\ voucher\ benefit\ twice\ monthly|salibandy\ voucher\ benefits\ twice\ monthly|salibandy\ voucher\ benefit\ twice\ yearly|salibandy\ voucher\ benefits\ twice\ yearly|salibandy\ voucher\ benefit\ once\ weekly|salibandy\ voucher\ benefits\ once\ weekly|salibandy\ voucher\ benefits\.\.\.|"salibandy\ voucher\ benefit"|"salibandy\ voucher\ benefits"|'salibandy\ voucher\ benefit'|'salibandy\ voucher\ benefits'|“salibandy\ voucher\ benefit”|“salibandy\ voucher\ benefits”|‘salibandy\ voucher\ benefit’|‘salibandy\ voucher\ benefits’|\[salibandy\ voucher\ benefit\]|\[salibandy\ voucher\ benefits\]|\{salibandy\ voucher\ benefit\}|\{salibandy\ voucher\ benefits\}|«salibandy\ voucher\ benefit»|«salibandy\ voucher\ benefits»|\(salibandy\ voucher\ benefit|\(salibandy\ voucher\ benefits|\[salibandy\ voucher\ benefit|\[salibandy\ voucher\ benefits|salibandy​\ voucher\ benefit|salibandy​\ voucher\ benefits|salibandy\ voucher\ bene​fit|salibandy\ voucher\ bene​fits|salibandy‌\ voucher\ benefit|salibandy‌\ voucher\ benefits|salibandy\ voucher\ bene‌fit|salibandy\ voucher\ bene‌fits|salibandy‍\ voucher\ benefit|salibandy‍\ voucher\ benefits|salibandy\ voucher\ bene‍fit|salibandy\ voucher\ bene‍fits|salibandy­\ voucher\ benefit|salibandy­\ voucher\ benefits|salibandy\ voucher\ bene­fit|salibandy\ voucher\ bene­fits|salibandy⁠\ voucher\ benefit|salibandy⁠\ voucher\ benefits|salibandy\ voucher\ bene⁠fit|salibandy\ voucher\ bene⁠fits|salibandy﻿\ voucher\ benefit|salibandy﻿\ voucher\ benefits|salibandy\ voucher\ bene﻿fit|salibandy\ voucher\ bene﻿fits|salibandy\ voucher\ benefit\ \&\ perks|salibandy\ voucher\ benefits\ \&\ perks|salibandy\ voucher\ benefit\ \+\ perks|salibandy\ voucher\ benefits\ \+\ perks|salibandy\ voucher\ benefit\ \&\ benefits|salibandy\ voucher\ benefits\ \&\ benefits|salibandy\ voucher\ benefit\ \+\ benefits|salibandy\ voucher\ benefits\ \+\ benefits|salibandy\ voucher\ benefit\ \&\ extras|salibandy\ voucher\ benefits\ \&\ extras|salibandy\ voucher\ benefit\ \+\ extras|salibandy\ voucher\ benefits\ \+\ extras|plus\ salibandy\ voucher\ benefit|plus\ salibandy\ voucher\ benefits|plus\ salibandy\ voucher\ benefit\ program|plus\ salibandy\ voucher\ benefits\ program|also\ salibandy\ voucher\ benefit|also\ salibandy\ voucher\ benefits|also\ salibandy\ voucher\ benefit\ program|also\ salibandy\ voucher\ benefits\ program|our\ salibandy\ voucher\ benefit\ scheme|our\ salibandy\ voucher\ benefits\ scheme|our\ salibandy\ voucher\ benefit\ perk|our\ salibandy\ voucher\ benefits\ perk|your\ salibandy\ voucher\ benefits\ program|your\ salibandy\ voucher\ benefits\ plan|your\ salibandy\ voucher\ benefit\ package|your\ salibandy\ voucher\ benefits\ package|your\ salibandy\ voucher\ benefit\ scheme|your\ salibandy\ voucher\ benefits\ scheme|your\ salibandy\ voucher\ benefit\ perk|your\ salibandy\ voucher\ benefits\ perk|the\ salibandy\ voucher\ benefits\ program|the\ salibandy\ voucher\ benefits\ scheme|the\ salibandy\ voucher\ benefits\ perk|a\ salibandy\ voucher\ benefits\ scheme|a\ salibandy\ voucher\ benefits\ perk|free\ salibandy\ voucher\ benefit\ package|free\ salibandy\ voucher\ benefits\ package|free\ salibandy\ voucher\ benefit\ scheme|free\ salibandy\ voucher\ benefits\ scheme|free\ salibandy\ voucher\ benefit\ perk|free\ salibandy\ voucher\ benefits\ perk|staff\ salibandy\ voucher\ benefits\ program|staff\ salibandy\ voucher\ benefit\ plan|staff\ salibandy\ voucher\ benefits\ plan|staff\ salibandy\ voucher\ benefit\ package|staff\ salibandy\ voucher\ benefits\ package|staff\ salibandy\ voucher\ benefit\ scheme|staff\ salibandy\ voucher\ benefits\ scheme|staff\ salibandy\ voucher\ benefit\ perk|staff\ salibandy\ voucher\ benefits\ perk|employee\ salibandy\ voucher\ benefits\ plan|employee\ salibandy\ voucher\ benefit\ package|employee\ salibandy\ voucher\ benefits\ package|employee\ salibandy\ voucher\ benefit\ scheme|employee\ salibandy\ voucher\ benefits\ scheme|employee\ salibandy\ voucher\ benefit\ perk|employee\ salibandy\ voucher\ benefits\ perk|monthly\ salibandy\ voucher\ benefit\ scheme|monthly\ salibandy\ voucher\ benefits\ scheme|monthly\ salibandy\ voucher\ benefit\ perk|monthly\ salibandy\ voucher\ benefits\ perk|annual\ salibandy\ voucher\ benefits\ program|annual\ salibandy\ voucher\ benefits\ plan|annual\ salibandy\ voucher\ benefits\ package|annual\ salibandy\ voucher\ benefit\ scheme|annual\ salibandy\ voucher\ benefits\ scheme|annual\ salibandy\ voucher\ benefit\ perk|annual\ salibandy\ voucher\ benefits\ perk|generous\ salibandy\ voucher\ benefits\ plan|generous\ salibandy\ voucher\ benefits\ package|generous\ salibandy\ voucher\ benefit\ scheme|generous\ salibandy\ voucher\ benefits\ scheme|generous\ salibandy\ voucher\ benefit\ perk|generous\ salibandy\ voucher\ benefits\ perk|paid\ salibandy\ voucher\ benefit\ program|paid\ salibandy\ voucher\ benefits\ program|paid\ salibandy\ voucher\ benefit\ plan|paid\ salibandy\ voucher\ benefits\ plan|paid\ salibandy\ voucher\ benefit\ package|paid\ salibandy\ voucher\ benefits\ package|paid\ salibandy\ voucher\ benefit\ scheme|paid\ salibandy\ voucher\ benefits\ scheme|paid\ salibandy\ voucher\ benefit\ perk|paid\ salibandy\ voucher\ benefits\ perk|includes\ salibandy\ voucher\ benefit\ program|includes\ salibandy\ voucher\ benefits\ program|includes\ salibandy\ voucher\ benefit\ plan|includes\ salibandy\ voucher\ benefits\ plan|includes\ salibandy\ voucher\ benefit\ package|includes\ salibandy\ voucher\ benefits\ package|includes\ salibandy\ voucher\ benefit\ scheme|includes\ salibandy\ voucher\ benefits\ scheme|includes\ salibandy\ voucher\ benefit\ perk|includes\ salibandy\ voucher\ benefits\ perk|with\ salibandy\ voucher\ benefit\ program|with\ salibandy\ voucher\ benefits\ program|with\ salibandy\ voucher\ benefit\ plan|with\ salibandy\ voucher\ benefits\ plan|with\ salibandy\ voucher\ benefit\ package|with\ salibandy\ voucher\ benefits\ package|with\ salibandy\ voucher\ benefit\ scheme|with\ salibandy\ voucher\ benefits\ scheme|with\ salibandy\ voucher\ benefit\ perk|with\ salibandy\ voucher\ benefits\ perk|salibandy\ voucher\ benefit\ for\ fiances|salibandy\ voucher\ benefits\ for\ fiances|salibandy\ voucher\ benefit\ for\ fiancees|salibandy\ voucher\ benefits\ for\ fiancees|salibandy\ voucher\ benefit\ for\ roommates|salibandy\ voucher\ benefits\ for\ roommates|salibandy\ voucher\ benefit\ for\ housemates|salibandy\ voucher\ benefits\ for\ housemates|salibandy\ voucher\ benefit\ for\ neighbors|salibandy\ voucher\ benefits\ for\ neighbors|salibandy\ voucher\ benefit\ for\ neighbours|salibandy\ voucher\ benefits\ for\ neighbours|salibandy\ voucher\ benefit\ for\ guests|salibandy\ voucher\ benefits\ for\ guests|salibandy\ voucher\ benefit\ for\ visitors|salibandy\ voucher\ benefits\ for\ visitors|salibandy\ voucher\ benefit\ lounge|salibandy\ voucher\ benefits\ lounge|salibandy\ voucher\ benefit\ room|salibandy\ voucher\ benefits\ room|salibandy\ voucher\ benefit\ space|salibandy\ voucher\ benefits\ space|salibandy\ voucher\ benefit\ area|salibandy\ voucher\ benefits\ area|salibandy\ voucher\ benefit\ zone|salibandy\ voucher\ benefits\ zone|salibandy\ voucher\ benefit\ corner|salibandy\ voucher\ benefits\ corner|salibandy\ voucher\ benefit\ hub|salibandy\ voucher\ benefits\ hub|salibandy\ voucher\ benefit\ club|salibandy\ voucher\ benefits\ club|salibandy\ voucher\ benefit\ \$4000|salibandy\ voucher\ benefits\ \$4000|salibandy\ voucher\ benefit\ worth\ \$4000|salibandy\ voucher\ benefits\ worth\ \$4000|salibandy\ voucher\ benefit\ up\ to\ \$4000|salibandy\ voucher\ benefits\ up\ to\ \$4000|salibandy\ voucher\ benefit\ \$725|salibandy\ voucher\ benefits\ \$725|salibandy\ voucher\ benefit\ \$775|salibandy\ voucher\ benefits\ \$775|salibandy\ voucher\ benefit\ every\ fortnight|salibandy\ voucher\ benefits\ every\ fortnight|salibandy\ voucher\ benefit\ fortnightly|salibandy\ voucher\ benefits\ fortnightly|salibandy\ voucher\ benefit\ biweekly|salibandy\ voucher\ benefits\ biweekly|salibandy\ voucher\ benefit\ every\ two\ weeks|salibandy\ voucher\ benefits\ every\ two\ weeks|salibandy\ voucher\ benefit\ every\ two\ months|salibandy\ voucher\ benefits\ every\ two\ months|salibandy\ voucher\ benefit\~|salibandy\ voucher\ benefits\~|salibandy\ voucher\ benefit\*|salibandy\ voucher\ benefits\*|salibandy\ voucher\ benefit\ for\ landlords|salibandy\ voucher\ benefits\ for\ landlords|salibandy\ voucher\ benefit\ for\ landladies|salibandy\ voucher\ benefits\ for\ landladies|salibandy\ voucher\ benefit\ for\ tenants|salibandy\ voucher\ benefits\ for\ tenants|salibandy\ voucher\ benefit\ for\ renters|salibandy\ voucher\ benefits\ for\ renters|salibandy\ voucher\ benefit\ for\ homeowners|salibandy\ voucher\ benefits\ for\ homeowners|salibandy\ voucher\ benefit\ for\ residents|salibandy\ voucher\ benefits\ for\ residents|salibandy\ voucher\ benefit\ for\ occupants|salibandy\ voucher\ benefits\ for\ occupants|salibandy\ voucher\ benefit\ for\ dwellers|salibandy\ voucher\ benefits\ for\ dwellers|salibandy\ voucher\ benefit\ for\ lodgers|salibandy\ voucher\ benefits\ for\ lodgers|salibandy\ voucher\ benefit\ for\ boarders|salibandy\ voucher\ benefits\ for\ boarders|salibandy\ voucher\ benefit\ arena|salibandy\ voucher\ benefits\ arena|salibandy\ voucher\ benefit\ stadium|salibandy\ voucher\ benefits\ stadium|salibandy\ voucher\ benefit\ venue|salibandy\ voucher\ benefits\ venue|salibandy\ voucher\ benefit\ campus|salibandy\ voucher\ benefits\ campus|salibandy\ voucher\ benefit\ facility|salibandy\ voucher\ benefits\ facility|salibandy\ voucher\ benefit\ complex|salibandy\ voucher\ benefits\ complex|salibandy\ voucher\ benefit\ pavilion|salibandy\ voucher\ benefits\ pavilion|salibandy\ voucher\ benefit\ terrace|salibandy\ voucher\ benefits\ terrace|salibandy\ voucher\ benefit\ balcony|salibandy\ voucher\ benefits\ balcony|salibandy\ voucher\ benefit\ deck|salibandy\ voucher\ benefits\ deck|salibandy\ voucher\ benefit\ patio|salibandy\ voucher\ benefits\ patio|salibandy\ voucher\ benefit\ \$4500|salibandy\ voucher\ benefits\ \$4500|salibandy\ voucher\ benefit\ worth\ \$4500|salibandy\ voucher\ benefits\ worth\ \$4500|salibandy\ voucher\ benefit\ up\ to\ \$4500|salibandy\ voucher\ benefits\ up\ to\ \$4500|salibandy\ voucher\ benefit\ \$825|salibandy\ voucher\ benefits\ \$825|salibandy\ voucher\ benefit\ \$875|salibandy\ voucher\ benefits\ \$875|salibandy\ voucher\ benefit\ each\ quarter|salibandy\ voucher\ benefits\ each\ quarter|salibandy\ voucher\ benefit\ per\ quarter|salibandy\ voucher\ benefits\ per\ quarter|salibandy\ voucher\ benefit\ every\ semester|salibandy\ voucher\ benefits\ every\ semester|salibandy\ voucher\ benefit\ each\ semester|salibandy\ voucher\ benefits\ each\ semester|salibandy\ voucher\ benefit\ per\ semester|salibandy\ voucher\ benefits\ per\ semester|salibandy\ voucher\ benefit\ every\ trimester|salibandy\ voucher\ benefits\ every\ trimester|salibandy\ voucher\ benefit\^|salibandy\ voucher\ benefits\^|salibandy\ voucher\ benefit\#|salibandy\ voucher\ benefits\#|salibandy\ voucher\ benefit@|salibandy\ voucher\ benefits@|•salibandy\ voucher\ benefit|•salibandy\ voucher\ benefits|\*\ salibandy\ voucher\ benefit|\*\ salibandy\ voucher\ benefits|>\ salibandy\ voucher\ benefit|>\ salibandy\ voucher\ benefits|—\ salibandy\ voucher\ benefit|—\ salibandy\ voucher\ benefits|–\ salibandy\ voucher\ benefit|–\ salibandy\ voucher\ benefits|enjoy\ salibandy\ voucher\ benefit|enjoy\ salibandy\ voucher\ benefits|enjoy\ salibandy\ voucher\ benefit\ program|enjoy\ salibandy\ voucher\ benefits\ program|get\ salibandy\ voucher\ benefit|get\ salibandy\ voucher\ benefits|get\ salibandy\ voucher\ benefit\ program|get\ salibandy\ voucher\ benefits\ program|receive\ salibandy\ voucher\ benefit|receive\ salibandy\ voucher\ benefits|receive\ salibandy\ voucher\ benefit\ program|receive\ salibandy\ voucher\ benefits\ program|offering\ salibandy\ voucher\ benefit|offering\ salibandy\ voucher\ benefits|offering\ salibandy\ voucher\ benefit\ program|offering\ salibandy\ voucher\ benefits\ program|providing\ salibandy\ voucher\ benefit|providing\ salibandy\ voucher\ benefits|providing\ salibandy\ voucher\ benefit\ program|providing\ salibandy\ voucher\ benefits\ program|featuring\ salibandy\ voucher\ benefit|featuring\ salibandy\ voucher\ benefits|featuring\ salibandy\ voucher\ benefit\ program|featuring\ salibandy\ voucher\ benefits\ program|salibandy\ voucher\ benefit\ \&\ rewards|salibandy\ voucher\ benefits\ \&\ rewards|salibandy\ voucher\ benefit\ \+\ rewards|salibandy\ voucher\ benefits\ \+\ rewards|salibandy\ voucher\ benefit\ \&\ savings|salibandy\ voucher\ benefits\ \&\ savings|salibandy\ voucher\ benefit\ \+\ savings|salibandy\ voucher\ benefits\ \+\ savings|salibandy\ voucher\ benefit\ \&\ discounts|salibandy\ voucher\ benefits\ \&\ discounts|salibandy\ voucher\ benefit\ \+\ discounts|salibandy\ voucher\ benefits\ \+\ discounts|‹salibandy\ voucher\ benefit›|‹salibandy\ voucher\ benefits›|„salibandy\ voucher\ benefit“|„salibandy\ voucher\ benefits“|〈salibandy\ voucher\ benefit〉|〈salibandy\ voucher\ benefits〉|​salibandy\ voucher\ benefit|​salibandy\ voucher\ benefits|salibandy\ voucher\ benefit​|salibandy\ voucher\ benefits​|⁠salibandy\ voucher\ benefit|⁠salibandy\ voucher\ benefits|salibandy\ voucher\ benefit⁠|salibandy\ voucher\ benefits⁠|﻿salibandy\ voucher\ benefit|﻿salibandy\ voucher\ benefits|salibandy\ voucher\ benefit﻿|salibandy\ voucher\ benefits﻿|great\ salibandy\ voucher\ benefit|great\ salibandy\ voucher\ benefits|great\ salibandy\ voucher\ benefit\ program|discounted\ salibandy\ voucher\ benefit|discounted\ salibandy\ voucher\ benefits|discounted\ salibandy\ voucher\ benefit\ program|employer\-paid\ salibandy\ voucher\ benefit|employer\-paid\ salibandy\ voucher\ benefits|employer\-paid\ salibandy\ voucher\ benefit\ program|company\-paid\ salibandy\ voucher\ benefit|company\-paid\ salibandy\ voucher\ benefits|company\-paid\ salibandy\ voucher\ benefit\ program|exclusive\ salibandy\ voucher\ benefit|exclusive\ salibandy\ voucher\ benefits|exclusive\ salibandy\ voucher\ benefit\ program|premium\ salibandy\ voucher\ benefit|premium\ salibandy\ voucher\ benefits|premium\ salibandy\ voucher\ benefit\ program|salibandy\ voucher\ benefit\ after\ probation|salibandy\ voucher\ benefits\ after\ probation|salibandy\ voucher\ benefit\ for\ part\-time\ employees|salibandy\ voucher\ benefits\ for\ part\-time\ employees|salibandy\ voucher\ benefit\ for\ full\-time\ employees|salibandy\ voucher\ benefits\ for\ full\-time\ employees|salibandy\ voucher\ benefit\?\?|salibandy\ voucher\ benefits\?\?|salibandy\ voucher\ benefits!\?|salibandy\ voucher\ benefit\ for\ customers|salibandy\ voucher\ benefits\ for\ customers|salibandy\ voucher\ benefit\ for\ clients|salibandy\ voucher\ benefits\ for\ clients|salibandy\ voucher\ benefits\ for\ members|salibandy\ voucher\ benefit\ for\ subscribers|salibandy\ voucher\ benefits\ for\ subscribers|salibandy\ voucher\ benefit\ for\ patrons|salibandy\ voucher\ benefits\ for\ patrons|salibandy\ voucher\ benefit\ for\ shoppers|salibandy\ voucher\ benefits\ for\ shoppers|salibandy\ voucher\ benefit\ for\ buyers|salibandy\ voucher\ benefits\ for\ buyers|salibandy\ voucher\ benefit\ for\ users|salibandy\ voucher\ benefits\ for\ users|salibandy\ voucher\ benefit\ studio|salibandy\ voucher\ benefits\ studio|salibandy\ voucher\ benefit\ gymnasium|salibandy\ voucher\ benefits\ gymnasium|salibandy\ voucher\ benefit\ courtyard|salibandy\ voucher\ benefits\ courtyard|salibandy\ voucher\ benefit\ garden|salibandy\ voucher\ benefits\ garden|salibandy\ voucher\ benefit\ rooftop|salibandy\ voucher\ benefits\ rooftop|salibandy\ voucher\ benefit\ clubhouse|salibandy\ voucher\ benefits\ clubhouse|salibandy\ voucher\ benefit\ lodge|salibandy\ voucher\ benefits\ lodge|salibandy\ voucher\ benefit\ resort|salibandy\ voucher\ benefits\ resort|salibandy\ voucher\ benefit\ \$5000|salibandy\ voucher\ benefits\ \$5000|salibandy\ voucher\ benefit\ worth\ \$5000|salibandy\ voucher\ benefits\ worth\ \$5000|salibandy\ voucher\ benefit\ up\ to\ \$5000|salibandy\ voucher\ benefits\ up\ to\ \$5000|salibandy\ voucher\ benefit\ \$925|salibandy\ voucher\ benefits\ \$925|salibandy\ voucher\ benefit\ \$975|salibandy\ voucher\ benefits\ \$975|salibandy\ voucher\ benefit\ per\ annum|salibandy\ voucher\ benefits\ per\ annum|salibandy\ voucher\ benefit\ each\ trimester|salibandy\ voucher\ benefits\ each\ trimester|salibandy\ voucher\ benefit\ per\ trimester|salibandy\ voucher\ benefits\ per\ trimester|salibandy\ voucher\ benefit\ every\ academic\ year|salibandy\ voucher\ benefits\ every\ academic\ year|salibandy\ voucher\ benefit\ each\ academic\ year|salibandy\ voucher\ benefits\ each\ academic\ year|claim\ salibandy\ voucher\ benefit|claim\ salibandy\ voucher\ benefits|redeem\ salibandy\ voucher\ benefit|redeem\ salibandy\ voucher\ benefits|unlock\ salibandy\ voucher\ benefit|unlock\ salibandy\ voucher\ benefits|access\ salibandy\ voucher\ benefit|access\ salibandy\ voucher\ benefits|explore\ salibandy\ voucher\ benefit|explore\ salibandy\ voucher\ benefits|discover\ salibandy\ voucher\ benefit|discover\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ \&\ bonuses|salibandy\ voucher\ benefits\ \&\ bonuses|salibandy\ voucher\ benefit\ \+\ bonuses|salibandy\ voucher\ benefits\ \+\ bonuses|salibandy\ voucher\ benefit\ \&\ offers|salibandy\ voucher\ benefits\ \&\ offers|salibandy\ voucher\ benefit\ \+\ offers|salibandy\ voucher\ benefits\ \+\ offers|salibandy\ voucher\ benefit\ \&\ deals|salibandy\ voucher\ benefits\ \&\ deals|salibandy\ voucher\ benefit\ \+\ deals|salibandy\ voucher\ benefits\ \+\ deals|《salibandy\ voucher\ benefit》|《salibandy\ voucher\ benefits》|「salibandy\ voucher\ benefit」|「salibandy\ voucher\ benefits」|【salibandy\ voucher\ benefit】|【salibandy\ voucher\ benefits】|salibandy\ voucher\ benefit%|salibandy\ voucher\ benefits%|amazing\ salibandy\ voucher\ benefit|amazing\ salibandy\ voucher\ benefits|amazing\ salibandy\ voucher\ benefit\ program|wonderful\ salibandy\ voucher\ benefit|wonderful\ salibandy\ voucher\ benefits|wonderful\ salibandy\ voucher\ benefit\ program|outstanding\ salibandy\ voucher\ benefit|outstanding\ salibandy\ voucher\ benefits|outstanding\ salibandy\ voucher\ benefit\ program|exceptional\ salibandy\ voucher\ benefit|exceptional\ salibandy\ voucher\ benefits|exceptional\ salibandy\ voucher\ benefit\ program|special\ salibandy\ voucher\ benefit|special\ salibandy\ voucher\ benefits|special\ salibandy\ voucher\ benefit\ program|unique\ salibandy\ voucher\ benefit|unique\ salibandy\ voucher\ benefits|unique\ salibandy\ voucher\ benefit\ program|\$200\ salibandy\ voucher\ benefit|\$200\ salibandy\ voucher\ benefits|\$500\ salibandy\ voucher\ benefit|\$500\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ up\ to\ \$500|salibandy\ voucher\ benefits\ up\ to\ \$500|salibandy\ voucher\ benefit\ on\ fridays|salibandy\ voucher\ benefits\ on\ fridays|salibandy\ voucher\ benefit\ on\ weekends|salibandy\ voucher\ benefits\ on\ weekends|salibandy\ voucher\ benefit\ every\ friday|salibandy\ voucher\ benefit\ each\ friday|salibandy\ voucher\ benefit\ for\ athletes|salibandy\ voucher\ benefits\ for\ athletes|salibandy\ voucher\ benefit\ for\ players|salibandy\ voucher\ benefits\ for\ players|salibandy\ voucher\ benefit\ for\ coaches|salibandy\ voucher\ benefits\ for\ coaches|salibandy\ voucher\ benefit\ for\ referees|salibandy\ voucher\ benefits\ for\ referees|salibandy\ voucher\ benefit\ for\ spectators|salibandy\ voucher\ benefits\ for\ spectators|salibandy\ voucher\ benefit\ for\ fans|salibandy\ voucher\ benefits\ for\ fans|salibandy\ voucher\ benefit\ for\ supporters|salibandy\ voucher\ benefits\ for\ supporters|salibandy\ voucher\ benefit\ field|salibandy\ voucher\ benefits\ field|salibandy\ voucher\ benefit\ court|salibandy\ voucher\ benefits\ court|salibandy\ voucher\ benefit\ pitch|salibandy\ voucher\ benefits\ pitch|salibandy\ voucher\ benefit\ rink|salibandy\ voucher\ benefits\ rink|salibandy\ voucher\ benefit\ pool|salibandy\ voucher\ benefits\ pool|salibandy\ voucher\ benefit\ track|salibandy\ voucher\ benefits\ track|salibandy\ voucher\ benefit\ trail|salibandy\ voucher\ benefits\ trail|salibandy\ voucher\ benefit\ beach|salibandy\ voucher\ benefits\ beach|salibandy\ voucher\ benefit\ \$5500|salibandy\ voucher\ benefits\ \$5500|salibandy\ voucher\ benefit\ worth\ \$5500|salibandy\ voucher\ benefits\ worth\ \$5500|salibandy\ voucher\ benefit\ up\ to\ \$5500|salibandy\ voucher\ benefits\ up\ to\ \$5500|salibandy\ voucher\ benefit\ \$1025|salibandy\ voucher\ benefits\ \$1025|salibandy\ voucher\ benefit\ \$1075|salibandy\ voucher\ benefits\ \$1075|salibandy\ voucher\ benefit\ each\ season|salibandy\ voucher\ benefits\ each\ season|salibandy\ voucher\ benefit\ per\ season|salibandy\ voucher\ benefits\ per\ season|salibandy\ voucher\ benefit\ every\ term|salibandy\ voucher\ benefits\ every\ term|salibandy\ voucher\ benefit\ each\ term|salibandy\ voucher\ benefits\ each\ term|salibandy\ voucher\ benefit\ per\ term|salibandy\ voucher\ benefits\ per\ term|join\ salibandy\ voucher\ benefit|join\ salibandy\ voucher\ benefits|try\ salibandy\ voucher\ benefit|try\ salibandy\ voucher\ benefits|book\ salibandy\ voucher\ benefit|book\ salibandy\ voucher\ benefits|reserve\ salibandy\ voucher\ benefit|reserve\ salibandy\ voucher\ benefits|schedule\ salibandy\ voucher\ benefit|schedule\ salibandy\ voucher\ benefits|attend\ salibandy\ voucher\ benefit|attend\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ \&\ prizes|salibandy\ voucher\ benefits\ \&\ prizes|salibandy\ voucher\ benefit\ \+\ prizes|salibandy\ voucher\ benefits\ \+\ prizes|salibandy\ voucher\ benefit\ \&\ gifts|salibandy\ voucher\ benefits\ \&\ gifts|salibandy\ voucher\ benefit\ \+\ gifts|salibandy\ voucher\ benefits\ \+\ gifts|salibandy\ voucher\ benefit\ \&\ treats|salibandy\ voucher\ benefits\ \&\ treats|salibandy\ voucher\ benefit\ \+\ treats|salibandy\ voucher\ benefits\ \+\ treats|〔salibandy\ voucher\ benefit〕|〔salibandy\ voucher\ benefits〕|『salibandy\ voucher\ benefit』|『salibandy\ voucher\ benefits』|salibandy\ voucher\ benefit_|salibandy\ voucher\ benefits_|salibandy\ voucher\ benefit>|salibandy\ voucher\ benefits>|our\ weekly\ salibandy\ voucher\ benefit|our\ weekly\ salibandy\ voucher\ benefits|our\ monthly\ salibandy\ voucher\ benefit|our\ monthly\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefits\ of\ \$75|weekly\ salibandy\ voucher\ benefits\ package|salibandy\ voucher\ benefit\ for\ casual\ staff|salibandy\ voucher\ benefits\ for\ casual\ staff|salibandy\ voucher\ benefit\ for\ agency\ staff|salibandy\ voucher\ benefits\ for\ agency\ staff|salibandy\ voucher\ benefit\ for\ associates|salibandy\ voucher\ benefits\ for\ associates|salibandy\ voucher\ benefit\ for\ consultants|salibandy\ voucher\ benefits\ for\ consultants|salibandy\ voucher\ benefit\ for\ bar\ staff|salibandy\ voucher\ benefits\ for\ bar\ staff|salibandy\ voucher\ benefit\ for\ leadership|salibandy\ voucher\ benefits\ for\ leadership|salibandy\ voucher\ benefit\ for\ supervisors|salibandy\ voucher\ benefits\ for\ supervisors|salibandy\ voucher\ benefit\ of\ 200\ dollars|salibandy\ voucher\ benefits\ of\ 200\ dollars|salibandy\ voucher\ benefit\ for\ employees\ only|salibandy\ voucher\ benefits\ for\ employees\ only|salibandy\ voucher\ benefit\ up\ to\ \$50|salibandy\ voucher\ benefits\ up\ to\ \$50|salibandy\ voucher\ benefit\ \$50|salibandy\ voucher\ benefits\ \$50|salibandy\ voucher\ benefit\ \-\ free|salibandy\ voucher\ benefits\ \-\ free|salibandy\ voucher\ benefit\ starting\ now|salibandy\ voucher\ benefits\ starting\ now|unlimited\ salibandy\ voucher\ benefit|unlimited\ salibandy\ voucher\ benefits|unlimited\ salibandy\ voucher\ benefit\ program|full\ salibandy\ voucher\ benefit|full\ salibandy\ voucher\ benefits|full\ salibandy\ voucher\ benefit\ program|comprehensive\ salibandy\ voucher\ benefit|comprehensive\ salibandy\ voucher\ benefits|comprehensive\ salibandy\ voucher\ benefit\ program|onsite\ salibandy\ voucher\ benefit|onsite\ salibandy\ voucher\ benefits|onsite\ salibandy\ voucher\ benefit\ program|on\-site\ salibandy\ voucher\ benefit|on\-site\ salibandy\ voucher\ benefits|on\-site\ salibandy\ voucher\ benefit\ program|salibandy\ voucher\ benefit\ programme|salibandy\ voucher\ benefits\ programme|salibandy\ voucher\ benefit\ programmes|salibandy\ voucher\ benefit\ \(annual\)|salibandy\ voucher\ benefits\ \(annual\)|salibandy\ voucher\ benefit\ covered|salibandy\ voucher\ benefits\ covered|salibandy\ voucher\ benefit\ upon\ joining|salibandy\ voucher\ benefits\ upon\ joining|salibandy\ voucher\ benefit\ on\ joining|salibandy\ voucher\ benefit\ when\ you\ join|salibandy\ voucher\ benefit\ program:|salibandy\ voucher\ benefit\ program\?|salibandy\ voucher\ benefits\ program:|\*\*salibandy\ voucher\ benefit\ program\*\*|\*salibandy\ voucher\ benefit\ program\*|salibandy\ voucher\ benefit\ deals|salibandy\ voucher\ benefit\ offers|salibandy\ voucher\ benefits\ deals|salibandy\ voucher\ benefits\ offers|salibandy\ voucher\ benefit\ included\?|salibandy\ voucher\ benefits\ included\?|salibandy\ voucher\ benefit\ guaranteed|salibandy\ voucher\ benefits\ guaranteed|salibandy\ voucher\ benefit\ on\ us|salibandy\ voucher\ benefits\ on\ us|salibandy\ voucher\ benefit\ too|salibandy\ voucher\ benefits\ too|salibandy\ voucher\ benefit\ in\ pay|salibandy\ voucher\ benefits\ in\ pay|salibandy\ voucher\ benefit\ \(level\ 2\)|salibandy\ voucher\ benefits\ \(level\ 2\)|salibandy\ voucher\ benefit\ level\ 2|salibandy\ voucher\ benefits\ level\ 2|salibandy\ voucher\ benefit\ \(level\ 3\)|salibandy\ voucher\ benefit\ level\ 3|salibandy\ voucher\ benefit\ \(optional\)|salibandy\ voucher\ benefits\ \(optional\)|salibandy\ voucher\ benefit\ \(voluntary\)|salibandy\ voucher\ benefits\ \(voluntary\)|salibandy\ voucher\ benefit\ \(elective\)|salibandy\ voucher\ benefits\ \(elective\)|salibandy\ voucher\ benefit\ \(extra\)|salibandy\ voucher\ benefits\ \(extra\)|salibandy\ voucher\ benefit\ \(bonus\)|salibandy\ voucher\ benefits\ \(bonus\)|salibandy\ voucher\ benefit\ \(additional\)|salibandy\ voucher\ benefits\ \(additional\)|salibandy\ voucher\ benefit\ \(available\)|salibandy\ voucher\ benefits\ \(available\)|salibandy\ voucher\ benefit\ \(offered\)|salibandy\ voucher\ benefits\ \(offered\)|salibandy\ voucher\ benefit\ \(provided\)|salibandy\ voucher\ benefits\ \(provided\)|salibandy\ voucher\ benefit\ \(complimentary\)|salibandy\ voucher\ benefits\ \(complimentary\)|salibandy\ voucher\ benefit\ \(free\ of\ charge\)|salibandy\ voucher\ benefits\ \(free\ of\ charge\)|salibandy\ voucher\ benefit\ \(at\ no\ cost\)|salibandy\ voucher\ benefits\ \(at\ no\ cost\)|salibandy\ voucher\ benefit\ \(where\ applicable\)|salibandy\ voucher\ benefits\ \(where\ applicable\)|salibandy\ voucher\ benefit\ \(subject\ to\ availability\)|salibandy\ voucher\ benefits\ \(subject\ to\ availability\)|salibandy\ voucher\ benefit\ \(terms\ apply\)|salibandy\ voucher\ benefits\ \(terms\ apply\)|salibandy\ voucher\ benefit\ optional|salibandy\ voucher\ benefits\ optional|optional\ salibandy\ voucher\ benefit|optional\ salibandy\ voucher\ benefits|salibandy\ voucher\ optional\ benefit|salibandy\ voucher\ optional\ benefits|salibandy\ voucher\ benefit\ as\ an\ extra|salibandy\ voucher\ benefits\ as\ an\ extra|salibandy\ voucher\ benefit\ as\ a\ bonus|salibandy\ voucher\ benefits\ as\ a\ bonus|salibandy\ voucher\ benefit\ where\ applicable|salibandy\ voucher\ benefits\ where\ applicable|salibandy\ voucher\ benefit\ subject\ to\ availability|salibandy\ voucher\ benefits\ subject\ to\ availability|salibandy\ voucher\ benefit\ terms\ apply|salibandy\ voucher\ benefits\ terms\ apply|salibandy\ voucher\ benefit\ at\ no\ extra\ cost|salibandy\ voucher\ benefits\ at\ no\ extra\ cost|salibandy\ voucher\ benefit\ free\ of\ charge|salibandy\ voucher\ benefits\ free\ of\ charge|salibandy\ voucher\ benefit\ at\ no\ charge|salibandy\ voucher\ benefits\ at\ no\ charge|salibandy\ voucher\ benefit\ as\ part\ of\ compensation|salibandy\ voucher\ benefits\ as\ part\ of\ compensation|salibandy\ voucher\ benefit\ available\ now|salibandy\ voucher\ benefits\ available\ now|salibandy\ voucher\ benefit\ to\ employees|salibandy\ voucher\ benefits\ to\ employees|salibandy\ voucher\ benefit\ offering|salibandy\ voucher\ benefits\ offering|salibandy\ voucher\ benefit\ as\ well|salibandy\ voucher\ benefits\ as\ well|salibandy\ voucher\ benefit\ daily|salibandy\ voucher\ benefits\ daily|salibandy\ voucher\ benefit\ at\ work|salibandy\ voucher\ benefits\ at\ work|salibandy\ voucher\ benefit\ on\ site|salibandy\ voucher\ benefits\ on\ site|salibandy\ voucher\ benefit\ program\ at\ work|salibandy\ voucher\ benefit\ program\ on\ site|salibandy\ voucher\ benefit—included|salibandy\ voucher\ benefits—included|salibandy\ voucher\ benefit\ \&\ program|salibandy\ voucher\ benefits\ \&\ program|salibandy\ voucher\ benefit\ \(no\ cost\)|salibandy\ voucher\ benefits\ \(no\ cost\)|salibandy\ voucher\ benefit\ for\ the\ season|salibandy\ voucher\ benefits\ for\ the\ season|salibandy\ voucher\ benefit\ annual|salibandy\ voucher\ benefits\ annual|eligible\ for\ salibandy\ voucher\ benefit|eligible\ for\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ eligible|salibandy\ voucher\ benefits\ eligible|free\ salibandy\ voucher\ benefit\ \(optional\)|free\ salibandy\ voucher\ benefits\ \(optional\)|salibandy\ voucher\ benefit\ \(perk\)|salibandy\ voucher\ benefits\ \(perk\)|salibandy\ voucher\ benefit\ \(yearly\)|salibandy\ voucher\ benefits\ \(yearly\)|salibandy\ voucher\ benefit\ \(seasonal\)|salibandy\ voucher\ benefits\ \(seasonal\)|salibandy\ voucher\ benefit\ \(unlimited\)|salibandy\ voucher\ benefits\ \(unlimited\)|salibandy\ voucher\ benefit\ \(for\ all\)|salibandy\ voucher\ benefits\ \(for\ all\)|salibandy\ voucher\ benefit\ \(season\)|salibandy\ voucher\ benefits\ \(season\)|salibandy\ voucher\ benefit\ for\ cousin|salibandy\ voucher\ benefits\ for\ cousin|salibandy\ voucher\ benefit\ for\ son|salibandy\ voucher\ benefits\ for\ son|salibandy\ voucher\ benefit\ for\ daughter|salibandy\ voucher\ benefits\ for\ daughter|salibandy\ voucher\ benefit\ for\ brother|salibandy\ voucher\ benefits\ for\ brother|salibandy\ voucher\ benefit\ for\ sister|salibandy\ voucher\ benefits\ for\ sister|salibandy\ voucher\ benefit\ for\ husband|salibandy\ voucher\ benefits\ for\ husband|salibandy\ voucher\ benefit\ for\ wife|salibandy\ voucher\ benefits\ for\ wife|salibandy\ voucher\ benefit\ for\ niece|salibandy\ voucher\ benefits\ for\ niece|salibandy\ voucher\ benefit\ for\ nephew|salibandy\ voucher\ benefits\ for\ nephew|salibandy\ voucher\ benefit\ for\ uncle|salibandy\ voucher\ benefits\ for\ uncle|salibandy\ voucher\ benefit\ for\ aunt|salibandy\ voucher\ benefits\ for\ aunt|salibandy\ voucher\ benefit\ for\ grandchild|salibandy\ voucher\ benefits\ for\ grandchild|salibandy\ voucher\ benefit\ for\ sibling|salibandy\ voucher\ benefits\ for\ sibling|salibandy\ voucher\ benefit\ for\ parent|salibandy\ voucher\ benefits\ for\ parent|salibandy\ voucher\ benefit\ for\ mother|salibandy\ voucher\ benefits\ for\ mother|salibandy\ voucher\ benefit\ for\ father|salibandy\ voucher\ benefits\ for\ father|salibandy\ voucher\ benefit\ for\ child|salibandy\ voucher\ benefits\ for\ child|salibandy\ voucher\ benefit\ for\ spouse|salibandy\ voucher\ benefits\ for\ spouse|salibandy\ voucher\ benefit\ for\ partner|salibandy\ voucher\ benefits\ for\ partner|salibandy\ voucher\ benefit\ for\ dependent|salibandy\ voucher\ benefits\ for\ dependent|salibandy\ voucher\ benefit\ for\ retiree|salibandy\ voucher\ benefits\ for\ retiree|salibandy\ voucher\ benefit\ for\ veteran|salibandy\ voucher\ benefits\ for\ veteran|salibandy\ voucher\ benefit\ for\ senior|salibandy\ voucher\ benefits\ for\ senior|salibandy\ voucher\ benefit\ for\ grandparent|salibandy\ voucher\ benefits\ for\ grandparent|salibandy\ voucher\ benefit\ for\ toddler|salibandy\ voucher\ benefits\ for\ toddler|salibandy\ voucher\ benefit\ for\ infant|salibandy\ voucher\ benefits\ for\ infant|salibandy\ voucher\ benefit\ for\ baby|salibandy\ voucher\ benefits\ for\ baby|salibandy\ voucher\ benefit\ for\ teen|salibandy\ voucher\ benefits\ for\ teen|salibandy\ voucher\ benefit\ for\ teenager|salibandy\ voucher\ benefits\ for\ teenager|salibandy\ voucher\ benefit\ for\ adult|salibandy\ voucher\ benefits\ for\ adult|salibandy\ voucher\ benefit\ for\ woman|salibandy\ voucher\ benefits\ for\ woman|salibandy\ voucher\ benefit\ for\ man|salibandy\ voucher\ benefits\ for\ man|salibandy\ voucher\ benefit\ for\ girl|salibandy\ voucher\ benefits\ for\ girl|salibandy\ voucher\ benefit\ for\ boy|salibandy\ voucher\ benefits\ for\ boy|salibandy\ voucher\ benefit\ for\ your\ family|salibandy\ voucher\ benefits\ for\ your\ family|salibandy\ voucher\ benefit\ for\ family|salibandy\ voucher\ benefits\ for\ family|salibandy\ voucher\ benefit\ for\ your\ friends|salibandy\ voucher\ benefits\ for\ your\ friends|salibandy\ voucher\ benefit\ program\ included|salibandy\ voucher\ benefits\ program\ included|salibandy\ voucher\ benefit\ package\ included|salibandy\ voucher\ benefits\ package\ included|salibandy\ voucher\ benefit\ plan\ included|salibandy\ voucher\ benefits\ plan\ included|salibandy\ voucher\ benefit\ for\ coworkers|salibandy\ voucher\ benefits\ for\ coworkers|salibandy\ voucher\ benefit\ for\ co\-workers|salibandy\ voucher\ benefits\ for\ co\-workers|salibandy\ voucher\ benefit\ for\ coworker|salibandy\ voucher\ benefits\ for\ coworker|salibandy\ voucher\ benefit\ tomorrow|salibandy\ voucher\ benefits\ tomorrow|salibandy\ voucher\ benefit\ forever|salibandy\ voucher\ benefits\ forever|salibandy\ voucher\ benefit\ plus|salibandy\ voucher\ benefits\ plus|salibandy\ voucher\ benefit\ tonight|salibandy\ voucher\ benefits\ tonight|salibandy\ voucher\ benefit\ always|salibandy\ voucher\ benefits\ always|salibandy\ voucher\ benefit\ gym|salibandy\ voucher\ benefits\ gym|salibandy\ voucher\ benefit\ \(gym\)|salibandy\ voucher\ benefits\ \(gym\)|salibandy\ voucher\ benefit\ for\ friend|salibandy\ voucher\ benefits\ for\ friend|salibandy\ voucher\ benefit\ for\ friends|salibandy\ voucher\ benefits\ for\ friends|salibandy\ voucher\ benefit\ for\ grandma|salibandy\ voucher\ benefits\ for\ grandma|salibandy\ voucher\ benefit\ for\ grandpa|salibandy\ voucher\ benefits\ for\ grandpa|salibandy\ voucher\ benefit\ for\ roommate|salibandy\ voucher\ benefits\ for\ roommate|salibandy\ voucher\ benefit\ for\ boyfriend|salibandy\ voucher\ benefits\ for\ boyfriend|salibandy\ voucher\ benefit\ for\ girlfriend|salibandy\ voucher\ benefits\ for\ girlfriend|salibandy\ voucher\ benefit\ of\ \$650|salibandy\ voucher\ benefits\ of\ \$650|salibandy\ voucher\ benefit\ worth\ \$650|salibandy\ voucher\ benefits\ worth\ \$650|salibandy\ voucher\ benefit\ up\ to\ \$650|salibandy\ voucher\ benefits\ up\ to\ \$650|salibandy\ voucher\ benefit\ \$650|salibandy\ voucher\ benefits\ \$650|salibandy\ voucher\ benefit\ of\ \$750|salibandy\ voucher\ benefits\ of\ \$750|salibandy\ voucher\ benefit\ worth\ \$750|salibandy\ voucher\ benefits\ worth\ \$750|salibandy\ voucher\ benefit\ up\ to\ \$750|salibandy\ voucher\ benefits\ up\ to\ \$750|salibandy\ voucher\ benefit\ \$750|salibandy\ voucher\ benefits\ \$750|salibandy\ voucher\ benefit\ of\ \$850|salibandy\ voucher\ benefits\ of\ \$850|salibandy\ voucher\ benefit\ worth\ \$850|salibandy\ voucher\ benefits\ worth\ \$850|salibandy\ voucher\ benefit\ up\ to\ \$850|salibandy\ voucher\ benefits\ up\ to\ \$850|salibandy\ voucher\ benefit\ \$850|salibandy\ voucher\ benefits\ \$850|salibandy\ voucher\ benefit\ \(pool\)|salibandy\ voucher\ benefits\ \(pool\)|salibandy\ voucher\ benefit\ \(court\)|salibandy\ voucher\ benefits\ \(court\)|salibandy\ voucher\ benefit\ \(field\)|salibandy\ voucher\ benefits\ \(field\)|salibandy\ voucher\ benefit\ \(track\)|salibandy\ voucher\ benefits\ \(track\)|salibandy\ voucher\ benefit\ \(rink\)|salibandy\ voucher\ benefits\ \(rink\)|salibandy\ voucher\ benefit\ \(studio\)|salibandy\ voucher\ benefits\ \(studio\)|salibandy\ voucher\ benefit"|salibandy\ voucher\ benefits"|salibandy\ voucher\ benefit'|salibandy\ voucher\ benefits'|salibandy\ voucher\ benefit\]|salibandy\ voucher\ benefits\]|salibandy\ voucher\ benefit\}|salibandy\ voucher\ benefits\}|salibandy\ voucher\ benefit”|salibandy\ voucher\ benefits”|salibandy\ voucher\ benefit’|salibandy\ voucher\ benefits’|salibandy\ voucher\ benefit»|salibandy\ voucher\ benefits»|employer\ salibandy\ voucher\ benefit|employer\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ paid|salibandy\ voucher\ benefits\ paid|salibandy\ voucher\ benefit\ quarterly|salibandy\ voucher\ benefits\ quarterly|salibandy\ voucher\ benefit\ 2x\ a\ month|salibandy\ voucher\ benefits\ 2x\ a\ month|salibandy\ voucher\ benefit\ 2x\ per\ month|salibandy\ voucher\ benefits\ 2x\ per\ month|salibandy\ voucher\ benefit\ 2x\ monthly|salibandy\ voucher\ benefits\ 2x\ monthly|\-\ salibandy\ voucher\ benefit|\-\ salibandy\ voucher\ benefits|•\ salibandy\ voucher\ benefit|•\ salibandy\ voucher\ benefits|·\ salibandy\ voucher\ benefit|·\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ —|salibandy\ voucher\ benefits\ —|salibandy\ voucher\ benefit\ •|salibandy\ voucher\ benefits\ •|salibandy\ voucher\ benefit\ \(sauna\)|salibandy\ voucher\ benefits\ \(sauna\)|salibandy\ voucher\ benefit\ \(spa\)|salibandy\ voucher\ benefits\ \(spa\)|salibandy\ voucher\ benefit\ sauna|salibandy\ voucher\ benefits\ sauna|salibandy\ voucher\ benefit\ spa|salibandy\ voucher\ benefits\ spa|salibandy\ voucher\ benefit\ for\ pets|salibandy\ voucher\ benefits\ for\ pets|salibandy\ voucher\ benefit\ for\ pet|salibandy\ voucher\ benefits\ for\ pet|salibandy\ voucher\ benefit\ plus\ perks|salibandy\ voucher\ benefits\ plus\ perks|salibandy\ voucher\ benefit\ plus\ benefits|salibandy\ voucher\ benefits\ plus\ benefits|salibandy\ voucher\ benefit\ plus\ extras|salibandy\ voucher\ benefits\ plus\ extras|salibandy\ voucher\ benefit\ plus\ rewards|salibandy\ voucher\ benefits\ plus\ rewards|salibandy\ voucher\ benefit\ plus\ bonuses|salibandy\ voucher\ benefits\ plus\ bonuses|salibandy\ voucher\ benefit\ of\ \$450|salibandy\ voucher\ benefits\ of\ \$450|salibandy\ voucher\ benefit\ worth\ \$450|salibandy\ voucher\ benefits\ worth\ \$450|salibandy\ voucher\ benefit\ up\ to\ \$450|salibandy\ voucher\ benefits\ up\ to\ \$450|salibandy\ voucher\ benefit\ \$450|salibandy\ voucher\ benefits\ \$450|salibandy\ voucher\ benefit\ of\ \$550|salibandy\ voucher\ benefits\ of\ \$550|salibandy\ voucher\ benefit\ worth\ \$550|salibandy\ voucher\ benefits\ worth\ \$550|salibandy\ voucher\ benefit\ up\ to\ \$550|salibandy\ voucher\ benefits\ up\ to\ \$550|salibandy\ voucher\ benefit\ \$550|salibandy\ voucher\ benefits\ \$550|salibandy\ voucher\ benefit\ of\ \$350|salibandy\ voucher\ benefits\ of\ \$350|salibandy\ voucher\ benefit\ worth\ \$350|salibandy\ voucher\ benefits\ worth\ \$350|salibandy\ voucher\ benefit\ up\ to\ \$350|salibandy\ voucher\ benefits\ up\ to\ \$350|salibandy\ voucher\ benefit\ \$350|salibandy\ voucher\ benefits\ \$350|\$350\ salibandy\ voucher\ benefit|\$350\ salibandy\ voucher\ benefits|up\ to\ \$350\ salibandy\ voucher\ benefit|up\ to\ \$350\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ of\ \$1050|salibandy\ voucher\ benefits\ of\ \$1050|salibandy\ voucher\ benefit\ worth\ \$1050|salibandy\ voucher\ benefits\ worth\ \$1050|salibandy\ voucher\ benefit\ up\ to\ \$1050|salibandy\ voucher\ benefits\ up\ to\ \$1050|salibandy\ voucher\ benefit\ \$1050|salibandy\ voucher\ benefits\ \$1050|\$1050\ salibandy\ voucher\ benefit|\$1050\ salibandy\ voucher\ benefits|up\ to\ \$1050\ salibandy\ voucher\ benefit|up\ to\ \$1050\ salibandy\ voucher\ benefits|salibandy\ voucher\ benefit\ for\ dogs|salibandy\ voucher\ benefits\ for\ dogs|salibandy\ voucher\ benefit\ for\ cats|salibandy\ voucher\ benefits\ for\ cats|salibandy\ voucher\ benefit\ for\ pet\ owners|salibandy\ voucher\ benefits\ for\ pet\ owners|salibandy\ voucher\ benefit\ \(dogs\)|salibandy\ voucher\ benefits\ \(dogs\)|salibandy\ voucher\ benefit\ \(cats\)|salibandy\ voucher\ benefits\ \(cats\)|salibandy\ voucher\ benefit\ 3x\ a\ month|salibandy\ voucher\ benefits\ 3x\ a\ month|salibandy\ voucher\ benefit\ 3x\ per\ month|salibandy\ voucher\ benefits\ 3x\ per\ month|salibandy\ voucher\ benefit\ 3x\ monthly|salibandy\ voucher\ benefits\ 3x\ monthly|salibandy\ voucher\ benefit\ twice\ per\ month|salibandy\ voucher\ benefits\ twice\ per\ month|salibandy\ voucher\ benefit\ once\ per\ month|salibandy\ voucher\ benefits\ once\ per\ month|salibandy\ voucher\ benefit\ for\ teams|salibandy\ voucher\ benefits\ for\ teams|salibandy\ voucher\ benefit\ for\ the\ teams|salibandy\ voucher\ benefits\ for\ the\ teams|salibandy\ voucher\ benefit\ payment|salibandy\ voucher\ benefits\ payment|salibandy\ voucher\ benefit\ payments|salibandy\ voucher\ benefits\ payments|salibandy\ voucher\ benefit\ contribution|salibandy\ voucher\ benefits\ contribution|salibandy\ voucher\ benefit\ contributions|salibandy\ voucher\ benefits\ contributions|salibandy\ voucher\ benefit\ program\ \$400|salibandy\ voucher\ benefits\ program\ \$400|salibandy\ voucher\ benefit\ package\ \$400|salibandy\ voucher\ benefits\ package\ \$400|salibandy\ voucher\ benefit\ plan\ \$400|salibandy\ voucher\ benefits\ plan\ \$400|salibandy\ voucher\ benefit\ program\ worth\ \$400|salibandy\ voucher\ benefits\ program\ worth\ \$400|salibandy\ voucher\ benefit\ package\ worth\ \$400|salibandy\ voucher\ benefits\ package\ worth\ \$400|free\ salibandy\ voucher\ benefit\ \$400|free\ salibandy\ voucher\ benefits\ \$400|salibandy\ voucher\ benefit\ for\ staff\?|salibandy\ voucher\ benefits\ for\ staff\?|salibandy\ voucher\ benefit\ for\ employees\?|salibandy\ voucher\ benefits\ for\ employees\?|salibandy\ voucher\ benefit\ for\ staff:|salibandy\ voucher\ benefits\ for\ staff:|salibandy\ voucher\ benefit\ for\ employees:|salibandy\ voucher\ benefits\ for\ employees:|salibandy\ voucher\ benefit\ for\ team\?|salibandy\ voucher\ benefits\ for\ team\?|salibandy\ voucher\ benefit\ for\ teams\?|salibandy\ voucher\ benefits\ for\ teams\?|salibandy\ voucher\ benefits\ for\ directors|salibandy\ voucher\ benefits\ on\ joining|the\ salibandy\ voucher\ benefits\ for\ employees|salibandy\ voucher\ benefits\ package\ provided|salibandy\ voucher\ benefits\ for\ gig\ workers|salibandy\ voucher\ benefits\ worth\ \$200|salibandy\ voucher\ benefits\ program\ on\ site|salibandy\ voucher\ benefit\ \$250|salibandy\ voucher\ benefit\ for\ ferrets|salibandy\ voucher\ benefits\ for\ ferrets|salibandy\ voucher\ benefit\ administration|salibandy\ voucher\ benefits\ administration|salibandy\ voucher\ benefit\ provided\ monthly|salibandy\ voucher\ benefits\ provided\ monthly|salibandy\ voucher\ benefits\ for\ nurses|salibandy\ voucher\ benefits\ for\ drivers|salibandy\ voucher\ benefit\ for\ all\ nurses|salibandy\ voucher\ benefits\ for\ all\ nurses|salibandy\ voucher\ benefit\ of\ \$12345|salibandy\ voucher\ benefits\ of\ \$12345|salibandy\ voucher\ benefit\ worth\ \$12345|salibandy\ voucher\ benefits\ worth\ \$12345|salibandy\ voucher\ benefit\ up\ to\ \$12345|salibandy\ voucher\ benefits\ up\ to\ \$12345|salibandy\ voucher\ benefit\ \$12345|salibandy\ voucher\ benefits\ \$12345|\$12345\ salibandy\ voucher\ benefit|\$12345\ salibandy\ voucher\ benefits|up\ to\ \$12345\ salibandy\ voucher\ benefit|up\ to\ \$12345\ salibandy\ voucher\ benefits|a\ salibandy\-voucher\-benefits|a\ salibandy\-voucher\-benefit\ program|a\ salibandy\-voucher\-benefits\ program|a\ salibandy\-voucher\-benefit\ plan|a\ salibandy\-voucher\-benefits\ plan|a\ salibandy\-voucher\-benefit\ package|a\ salibandy\-voucher\-benefits\ package|the\ salibandy\-voucher\-benefit\ program|the\ salibandy\-voucher\-benefits\ program|the\ salibandy\-voucher\-benefit\ plan|the\ salibandy\-voucher\-benefits\ plan|the\ salibandy\-voucher\-benefit\ package|the\ salibandy\-voucher\-benefits\ package|complimentary\ salibandy\ voucher\ benefit\ for\ volunteers|complimentary\ salibandy\ voucher\ benefits\ for\ volunteers|complimentary\ salibandy\ voucher\ benefit\ for\ dependents|complimentary\ salibandy\ voucher\ benefits\ for\ dependents|complimentary\ salibandy\ voucher\ benefit\ for\ staff|complimentary\ salibandy\ voucher\ benefits\ for\ staff|complimentary\ salibandy\ voucher\ benefit\ for\ employees|complimentary\ salibandy\ voucher\ benefits\ for\ employees|complimentary\ salibandy\-voucher\-benefit|complimentary\ salibandy\-voucher\-benefits|yearly\ salibandy\ voucher\ benefit\ for\ volunteers|yearly\ salibandy\ voucher\ benefits\ for\ volunteers|yearly\ salibandy\ voucher\ benefit\ for\ dependents|yearly\ salibandy\ voucher\ benefits\ for\ dependents|yearly\ salibandy\ voucher\ benefit\ for\ staff|yearly\ salibandy\ voucher\ benefits\ for\ staff|yearly\ salibandy\ voucher\ benefit\ for\ employees|yearly\ salibandy\ voucher\ benefits\ for\ employees|yearly\ salibandy\-voucher\-benefit|yearly\ salibandy\-voucher\-benefits|salibandy\ voucher\ benefit\ for\ all\ volunteers|salibandy\ voucher\ benefits\ for\ all\ volunteers|salibandy\ voucher\ benefit\ for\ all\ dependents|salibandy\ voucher\ benefits\ for\ all\ dependents|salibandy\ voucher\ benefit\ program\ for\ volunteers|salibandy\ voucher\ benefits\ program\ for\ volunteers|salibandy\ voucher\ benefit\ program\ for\ dependents|salibandy\ voucher\ benefits\ program\ for\ dependents|salibandy\ voucher\ benefit\ plan\ for\ volunteers|salibandy\ voucher\ benefits\ plan\ for\ volunteers|salibandy\ voucher\ benefit\ plan\ for\ dependents|salibandy\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
