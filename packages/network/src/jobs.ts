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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ program|ballroom\ ticket\ provided\ benefit|ballroom\ ticket\ allowance\ benefit|ballroom\ ticket\ stipend\ benefit|ballroom\ ticket\ coverage\ benefit|ballroom\ ticket\ perk\ benefit\ program|ballroom\ ticket\ access\ benefit\ program|ballroom\ ticket\ benefit\ provided|employee\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ program\ provided|ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ included|ballroom\ ticket\ benefit\ package|includes\ ballroom\ ticket\ benefit|free\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\-program|ballroom\-ticket\ benefit\-program|ballroom\ ticket\ benefit\ plan|ballroom\ ticket\ benefit\ offered|ballroom\ ticket\ benefits\ program|ballroom\ ticket\-benefit|ballroom\-ticket\ benefit|ballroom\-ticket\-benefit|ballroom\ ticket\-benefit\ program|ballroom\ ticket\ benefits\ package|employee\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefits\ included|ballroom\-ticket\ benefits|ballroom\ ticket\ benefits\ plan|ballroom\ ticket\ benefits\ offered|includes\ ballroom\ ticket\ benefits|free\ ballroom\ ticket\ benefits|a\ ballroom\ ticket\ benefit|the\ ballroom\ ticket\ benefit|\(ballroom\ ticket\ benefit\)|ballroom\ ticket\ benefit\?|ballroom\ ticket\ benefit:|ballroom–ticket\ benefit|a\ ballroom\ ticket\ benefits|the\ ballroom\ ticket\ benefits|free\ ballroom\ ticket\ benefits\ program|includes\ ballroom\ ticket\ benefit\ program|free\ ballroom\ ticket\ benefit\ program|ballroom\ ticket\ benefit\ available|ballroom\ ticket\ benefits\ available|our\ ballroom\ ticket\ benefit|with\ ballroom\ ticket\ benefit|ballroom\ ticket–benefit|ballroom\ ticket\ benefit\ for\ employees|ballroom\ ticket\ benefits\ for\ employees|ballroom\ ticket\ benefit\ for\ staff|ballroom\ ticket\ benefits\ for\ staff|ballroom\ ticket\ benefit\ for\ all\ staff|ballroom\ ticket\ benefits\ for\ all\ staff|ballroom—ticket\ benefit|ballroom\ ticket—benefit|ballroom—ticket\ benefits|ballroom\ ticket—benefits|ballroom–ticket\ benefits|ballroom\ ticket–benefits|ballroom\ ticket\-benefits|ballroom\-ticket\-benefits|ballroom\ ticket\-benefits\ program|ballroom\-ticket\ benefits\ program|ballroom\ ticket\ benefit\ for\ all\ employees|ballroom\ ticket\ benefits\ for\ all\ employees|ballroom\-ticket\ benefit\ program|ballroom\-ticket\ benefit\ plan|ballroom\-ticket\ benefits\ plan|ballroom\ ticket\ benefit\ programs|ballroom\ ticket\ benefits\ programs|ballroom\ ticket\ benefits\-program|ballroom–ticket\ benefit\ program|ballroom—ticket\ benefit\ program|a\ ballroom\ ticket\ benefit\ program|the\ ballroom\ ticket\ benefit\ program|a\ ballroom\ ticket\ benefits\ program|ballroom–ticket–benefit|ballroom–ticket–benefits|ballroom—ticket—benefit|ballroom\ ticket\ benefit\ for\ team|ballroom\ ticket\ benefits\ for\ team|ballroom\ ticket\ benefit\ for\ the\ team|ballroom\ ticket\ benefits\ for\ the\ team|including\ ballroom\ ticket\ benefit|including\ ballroom\ ticket\ benefits|includes\ a\ ballroom\ ticket\ benefit|includes\ the\ ballroom\ ticket\ benefit|including\ a\ ballroom\ ticket\ benefit|including\ the\ ballroom\ ticket\ benefit|your\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ packages|ballroom\ ticket\ benefit\ plans|ballroom\ ticket\ benefits\ packages|ballroom\ ticket\ benefits\ plans|ballroom\ ticket\ benefit\ for\ everyone|ballroom\ ticket\ benefits\ for\ everyone|ballroom\ ticket\ benefit\ for\ members|ballroom\ ticket\ benefit\ for\ workers|ballroom—ticket—benefits|ballroom\ ticket\ benefit\ for\ team\ members|ballroom\ ticket\ benefit\ for\ colleagues|ballroom\ ticket\ benefits\ for\ colleagues|ballroom\ ticket\ benefit\ for\ teammates|ballroom\ ticket\ benefits\ for\ teammates|ballroom\ ticket\ benefits\ for\ workers|ballroom\ ticket\ benefit\ for\ all\ workers|ballroom\ ticket\ benefit\ for\ personnel|ballroom\ ticket\ benefits\ for\ personnel|ballroom\ ticket\ benefits\ for\ all\ workers|ballroom\ ticket\ benefits\ for\ all\ members|ballroom\ ticket\ benefit\ for\ all\ members|ballroom\ ticket\ benefit\ program\ for\ employees|ballroom\ ticket\ benefits\ program\ for\ employees|ballroom\ ticket\ benefit\ plan\ for\ staff|ballroom\ ticket\ benefits\ plan\ for\ staff|ballroom\ ticket\ benefit\ program\ for\ staff|ballroom\ ticket\ benefit\ plan\ for\ employees|ballroom\ ticket\ benefits\ program\ for\ staff|ballroom\ ticket\ benefits\ plan\ for\ employees|ballroom\ ticket\ benefit\ for\ our\ staff|ballroom\ ticket\ benefits\ for\ our\ staff|ballroom\ ticket\ benefit\ for\ our\ team|ballroom\ ticket\ benefits\ for\ our\ team|ballroom\ ticket\ benefit\ for\ our\ employees|employee\ ballroom\ ticket\ benefit\ program|employee\ ballroom\ ticket\ benefits\ program|employee\ ballroom\ ticket\ benefit\ plan|employees\ ballroom\ ticket\ benefit\ program|staff\ ballroom\ ticket\ benefit\ program|monthly\ ballroom\ ticket\ benefit|monthly\ ballroom\ ticket\ benefits|monthly\ ballroom\ ticket\ benefit\ program|monthly\ ballroom\ ticket\ benefits\ program|monthly\ ballroom\ ticket\ benefit\ plan|monthly\ ballroom\ ticket\ benefits\ plan|free\ ballroom\ ticket\ benefit\ plan|free\ ballroom\ ticket\ benefits\ plan|ballroom\ ticket\ benefit\ plan\ provided|ballroom\ ticket\ benefits\ plan\ provided|ballroom\ ticket\ benefit\ package\ provided|our\ ballroom\ ticket\ benefits|ballroom\-ticket\ benefit\ for\ staff|ballroom\-ticket\ benefits\ for\ staff|ballroom\-ticket\ benefit\ for\ employees|ballroom\-ticket\ benefit\ for\ team|ballroom\-ticket\ benefit\ for\ all\ employees|ballroom\-ticket\ benefit\ for\ all\ staff|ballroom\ ticket\ benefit\ for\ contractors|ballroom\ ticket\ benefits\ for\ contractors|ballroom\ ticket\ benefit\ scheme|ballroom\ ticket\ benefits\ scheme|a\ ballroom\-ticket\-benefit|a\ ballroom\-ticket\ benefit|a\ ballroom\ ticket\-benefit|the\ ballroom\-ticket\-benefit|the\ ballroom\-ticket\ benefits|the\ ballroom\ ticket\-benefits|the\ ballroom\-ticket\-benefits|ballroom\-ticket\ benefits\ programs|ballroom\-ticket\-benefits\ programs|ballroom\ ticket\-benefits\ programs|annual\ ballroom\ ticket\ benefit|annual\ ballroom\ ticket\ benefits|annual\ ballroom\ ticket\ benefit\ program|annual\ ballroom\ ticket\ benefit\ plan|ballroom\ ticket\ benefit\ for\ interns|ballroom\ ticket\ benefits\ for\ interns|ballroom\ ticket\ benefit\ program\ for\ interns|generous\ ballroom\ ticket\ benefit|generous\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ for\ you|ballroom\ ticket\ benefits\ for\ you|with\ a\ ballroom\ ticket\ benefit|with\ a\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ program\ for\ team|ballroom\ ticket\ benefits\ program\ for\ team|ballroom\ ticket\ benefit\ plan\ for\ team|ballroom\ ticket\ benefits\ plan\ for\ team|ballroom\ ticket\ benefit\ program\ for\ the\ team|ballroom\ ticket\ benefit\ plan\ for\ the\ team|ballroom\ ticket\ benefit\ program\ for\ our\ team|ballroom\ ticket\ benefit\ plan\ for\ our\ team|ballroom\ ticket\ benefit\ package\ for\ team|ballroom\ ticket\ benefits\ package\ for\ team|ballroom\ ticket\ benefit\ programs\ for\ team|ballroom\ ticket\ benefit\ plans\ for\ team|ballroom\ ticket\ benefit\ for\ new\ hires|ballroom\ ticket\ benefits\ for\ new\ hires|ballroom\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ ballroom\ ticket\ benefit|quarterly\ ballroom\ ticket\ benefits|quarterly\ ballroom\ ticket\ benefit\ program|quarterly\ ballroom\ ticket\ benefit\ plan|ballroom\ tickets\ benefit|ballroom\ tickets\ benefits|ballroom\ ticket\ benefit\ monthly|ballroom\ ticket\ benefits\ monthly|wellness\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\.\.\.|ballroom\ ticket\ benefit\ program\ for\ all\ employees|ballroom\ ticket\ benefit\ plan\ for\ all\ staff|ballroom\ ticket\ benefit\ package\ for\ employees|ballroom\ ticket\ benefit\ program\ for\ contractors|ballroom\ ticket\ benefit\ scheme\ for\ employees|ballroom\ ticket\ benefit\ for\ all\ team\ members|ballroom\ ticket\ benefit\ available\ for\ employees|ballroom\ ticket\ benefit\ included\ for\ staff|ballroom\ ticket\ benefit\ stipend|ballroom\ ticket\ benefit\ of\ \$100|ballroom\ ticket\ benefits\ program\ for\ all\ employees|ballroom\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ ballroom\ ticket\ benefit|free\ monthly\ ballroom\ ticket\ benefits|monthly\ free\ ballroom\ ticket\ benefit|free\ weekly\ ballroom\ ticket\ benefit|free\ annual\ ballroom\ ticket\ benefit|free\ quarterly\ ballroom\ ticket\ benefit|weekly\ ballroom\ ticket\ benefit|weekly\ ballroom\ ticket\ benefits|daily\ ballroom\ ticket\ benefit|daily\ ballroom\ ticket\ benefits|generous\ ballroom\ ticket\ benefit\ program|generous\ ballroom\ ticket\ benefits\ program|generous\ ballroom\ ticket\ benefit\ plan|generous\ ballroom\ ticket\ benefit\ package|monthly\ ballroom\ ticket\ benefit\ package|monthly\ ballroom\ ticket\ benefits\ package|annual\ ballroom\ ticket\ benefit\ package|quarterly\ ballroom\ ticket\ benefit\ package|weekly\ ballroom\ ticket\ benefit\ package|monthly\ ballroom\ ticket\ stipend\ benefit|ballroom\ ticket\ benefit\ entitlement|ballroom\ ticket\ benefits\ entitlement|ballroom\ ticket\ benefit\ offer|ballroom\ ticket\ benefits\ offer|ballroom\ ticket\ benefit\ perk|ballroom\ ticket\ benefits\ perk|ballroom\ ticket\ benefit\ available\ for\ staff|ballroom\ ticket\ benefit\ \(included\)|ballroom\ ticket\ benefits\ \(included\)|free\ ballroom\ ticket\ benefit\ for\ staff|free\ ballroom\ ticket\ benefits\ for\ staff|free\ ballroom\ ticket\ benefit\ for\ employees|free\ ballroom\ ticket\ benefits\ for\ employees|free\ ballroom\ ticket\ benefit\ for\ team|free\ ballroom\ ticket\ benefit\ for\ all\ staff|free\ ballroom\ ticket\ benefit\ for\ our\ staff|free\ ballroom\ ticket\ benefit\ for\ our\ team|our\ ballroom\ ticket\ benefit\ program|our\ ballroom\ ticket\ benefits\ program|our\ ballroom\ ticket\ benefit\ plan|our\ ballroom\ ticket\ benefits\ plan|our\ ballroom\ ticket\ benefit\ package|our\ ballroom\ ticket\ benefits\ package|your\ ballroom\ ticket\ benefit\ program|your\ ballroom\ ticket\ benefit\ plan|ballroom\ ticket\ benefit\ for\ remote\ staff|ballroom\ ticket\ benefits\ for\ remote\ staff|ballroom\ ticket\ benefit\ for\ remote\ employees|ballroom\ ticket\ benefits\ for\ remote\ employees|ballroom\ ticket\ benefit\ for\ remote\ team|ballroom\ ticket\ benefit\ for\ remote\ workers|ballroom\ ticket\ benefit\ for\ remote\ team\ members|remote\ ballroom\ ticket\ benefit|remote\ ballroom\ ticket\ benefits|remote\ ballroom\ ticket\ benefit\ program|ballroom\ ticket\ benefit\ for\ hybrid\ staff|ballroom\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ for\ on\-site\ staff|staff\ ballroom\ ticket\ benefit|staff\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ schemes|ballroom\ ticket\ benefits\ schemes|ballroom\ ticket\ benefit\ of\ \$50|ballroom\ ticket\ benefits\ of\ \$50|ballroom\ ticket\ benefit\ of\ \$25|ballroom\ ticket\ benefit\ of\ \$200|monthly\ free\ ballroom\ ticket\ benefits|free\ monthly\ ballroom\ ticket\ benefit\ program|with\ ballroom\ ticket\ benefits|with\ the\ ballroom\ ticket\ benefit|with\ the\ ballroom\ ticket\ benefits|our\ ballroom\ ticket\ benefit\ for\ staff|our\ ballroom\ ticket\ benefits\ for\ staff|our\ ballroom\ ticket\ benefit\ for\ employees|our\ ballroom\ ticket\ benefit\ for\ team|your\ ballroom\ ticket\ benefit\ for\ staff|ballroom\ ticket\ benefits\ provided|ballroom\ ticket\ benefit\ provided\ for\ staff|weekly\ ballroom\ ticket\ benefit\ program|weekly\ ballroom\ ticket\ benefits\ program|weekly\ ballroom\ ticket\ benefit\ plan|daily\ ballroom\ ticket\ benefit\ program|ballroom\ ticket\ benefit\ for\ part\-timers|ballroom\ ticket\ benefits\ for\ part\-timers|ballroom\ ticket\ benefit\ for\ part\-time\ staff|ballroom\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ ballroom\ ticket\ benefit|complimentary\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ for\ vendors|ballroom\ ticket\ benefits\ for\ vendors|ballroom\ ticket\ benefit\ onsite|ballroom\ ticket\ benefits\ onsite|ballroom\ ticket\ benefit\ on\-site|ballroom\ ticket\ benefit\ for\ seasonal\ staff|ballroom\ ticket\ benefits\ for\ seasonal\ staff|ballroom\ ticket\ benefit\ for\ temporary\ staff|ballroom\ ticket\ benefits\ for\ temporary\ staff|ballroom\ ticket\ benefit\ for\ contract\ staff|ballroom\ ticket\ benefits\ for\ contract\ staff|ballroom\ ticket\ benefits\ for\ on\-site\ staff|ballroom\ ticket\ benefits\ for\ on\-site\ employees|ballroom\ ticket\ benefits\ for\ hybrid\ staff|ballroom\ ticket\ benefits\ for\ hybrid\ employees|ballroom\ ticket\ benefit\ for\ hybrid\ team|ballroom\ ticket\ benefits\ for\ hybrid\ team|ballroom\ ticket\ benefits\ for\ remote\ workers|ballroom\ ticket\ benefit\ for\ on\-site\ team|ballroom\ ticket\ benefits\ for\ on\-site\ team|ballroom\ ticket\ benefit\ for\ on\-site\ workers|ballroom\ ticket\ benefits\ for\ on\-site\ workers|ballroom\ ticket\ benefit\ included\ for\ everyone|ballroom\ ticket\ benefits\ included\ for\ everyone|ballroom\ ticket\ benefit\ \(free\)|ballroom\ ticket\ benefits\ \(free\)|ballroom\ ticket\ benefit\ for\ seasonal\ employees|ballroom\ ticket\ benefit\ for\ temporary\ employees|seasonal\ ballroom\ ticket\ benefit|temporary\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ for\ seasonal\ workers|ballroom\ ticket\ benefits\ for\ seasonal\ workers|ballroom\ ticket\ benefit\ for\ contract\ workers|ballroom\ ticket\ benefits\ for\ contract\ workers|ballroom\ ticket\ benefit\ for\ hybrid\ workers|ballroom\ ticket\ benefits\ for\ hybrid\ workers|ballroom\ ticket\ benefit\ options|ballroom\ ticket\ benefits\ options|ballroom\ ticket\ benefit\ option|ballroom\ ticket\ benefit\ for\ volunteers|ballroom\ ticket\ benefits\ for\ volunteers|ballroom\ ticket\ benefits\?|ballroom\ ticket\ benefits:|ballroom\ ticket\ benefits\.|ballroom\ ticket\ benefits!|ballroom\ ticket\ benefits\)|ballroom\ ticket\ benefit\ included\ for\ all|employees\ ballroom\ ticket\ benefit|employees\ ballroom\ ticket\ benefits|a\ ballroom\ ticket\ benefit\ for\ employees|a\ ballroom\ ticket\ benefit\ for\ staff|the\ ballroom\ ticket\ benefit\ for\ employees|the\ ballroom\ ticket\ benefit\ for\ staff|ballroom\ ticket\ benefit\ for\ the\ whole\ team|ballroom\ ticket\ benefits\ for\ the\ whole\ team|ballroom\ ticket\ benefit\ for\ everybody|ballroom\ ticket\ benefits\ for\ everybody|paid\ ballroom\ ticket\ benefit|paid\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ reimbursement|ballroom\ ticket\ benefits\ reimbursement|ballroom\ ticket\ benefit\ for\ new\ staff|ballroom\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ ballroom\ ticket\ benefit|includes\ generous\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ for\ new\ employees|ballroom\ ticket\ benefits\ for\ new\ employees|ballroom\ ticket\ benefit\ for\ all|ballroom\ ticket\ benefits\ for\ all|ballroom\ ticket\ benefit\ for\ the\ staff|ballroom\ ticket\ benefits\ for\ the\ staff|ballroom\ ticket\ benefit\ for\ the\ employees|ballroom\ ticket\ benefits\ for\ the\ employees|ballroom\ ticket\ benefit\ for\ people|ballroom\ ticket\ benefits\ for\ people|ballroom\ ticket\ benefit\ for\ the\ office|ballroom\ ticket\ benefits\ for\ the\ office|offers\ ballroom\ ticket\ benefit|offers\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ at\ no\ cost|ballroom\ ticket\ benefits\ at\ no\ cost|ballroom\ ticket\ benefit\ annually|ballroom\ ticket\ benefits\ annually|ballroom\ ticket\ benefit\ yearly|ballroom\ ticket\ benefits\ yearly|ballroom\ ticket\ benefit\ for\ staff\ members|ballroom\ ticket\ benefits\ for\ staff\ members|ballroom\ ticket\ benefit\ of\ \$75|ballroom\ ticket\ benefit\ of\ \$150|ballroom\ ticket\ benefit\ of\ \$1000|yearly\ ballroom\ ticket\ benefit|yearly\ ballroom\ ticket\ benefits|we\ offer\ a\ ballroom\ ticket\ benefit|we\ offer\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ applies|ballroom\ ticket\ benefits\ apply|ballroom\ ticket\ benefit\ eligibility|ballroom\ ticket\ benefits\ eligibility|ballroom\ ticket\ benefit\ for\ freelancers|ballroom\ ticket\ benefits\ for\ freelancers|ballroom\ ticket\ benefit\ for\ gig\ workers|ballroom\ ticket\ benefit\ for\ shift\ workers|ballroom\ ticket\ benefit\ for\ night\ staff|ballroom\ ticket\ benefit\ for\ weekend\ staff|ballroom\ ticket\ benefit\ for\ hourly\ staff|ballroom\ ticket\ benefit\ for\ managers|ballroom\ ticket\ benefit\ for\ directors|ballroom\ ticket\ benefit\ for\ drivers|ballroom\ ticket\ benefit\ for\ nurses|ballroom\ ticket\ benefit\ for\ trainees|ballroom\ ticket\ benefit\ for\ part\-time\ workers|ballroom\ ticket\ benefits\ for\ part\-time\ workers|ballroom\ ticket\ benefit\ for\ full\-time\ workers|ballroom\ ticket\ benefits\ for\ full\-time\ workers|ballroom\ ticket\ benefit\ for\ our\ contractors|ballroom\ ticket\ benefits\ for\ our\ contractors|ballroom\ ticket\ benefit\ of\ \$250|ballroom\ ticket\ benefit\ of\ \$300|ballroom\ ticket\ benefit\ worth\ \$100|ballroom\ ticket\ benefit\ worth\ \$500|ballroom\ ticket\ benefit\ up\ to\ \$100|ballroom\ ticket\ benefits\ up\ to\ \$100|ballroom\ ticket\ benefit\ \(monthly\)|ballroom\ ticket\ benefits\ \(monthly\)|ballroom\ ticket\ benefit\ \(remote\)|ballroom\ ticket\ benefit\ \(for\ employees\)|ballroom\ ticket\ benefit\ subsidy|ballroom\ ticket\ benefit\ discount|ballroom\ ticket\ benefit\ voucher|subsidized\ ballroom\ ticket\ benefit|subsidized\ ballroom\ ticket\ benefits|company\ ballroom\ ticket\ benefit|company\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ –\ program|ballroom\ ticket\ benefit\ –\ included|ballroom\ ticket\ benefit!!|ballroom\ ticket\ benefits!!|ballroom\ ticket\ benefit!\?|ballroom\ ticket\ benefit\ for\ students|ballroom\ ticket\ benefits\ for\ students|ballroom\ ticket\ benefit\ for\ learners|ballroom\ ticket\ benefits\ for\ learners|ballroom\ ticket\ benefit\ for\ pupils|ballroom\ ticket\ benefit\ for\ teachers|ballroom\ ticket\ benefit\ for\ parents|ballroom\ ticket\ benefit\ for\ graduates|ballroom\ ticket\ benefit\ for\ alumni|ballroom\ ticket\ benefit\ for\ a\ student|student\ ballroom\ ticket\ benefit|student\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ credit|ballroom\ ticket\ benefits\ credit|ballroom\ ticket\ benefit\ credits|ballroom\ ticket\ benefit\ worth\ \$250|ballroom\ ticket\ benefits\ worth\ \$250|ballroom\ ticket\ benefit\ worth\ \$50|ballroom\ ticket\ benefit\ worth\ \$200|ballroom\ ticket\ benefit\ worth\ \$75|ballroom\ ticket\ benefit\ worth\ \$150|ballroom\ ticket\ benefit\ of\ \$500|ballroom\ ticket\ benefits\ of\ \$500|ballroom\ ticket\ benefit\ up\ to\ \$250|ballroom\ ticket\ benefits\ up\ to\ \$250|ballroom\ ticket\ benefit\ allowance|ballroom\ ticket\ benefits\ allowance|ballroom\ ticket\ benefit\ cashback|ballroom\ ticket\ benefit\ rebate|ballroom\ ticket\ benefit\ refund|ballroom\ ticket\ benefit\-programs|ballroom\ ticket\ benefits\-programs|ballroom\ ticket\ benefit\-plans|ballroom\ ticket\ benefit\-packages|ballroom\ ticket\ benefit–program|ballroom\ ticket\ benefit–programs|ballroom\ ticket\ benefit–plan|ballroom\ ticket\ benefit–plans|ballroom\ ticket\ benefit–package|ballroom\ ticket\ benefit–packages|ballroom\ ticket\ benefits–program|ballroom\ ticket\ benefits–programs|ballroom\ ticket\ benefit—program|ballroom\ ticket\ benefit—programs|ballroom\ ticket\ benefit—plan|ballroom\ ticket\ benefit—package|ballroom\ ticket\ benefit\ \(staff\)|ballroom\ ticket\ benefits\ \(staff\)|ballroom\ ticket\ benefit\ \(employees\)|ballroom\ ticket\ benefit\ \(team\)|ballroom\ ticket\ benefit\ \(all\ staff\)|ballroom\ ticket\ benefit\ \(everyone\)|ballroom\ ticket\ benefit\ \(for\ staff\)|no\ ballroom\ ticket\ benefit|no\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ policy|ballroom\ ticket\ benefits\ policy|ballroom\ ticket\ benefit\ policies|ballroom\ ticket\ benefits–plan|ballroom\ ticket\ benefits–plans|ballroom\ ticket\ benefits–package|ballroom\ ticket\ benefits–packages|ballroom\ ticket\ benefits—program|ballroom\ ticket\ benefits—programs|ballroom\ ticket\ benefits—plan|ballroom\ ticket\ benefits—plans|ballroom\ ticket\ benefits—package|ballroom\ ticket\ benefits—packages|ballroom\ ticket\ benefit—plans|ballroom\ ticket\ benefit—packages|ballroom\ ticket\ benefit\-perk|ballroom\ ticket\ benefit\-perks|ballroom\ ticket\ benefits\-perk|ballroom\ ticket\ benefit\-scheme|ballroom\ ticket\ benefit\-schemes|ballroom\ ticket\ benefit\-option|ballroom\ ticket\ benefit\-options|ballroom\ ticket\ benefit\-policy|ballroom\ ticket\ benefit\-policies|ballroom\ ticket\ benefit\-entitlement|ballroom\ ticket\ benefit\-reimbursement|ballroom\ ticket\ benefit\-stipend|ballroom\ ticket\ benefit\-allowance|a\ ballroom\ ticket\ benefit\ plan|a\ ballroom\ ticket\ benefit\ plans|a\ ballroom\ ticket\ benefit\ package|a\ ballroom\ ticket\ benefit\ packages|a\ ballroom\ ticket\ benefits\ plan|a\ ballroom\ ticket\ benefits\ package|a\ ballroom\ ticket\ benefit\ perk|a\ ballroom\ ticket\ benefit\ scheme|a\ ballroom\ ticket\ benefit\ policy|the\ ballroom\ ticket\ benefit\ plan|the\ ballroom\ ticket\ benefit\ package|the\ ballroom\ ticket\ benefits\ plan|the\ ballroom\ ticket\ benefits\ package|the\ ballroom\ ticket\ benefit\ perk|the\ ballroom\ ticket\ benefit\ scheme|ballroom\ ticket\ benefit\ today|ballroom\ ticket\ benefits\ today|ballroom\ ticket\ benefit\ now|ballroom\ ticket\ benefits\ now|ballroom\ ticket\ benefit\ plan\ today|ballroom\ ticket\ benefit\ program\ today|ballroom\ ticket\ benefit\ of\ \$400|ballroom\ ticket\ benefits\ of\ \$400|ballroom\ ticket\ benefit\ worth\ \$400|ballroom\ ticket\ benefits\ worth\ \$400|ballroom\ ticket\ benefit\ up\ to\ \$400|ballroom\ ticket\ benefits\ up\ to\ \$400|ballroom\ ticket\ benefit\ of\ \$600|ballroom\ ticket\ benefits\ of\ \$600|ballroom\ ticket\ benefit\ worth\ \$600|ballroom\ ticket\ benefits\ worth\ \$600|ballroom\ ticket\ benefit\ up\ to\ \$600|ballroom\ ticket\ benefits\ up\ to\ \$600|ballroom\ ticket\ benefit\ of\ \$800|ballroom\ ticket\ benefits\ of\ \$800|ballroom\ ticket\ benefit\ worth\ \$800|ballroom\ ticket\ benefits\ worth\ \$800|ballroom\ ticket\ benefit\ up\ to\ \$800|ballroom\ ticket\ benefits\ up\ to\ \$800|ballroom\ ticket\ benefit\ for\ dads|ballroom\ ticket\ benefits\ for\ dads|ballroom\ ticket\ benefit\ for\ fathers|ballroom\ ticket\ benefits\ for\ fathers|ballroom\ ticket\ benefits\ for\ parents|ballroom\ ticket\ benefit\ for\ crew|ballroom\ ticket\ benefits\ for\ crew|ballroom\ ticket\ benefit\ for\ aides|ballroom\ ticket\ benefits\ for\ aides|ballroom\ ticket\ benefit\ for\ temps|ballroom\ ticket\ benefits\ for\ temps|ballroom\ ticket\ benefit\ for\ helpers|ballroom\ ticket\ benefits\ for\ helpers|ballroom\ ticket\ benefit\ for\ apprentices|ballroom\ ticket\ benefits\ for\ apprentices|ballroom\ ticket\ benefit\ for\ applicants|ballroom\ ticket\ benefits\ for\ applicants|ballroom\ ticket\ benefit\ for\ candidates|ballroom\ ticket\ benefits\ for\ candidates|ballroom\ ticket\ benefit\ for\ executives|ballroom\ ticket\ benefits\ for\ executives|ballroom\ ticket\ benefit\ bonus|ballroom\ ticket\ benefits\ bonus|ballroom\ ticket\ benefit\ grant|ballroom\ ticket\ benefits\ grant|ballroom\ ticket\ benefit\ points|ballroom\ ticket\ benefits\ points|ballroom\ ticket\ benefit\ reward|ballroom\ ticket\ benefits\ reward|ballroom\ ticket\ benefit\ coverage|ballroom\ ticket\ benefits\ coverage|ballroom\ ticket\ benefit\ fund|ballroom\ ticket\ benefits\ fund|ballroom\ ticket\ benefit\ support|ballroom\ ticket\ benefits\ support|additional\ ballroom\ ticket\ benefit|additional\ ballroom\ ticket\ benefits|extra\ ballroom\ ticket\ benefit|extra\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ \$400|ballroom\ ticket\ benefits\ \$400|ballroom\ ticket\ benefit\ \$600|ballroom\ ticket\ benefits\ \$600|ballroom\ ticket\ benefit\ \$800|ballroom\ ticket\ benefits\ \$800|ballroom\ ticket\ benefit\ \$900|ballroom\ ticket\ benefits\ \$900|ballroom\ ticket\ benefit\ of\ \$900|ballroom\ ticket\ benefits\ of\ \$900|ballroom\ ticket\ benefit\ worth\ \$900|ballroom\ ticket\ benefits\ worth\ \$900|ballroom\ ticket\ benefit\ up\ to\ \$900|ballroom\ ticket\ benefits\ up\ to\ \$900|ballroom\ ticket\ benefit\ for\ moms|ballroom\ ticket\ benefits\ for\ moms|ballroom\ ticket\ benefit\ for\ mothers|ballroom\ ticket\ benefits\ for\ mothers|ballroom\ ticket\ benefit\ for\ kids|ballroom\ ticket\ benefits\ for\ kids|ballroom\ ticket\ benefit\ for\ children|ballroom\ ticket\ benefits\ for\ children|ballroom\ ticket\ benefit\ for\ seniors|ballroom\ ticket\ benefits\ for\ seniors|ballroom\ ticket\ benefit\ for\ retirees|ballroom\ ticket\ benefits\ for\ retirees|ballroom\ ticket\ benefit\ for\ veterans|ballroom\ ticket\ benefits\ for\ veterans|ballroom\ ticket\ benefit\ for\ spouses|ballroom\ ticket\ benefits\ for\ spouses|ballroom\ ticket\ benefit\ for\ partners|ballroom\ ticket\ benefits\ for\ partners|ballroom\ ticket\ benefit\ for\ families|ballroom\ ticket\ benefits\ for\ families|ballroom\ ticket\ benefit\ for\ dependents|ballroom\ ticket\ benefits\ for\ dependents|ballroom\ ticket\ benefit\ card|ballroom\ ticket\ benefits\ card|ballroom\ ticket\ benefit\ pass|ballroom\ ticket\ benefits\ pass|ballroom\ ticket\ benefit\ access|ballroom\ ticket\ benefits\ access|ballroom\ ticket\ benefit\ entry|ballroom\ ticket\ benefits\ entry|ballroom\ ticket\ benefit\ \$1000|ballroom\ ticket\ benefits\ \$1000|ballroom\ ticket\ benefit\ worth\ \$1000|ballroom\ ticket\ benefits\ worth\ \$1000|ballroom\ ticket\ benefit\ up\ to\ \$1000|ballroom\ ticket\ benefits\ up\ to\ \$1000|ballroom\ ticket\ benefit\ \$125|ballroom\ ticket\ benefits\ \$125|ballroom\ ticket\ benefit\ \$175|ballroom\ ticket\ benefits\ \$175|ballroom\ ticket\ benefit\ for\ grandparents|ballroom\ ticket\ benefits\ for\ grandparents|ballroom\ ticket\ benefit\ for\ toddlers|ballroom\ ticket\ benefits\ for\ toddlers|ballroom\ ticket\ benefit\ for\ infants|ballroom\ ticket\ benefits\ for\ infants|ballroom\ ticket\ benefit\ for\ babies|ballroom\ ticket\ benefits\ for\ babies|ballroom\ ticket\ benefit\ for\ teens|ballroom\ ticket\ benefits\ for\ teens|ballroom\ ticket\ benefit\ for\ teenagers|ballroom\ ticket\ benefits\ for\ teenagers|ballroom\ ticket\ benefit\ for\ adults|ballroom\ ticket\ benefits\ for\ adults|ballroom\ ticket\ benefit\ for\ women|ballroom\ ticket\ benefits\ for\ women|ballroom\ ticket\ benefit\ for\ men|ballroom\ ticket\ benefits\ for\ men|ballroom\ ticket\ benefit\ for\ girls|ballroom\ ticket\ benefits\ for\ girls|ballroom\ ticket\ benefit\ for\ boys|ballroom\ ticket\ benefits\ for\ boys|ballroom\ ticket\ benefit\ ticket|ballroom\ ticket\ benefits\ ticket|ballroom\ ticket\ benefits\ voucher|ballroom\ ticket\ benefit\ membership|ballroom\ ticket\ benefits\ membership|ballroom\ ticket\ benefit\ subscription|ballroom\ ticket\ benefits\ subscription|ballroom\ ticket\ benefit\ \$1500|ballroom\ ticket\ benefits\ \$1500|ballroom\ ticket\ benefit\ worth\ \$1500|ballroom\ ticket\ benefits\ worth\ \$1500|ballroom\ ticket\ benefit\ up\ to\ \$1500|ballroom\ ticket\ benefits\ up\ to\ \$1500|ballroom\ ticket\ benefit\ \$225|ballroom\ ticket\ benefits\ \$225|ballroom\ ticket\ benefit\ \$275|ballroom\ ticket\ benefits\ \$275|ballroom\ ticket\ benefit\ is\ included|ballroom\ ticket\ benefits\ are\ included|ballroom\ ticket\ benefit\ is\ provided|ballroom\ ticket\ benefits\ are\ provided|ballroom\ ticket\ benefit\ \-\ included|ballroom\ ticket\ benefits\ \-\ included|ballroom\ ticket\ benefit\ \-\ provided|ballroom\ ticket\ benefits\ \-\ provided|a\ monthly\ ballroom\ ticket\ benefit|a\ monthly\ ballroom\ ticket\ benefits|the\ monthly\ ballroom\ ticket\ benefit|ballroom\ ticket\ benefit\ per\ month|ballroom\ ticket\ benefits\ per\ month|ballroom\ ticket\ benefit\ per\ year|ballroom\ ticket\ benefits\ per\ year|ballroom\ ticket\ benefit\ \(worth\ \$100\)|ballroom\ ticket\ benefits\ \(worth\ \$100\)|ballroom\ ticket\ benefit\ \&\ more|ballroom\ ticket\ benefits\ \&\ more|ballroom\ ticket\ benefit\ from\ day\ one|ballroom\ ticket\ benefits\ from\ day\ one|ballroom\ ticket\ benefit\ for\ every\ employee|ballroom\ ticket\ benefits\ for\ every\ employee|ballroom\ ticket\ benefit\ for\ each\ employee|ballroom\ ticket\ benefits\ for\ each\ employee|ballroom\ ticket\ benefit\ for\ every\ worker|ballroom\ ticket\ benefits\ for\ every\ worker|ballroom\ ticket\ benefit\ for\ each\ worker|ballroom\ ticket\ benefits\ for\ each\ worker|ballroom\ ticket\ benefit\ for\ employee|ballroom\ ticket\ benefits\ for\ employee|ballroom\ ticket\ benefit\ for\ worker|ballroom\ ticket\ benefits\ for\ worker|ballroom\ ticket\ benefit\ for\ all\ the\ staff|ballroom\ ticket\ benefits\ for\ all\ the\ staff|ballroom\ ticket\ benefit\ for\ all\ the\ employees|ballroom\ ticket\ benefits\ for\ all\ the\ employees|ballroom\ ticket\ benefit\ perks|ballroom\ ticket\ benefits\ perks|ballroom\ ticket\ benefit\ weekly|ballroom\ ticket\ benefits\ weekly|ballroom\ ticket\ benefit\ \$700|ballroom\ ticket\ benefits\ \$700|ballroom\ ticket\ benefit\ \$500|ballroom\ ticket\ benefits\ \$500|ballroom\ ticket\ benefit\ worth\ \$950|ballroom\ ticket\ benefits\ worth\ \$950|ballroom\ ticket\ benefit\ worth\ \$700|ballroom\ ticket\ benefits\ worth\ \$700|ballroom\ ticket\ benefit\ up\ to\ \$700|ballroom\ ticket\ benefits\ up\ to\ \$700|ballroom\ ticket\ benefit\ for\ sons|ballroom\ ticket\ benefits\ for\ sons|ballroom\ ticket\ benefit\ for\ daughters|ballroom\ ticket\ benefits\ for\ daughters|ballroom\ ticket\ benefit\ for\ siblings|ballroom\ ticket\ benefits\ for\ siblings|ballroom\ ticket\ benefit\ for\ brothers|ballroom\ ticket\ benefits\ for\ brothers|ballroom\ ticket\ benefit\ for\ sisters|ballroom\ ticket\ benefits\ for\ sisters|ballroom\ ticket\ benefit\ for\ husbands|ballroom\ ticket\ benefits\ for\ husbands|ballroom\ ticket\ benefit\ for\ wives|ballroom\ ticket\ benefits\ for\ wives|ballroom\ ticket\ benefit\ for\ grandchildren|ballroom\ ticket\ benefits\ for\ grandchildren|ballroom\ ticket\ benefit\ for\ nieces|ballroom\ ticket\ benefits\ for\ nieces|ballroom\ ticket\ benefit\ for\ nephews|ballroom\ ticket\ benefits\ for\ nephews|ballroom\ ticket\ benefit\ for\ uncles|ballroom\ ticket\ benefits\ for\ uncles|ballroom\ ticket\ benefit\ for\ aunts|ballroom\ ticket\ benefits\ for\ aunts|ballroom\ ticket\ benefit\ for\ cousins|ballroom\ ticket\ benefits\ for\ cousins|ballroom\ ticket\ benefit\ wallet|ballroom\ ticket\ benefits\ wallet|ballroom\ ticket\ benefit\ gift|ballroom\ ticket\ benefits\ gift|ballroom\ ticket\ benefit\ coupon|ballroom\ ticket\ benefits\ coupon|ballroom\ ticket\ benefit\ deal|ballroom\ ticket\ benefits\ deal|ballroom\ ticket\ benefit\ credit\ card|ballroom\ ticket\ benefits\ credit\ card|ballroom\ ticket\ benefit\ gift\ card|ballroom\ ticket\ benefits\ gift\ card|ballroom\ ticket\ benefit\ \$2000|ballroom\ ticket\ benefits\ \$2000|ballroom\ ticket\ benefit\ worth\ \$2000|ballroom\ ticket\ benefits\ worth\ \$2000|ballroom\ ticket\ benefit\ up\ to\ \$2000|ballroom\ ticket\ benefits\ up\ to\ \$2000|ballroom\ ticket\ benefit\ \$325|ballroom\ ticket\ benefits\ \$325|ballroom\ ticket\ benefit\ \$375|ballroom\ ticket\ benefits\ \$375|ballroom\ ticket\ benefit…|ballroom\ ticket\ benefits…|ballroom\ ticket\ benefit\ …|ballroom\ ticket\ benefits\ …|ballroom\ ticket\ benefit\-|ballroom\ ticket\ benefits\-|ballroom\ ticket\ benefit\ \-|ballroom\ ticket\ benefits\ \-|ballroom\ ticket\ benefit–|ballroom\ ticket\ benefits–|ballroom\ ticket\ benefit—|ballroom\ ticket\ benefits—|ballroom\ ticket\ benefit\ wallet\ for\ employees|ballroom\ ticket\ benefits\ wallet\ for\ employees|ballroom\ ticket\ benefit\ wallet\ for\ staff|ballroom\ ticket\ benefits\ wallet\ for\ staff|ballroom\ ticket\ benefit\ for\ in\-laws|ballroom\ ticket\ benefits\ for\ in\-laws|ballroom\ ticket\ benefit\ for\ stepchildren|ballroom\ ticket\ benefits\ for\ stepchildren|ballroom\ ticket\ benefit\ for\ stepkids|ballroom\ ticket\ benefits\ for\ stepkids|ballroom\ ticket\ benefit\ for\ foster\ children|ballroom\ ticket\ benefits\ for\ foster\ children|ballroom\ ticket\ benefit\ for\ adopted\ children|ballroom\ ticket\ benefits\ for\ adopted\ children|ballroom\ ticket\ benefit\ for\ godchildren|ballroom\ ticket\ benefits\ for\ godchildren|ballroom\ ticket\ benefit\ for\ grandsons|ballroom\ ticket\ benefits\ for\ grandsons|ballroom\ ticket\ benefit\ for\ granddaughters|ballroom\ ticket\ benefits\ for\ granddaughters|ballroom\ ticket\ benefit\ for\ great\-grandchildren|ballroom\ ticket\ benefits\ for\ great\-grandchildren|ballroom\ ticket\ benefit\ for\ parents\-in\-law|ballroom\ ticket\ benefits\ for\ parents\-in\-law|ballroom\ ticket\ benefit\ for\ mothers\-in\-law|ballroom\ ticket\ benefits\ for\ mothers\-in\-law|ballroom\ ticket\ benefit\ for\ fathers\-in\-law|ballroom\ ticket\ benefits\ for\ fathers\-in\-law|ballroom\ ticket\ benefit\ for\ sisters\-in\-law|ballroom\ ticket\ benefits\ for\ sisters\-in\-law|ballroom\ ticket\ benefit\ for\ brothers\-in\-law|ballroom\ ticket\ benefits\ for\ brothers\-in\-law|ballroom\ ticket\ benefit\ check|ballroom\ ticket\ benefits\ check|ballroom\ ticket\ benefit\ payout|ballroom\ ticket\ benefits\ payout|ballroom\ ticket\ benefit\ app|ballroom\ ticket\ benefits\ app|ballroom\ ticket\ benefit\ portal|ballroom\ ticket\ benefits\ portal|ballroom\ ticket\ benefit\ account|ballroom\ ticket\ benefits\ account|ballroom\ ticket\ benefit\ balance|ballroom\ ticket\ benefits\ balance|ballroom\ ticket\ benefit\ \$2500|ballroom\ ticket\ benefits\ \$2500|ballroom\ ticket\ benefit\ worth\ \$2500|ballroom\ ticket\ benefits\ worth\ \$2500|ballroom\ ticket\ benefit\ up\ to\ \$2500|ballroom\ ticket\ benefits\ up\ to\ \$2500|ballroom\ ticket\ benefit\ \$100|ballroom\ ticket\ benefits\ \$100|ballroom\ ticket\ benefit\ \$425|ballroom\ ticket\ benefits\ \$425|ballroom\ ticket\ benefit\ \$475|ballroom\ ticket\ benefits\ \$475|ballroom\ ticket\ benefit\ each\ month|ballroom\ ticket\ benefits\ each\ month|ballroom\ ticket\ benefit\ every\ month|ballroom\ ticket\ benefits\ every\ month|ballroom\ ticket\ benefit\ each\ year|ballroom\ ticket\ benefits\ each\ year|ballroom\ ticket\ benefit\ every\ year|ballroom\ ticket\ benefits\ every\ year|ballroom\ ticket\ benefit\ each\ week|ballroom\ ticket\ benefits\ each\ week|ballroom\ ticket\ benefit\ every\ week|ballroom\ ticket\ benefits\ every\ week|ballroom\ ticket\ benefit\ each\ day|ballroom\ ticket\ benefits\ each\ day|ballroom\ ticket\ benefit\ every\ day|ballroom\ ticket\ benefits\ every\ day|ballroom\ ticket\ benefit\ per\ week|ballroom\ ticket\ benefits\ per\ week|ballroom\ ticket\ benefit\ per\ day|ballroom\ ticket\ benefits\ per\ day|ballroom\ ticket\ benefit;|ballroom\ ticket\ benefits;|ballroom\ ticket\ benefit,|ballroom\ ticket\ benefits,|ballroom\ ticket\ benefit\ check\ for\ employees|ballroom\ ticket\ benefits\ check\ for\ employees|ballroom\ ticket\ benefit\ account\ for\ staff|ballroom\ ticket\ benefits\ account\ for\ staff|free\ ballroom\ ticket\ benefits\ for\ all\ staff|free\ ballroom\ ticket\ benefit\ for\ all\ employees|free\ ballroom\ ticket\ benefits\ for\ all\ employees|free\ ballroom\ ticket\ benefits\ for\ team|free\ ballroom\ ticket\ benefit\ for\ volunteers|free\ ballroom\ ticket\ benefits\ for\ volunteers|free\ ballroom\ ticket\ benefit\ for\ workers|free\ ballroom\ ticket\ benefits\ for\ workers|free\ ballroom\ ticket\ benefit\ for\ everyone|free\ ballroom\ ticket\ benefits\ for\ everyone|free\ ballroom\ ticket\ benefit\ for\ team\ members|free\ ballroom\ ticket\ benefits\ for\ team\ members|free\ ballroom\ ticket\ benefit\ for\ colleagues|free\ ballroom\ ticket\ benefits\ for\ colleagues|includes\ ballroom\ ticket\ benefit\ for\ staff|includes\ ballroom\ ticket\ benefits\ for\ staff|includes\ ballroom\ ticket\ benefit\ for\ employees|includes\ ballroom\ ticket\ benefits\ for\ employees|includes\ ballroom\ ticket\ benefit\ for\ all\ staff|includes\ ballroom\ ticket\ benefits\ for\ all\ staff|includes\ ballroom\ ticket\ benefit\ for\ all\ employees|includes\ ballroom\ ticket\ benefits\ for\ all\ employees|includes\ ballroom\ ticket\ benefit\ for\ team|includes\ ballroom\ ticket\ benefits\ for\ team|includes\ ballroom\ ticket\ benefit\ for\ volunteers|includes\ ballroom\ ticket\ benefits\ for\ volunteers|includes\ ballroom\ ticket\ benefit\ for\ workers|includes\ ballroom\ ticket\ benefits\ for\ workers|includes\ ballroom\ ticket\ benefit\ for\ everyone|includes\ ballroom\ ticket\ benefits\ for\ everyone|includes\ ballroom\ ticket\ benefit\ for\ team\ members|includes\ ballroom\ ticket\ benefits\ for\ team\ members|includes\ ballroom\ ticket\ benefit\ for\ colleagues|includes\ ballroom\ ticket\ benefits\ for\ colleagues|with\ ballroom\ ticket\ benefit\ for\ staff|with\ ballroom\ ticket\ benefits\ for\ staff|with\ ballroom\ ticket\ benefit\ for\ employees|with\ ballroom\ ticket\ benefits\ for\ employees|with\ ballroom\ ticket\ benefit\ for\ all\ staff|with\ ballroom\ ticket\ benefits\ for\ all\ staff|with\ ballroom\ ticket\ benefit\ for\ all\ employees|with\ ballroom\ ticket\ benefits\ for\ all\ employees|with\ ballroom\ ticket\ benefit\ for\ team|with\ ballroom\ ticket\ benefits\ for\ team|with\ ballroom\ ticket\ benefit\ for\ volunteers|with\ ballroom\ ticket\ benefits\ for\ volunteers|with\ ballroom\ ticket\ benefit\ for\ workers|with\ ballroom\ ticket\ benefits\ for\ workers|with\ ballroom\ ticket\ benefit\ for\ everyone|with\ ballroom\ ticket\ benefits\ for\ everyone|with\ ballroom\ ticket\ benefit\ for\ team\ members|with\ ballroom\ ticket\ benefits\ for\ team\ members|with\ ballroom\ ticket\ benefit\ for\ colleagues|with\ ballroom\ ticket\ benefits\ for\ colleagues|our\ ballroom\ ticket\ benefits\ for\ employees|our\ ballroom\ ticket\ benefit\ for\ all\ staff|our\ ballroom\ ticket\ benefits\ for\ all\ staff|our\ ballroom\ ticket\ benefit\ for\ all\ employees|our\ ballroom\ ticket\ benefits\ for\ all\ employees|our\ ballroom\ ticket\ benefits\ for\ team|our\ ballroom\ ticket\ benefit\ for\ volunteers|our\ ballroom\ ticket\ benefits\ for\ volunteers|our\ ballroom\ ticket\ benefit\ for\ workers|our\ ballroom\ ticket\ benefits\ for\ workers|our\ ballroom\ ticket\ benefit\ for\ everyone|our\ ballroom\ ticket\ benefits\ for\ everyone|our\ ballroom\ ticket\ benefit\ for\ team\ members|our\ ballroom\ ticket\ benefits\ for\ team\ members|our\ ballroom\ ticket\ benefit\ for\ colleagues|our\ ballroom\ ticket\ benefits\ for\ colleagues|your\ ballroom\ ticket\ benefits\ for\ staff|your\ ballroom\ ticket\ benefit\ for\ employees|your\ ballroom\ ticket\ benefits\ for\ employees|your\ ballroom\ ticket\ benefit\ for\ all\ staff|your\ ballroom\ ticket\ benefits\ for\ all\ staff|your\ ballroom\ ticket\ benefit\ for\ all\ employees|your\ ballroom\ ticket\ benefits\ for\ all\ employees|your\ ballroom\ ticket\ benefit\ for\ team|your\ ballroom\ ticket\ benefits\ for\ team|your\ ballroom\ ticket\ benefit\ for\ volunteers|your\ ballroom\ ticket\ benefits\ for\ volunteers|your\ ballroom\ ticket\ benefit\ for\ workers|your\ ballroom\ ticket\ benefits\ for\ workers|your\ ballroom\ ticket\ benefit\ for\ everyone|your\ ballroom\ ticket\ benefits\ for\ everyone|your\ ballroom\ ticket\ benefit\ for\ team\ members|your\ ballroom\ ticket\ benefits\ for\ team\ members|your\ ballroom\ ticket\ benefit\ for\ colleagues|your\ ballroom\ ticket\ benefits\ for\ colleagues|ballroom\ ticket\ benefit\ for\ widows|ballroom\ ticket\ benefits\ for\ widows|ballroom\ ticket\ benefit\ for\ widowers|ballroom\ ticket\ benefits\ for\ widowers|ballroom\ ticket\ benefit\ for\ orphans|ballroom\ ticket\ benefits\ for\ orphans|ballroom\ ticket\ benefit\ for\ foster\ parents|ballroom\ ticket\ benefits\ for\ foster\ parents|ballroom\ ticket\ benefit\ for\ single\ parents|ballroom\ ticket\ benefits\ for\ single\ parents|ballroom\ ticket\ benefit\ for\ new\ parents|ballroom\ ticket\ benefits\ for\ new\ parents|ballroom\ ticket\ benefit\ for\ expecting\ mothers|ballroom\ ticket\ benefits\ for\ expecting\ mothers|ballroom\ ticket\ benefit\ for\ pregnant\ women|ballroom\ ticket\ benefits\ for\ pregnant\ women|ballroom\ ticket\ benefit\ helpline|ballroom\ ticket\ benefits\ helpline|ballroom\ ticket\ benefit\ hotline|ballroom\ ticket\ benefits\ hotline|ballroom\ ticket\ benefit\ center|ballroom\ ticket\ benefits\ center|ballroom\ ticket\ benefit\ centre|ballroom\ ticket\ benefits\ centre|ballroom\ ticket\ benefit\ office|ballroom\ ticket\ benefits\ office|ballroom\ ticket\ benefit\ desk|ballroom\ ticket\ benefits\ desk|ballroom\ ticket\ benefit\ line|ballroom\ ticket\ benefits\ line|ballroom\ ticket\ benefit\ \$3000|ballroom\ ticket\ benefits\ \$3000|ballroom\ ticket\ benefit\ worth\ \$3000|ballroom\ ticket\ benefits\ worth\ \$3000|ballroom\ ticket\ benefit\ up\ to\ \$3000|ballroom\ ticket\ benefits\ up\ to\ \$3000|ballroom\ ticket\ benefit\ \$525|ballroom\ ticket\ benefits\ \$525|ballroom\ ticket\ benefit\ \$575|ballroom\ ticket\ benefits\ \$575|ballroom\ ticket\ benefit\ twice\ a\ month|ballroom\ ticket\ benefits\ twice\ a\ month|ballroom\ ticket\ benefit\ twice\ a\ year|ballroom\ ticket\ benefits\ twice\ a\ year|ballroom\ ticket\ benefit\ once\ a\ month|ballroom\ ticket\ benefits\ once\ a\ month|ballroom\ ticket\ benefit\ once\ a\ year|ballroom\ ticket\ benefits\ once\ a\ year|ballroom\ ticket\ benefit\.\.|ballroom\ ticket\ benefits\.\.|free\ ballroom\-ticket\ benefit|free\ ballroom\-ticket\ benefits|includes\ ballroom\-ticket\ benefit|includes\ ballroom\-ticket\ benefits|with\ ballroom\-ticket\ benefit|with\ ballroom\-ticket\ benefits|our\ ballroom\-ticket\ benefit|our\ ballroom\-ticket\ benefits|your\ ballroom\-ticket\ benefit|your\ ballroom\-ticket\ benefits|a\ ballroom\-ticket\ benefits|the\ ballroom\-ticket\ benefit|monthly\ ballroom\-ticket\ benefit|monthly\ ballroom\-ticket\ benefits|annual\ ballroom\-ticket\ benefit|annual\ ballroom\-ticket\ benefits|generous\ ballroom\-ticket\ benefit|generous\ ballroom\-ticket\ benefits|paid\ ballroom\-ticket\ benefit|paid\ ballroom\-ticket\ benefits|ballroom\-ticket\ benefits\ for\ employees|ballroom\-ticket\ benefits\ for\ all\ staff|ballroom\-ticket\ benefits\ for\ all\ employees|ballroom\-ticket\ benefits\ for\ team|ballroom\-ticket\ benefit\ for\ volunteers|ballroom\-ticket\ benefits\ for\ volunteers|ballroom\-ticket\ benefit\ for\ workers|ballroom\-ticket\ benefits\ for\ workers|ballroom\-ticket\ benefit\ for\ everyone|ballroom\-ticket\ benefits\ for\ everyone|ballroom\-ticket\ benefit\ for\ team\ members|ballroom\-ticket\ benefits\ for\ team\ members|ballroom\-ticket\ benefit\ for\ colleagues|ballroom\-ticket\ benefits\ for\ colleagues|ballroom\-ticket\ benefit\ for\ contractors|ballroom\-ticket\ benefits\ for\ contractors|ballroom\-ticket\ benefit\ for\ interns|ballroom\-ticket\ benefits\ for\ interns|ballroom\-ticket\ benefit\ package|ballroom\-ticket\ benefits\ package|ballroom\-ticket\ benefit\ scheme|ballroom\-ticket\ benefits\ scheme|ballroom\-ticket\ benefit\ policy|ballroom\-ticket\ benefits\ policy|ballroom\-ticket\ benefit\ perk|ballroom\-ticket\ benefits\ perk|ballroom\-ticket\ benefit\ options|ballroom\-ticket\ benefits\ options|ballroom\ ticket\ benefit\ \$3500|ballroom\ ticket\ benefits\ \$3500|ballroom\ ticket\ benefit\ worth\ \$3500|ballroom\ ticket\ benefits\ worth\ \$3500|ballroom\ ticket\ benefit\ up\ to\ \$3500|ballroom\ ticket\ benefits\ up\ to\ \$3500|ballroom\ ticket\ benefit\ \$625|ballroom\ ticket\ benefits\ \$625|ballroom\ ticket\ benefit\ \$675|ballroom\ ticket\ benefits\ \$675|ballroom\ ticket\ benefit\ for\ stepparents|ballroom\ ticket\ benefits\ for\ stepparents|ballroom\ ticket\ benefit\ for\ stepmothers|ballroom\ ticket\ benefits\ for\ stepmothers|ballroom\ ticket\ benefit\ for\ stepfathers|ballroom\ ticket\ benefits\ for\ stepfathers|ballroom\ ticket\ benefit\ for\ godparents|ballroom\ ticket\ benefits\ for\ godparents|ballroom\ ticket\ benefit\ for\ godmothers|ballroom\ ticket\ benefits\ for\ godmothers|ballroom\ ticket\ benefit\ for\ godfathers|ballroom\ ticket\ benefits\ for\ godfathers|ballroom\ ticket\ benefit\ for\ boyfriends|ballroom\ ticket\ benefits\ for\ boyfriends|ballroom\ ticket\ benefit\ for\ girlfriends|ballroom\ ticket\ benefits\ for\ girlfriends|ballroom\ ticket\ benefit\ marketplace|ballroom\ ticket\ benefits\ marketplace|ballroom\ ticket\ benefit\ store|ballroom\ ticket\ benefits\ store|ballroom\ ticket\ benefit\ shop|ballroom\ ticket\ benefits\ shop|ballroom\ ticket\ benefit\ catalog|ballroom\ ticket\ benefits\ catalog|ballroom\ ticket\ benefit\ catalogue|ballroom\ ticket\ benefits\ catalogue|ballroom\ ticket\ benefit\ directory|ballroom\ ticket\ benefits\ directory|ballroom\ ticket\ benefit\ guide|ballroom\ ticket\ benefits\ guide|ballroom\ ticket\ benefit\ handbook|ballroom\ ticket\ benefits\ handbook|ballroom\ ticket\ benefit\ every\ other\ month|ballroom\ ticket\ benefits\ every\ other\ month|ballroom\ ticket\ benefit\ every\ other\ year|ballroom\ ticket\ benefits\ every\ other\ year|ballroom\ ticket\ benefit\ every\ other\ week|ballroom\ ticket\ benefits\ every\ other\ week|ballroom\ ticket\ benefit\ twice\ weekly|ballroom\ ticket\ benefits\ twice\ weekly|ballroom\ ticket\ benefit\ twice\ monthly|ballroom\ ticket\ benefits\ twice\ monthly|ballroom\ ticket\ benefit\ twice\ yearly|ballroom\ ticket\ benefits\ twice\ yearly|ballroom\ ticket\ benefit\ once\ weekly|ballroom\ ticket\ benefits\ once\ weekly|ballroom\ ticket\ benefits\.\.\.|"ballroom\ ticket\ benefit"|"ballroom\ ticket\ benefits"|'ballroom\ ticket\ benefit'|'ballroom\ ticket\ benefits'|“ballroom\ ticket\ benefit”|“ballroom\ ticket\ benefits”|‘ballroom\ ticket\ benefit’|‘ballroom\ ticket\ benefits’|\[ballroom\ ticket\ benefit\]|\[ballroom\ ticket\ benefits\]|\{ballroom\ ticket\ benefit\}|\{ballroom\ ticket\ benefits\}|«ballroom\ ticket\ benefit»|«ballroom\ ticket\ benefits»|\(ballroom\ ticket\ benefit|\(ballroom\ ticket\ benefits|\[ballroom\ ticket\ benefit|\[ballroom\ ticket\ benefits|ballroom​\ ticket\ benefit|ballroom​\ ticket\ benefits|ballroom\ ticket\ bene​fit|ballroom\ ticket\ bene​fits|ballroom‌\ ticket\ benefit|ballroom‌\ ticket\ benefits|ballroom\ ticket\ bene‌fit|ballroom\ ticket\ bene‌fits|ballroom‍\ ticket\ benefit|ballroom‍\ ticket\ benefits|ballroom\ ticket\ bene‍fit|ballroom\ ticket\ bene‍fits|ballroom­\ ticket\ benefit|ballroom­\ ticket\ benefits|ballroom\ ticket\ bene­fit|ballroom\ ticket\ bene­fits|ballroom⁠\ ticket\ benefit|ballroom⁠\ ticket\ benefits|ballroom\ ticket\ bene⁠fit|ballroom\ ticket\ bene⁠fits|ballroom﻿\ ticket\ benefit|ballroom﻿\ ticket\ benefits|ballroom\ ticket\ bene﻿fit|ballroom\ ticket\ bene﻿fits|ballroom\ ticket\ benefit\ \&\ perks|ballroom\ ticket\ benefits\ \&\ perks|ballroom\ ticket\ benefit\ \+\ perks|ballroom\ ticket\ benefits\ \+\ perks|ballroom\ ticket\ benefit\ \&\ benefits|ballroom\ ticket\ benefits\ \&\ benefits|ballroom\ ticket\ benefit\ \+\ benefits|ballroom\ ticket\ benefits\ \+\ benefits|ballroom\ ticket\ benefit\ \&\ extras|ballroom\ ticket\ benefits\ \&\ extras|ballroom\ ticket\ benefit\ \+\ extras|ballroom\ ticket\ benefits\ \+\ extras|plus\ ballroom\ ticket\ benefit|plus\ ballroom\ ticket\ benefits|plus\ ballroom\ ticket\ benefit\ program|plus\ ballroom\ ticket\ benefits\ program|also\ ballroom\ ticket\ benefit|also\ ballroom\ ticket\ benefits|also\ ballroom\ ticket\ benefit\ program|also\ ballroom\ ticket\ benefits\ program|our\ ballroom\ ticket\ benefit\ scheme|our\ ballroom\ ticket\ benefits\ scheme|our\ ballroom\ ticket\ benefit\ perk|our\ ballroom\ ticket\ benefits\ perk|your\ ballroom\ ticket\ benefits\ program|your\ ballroom\ ticket\ benefits\ plan|your\ ballroom\ ticket\ benefit\ package|your\ ballroom\ ticket\ benefits\ package|your\ ballroom\ ticket\ benefit\ scheme|your\ ballroom\ ticket\ benefits\ scheme|your\ ballroom\ ticket\ benefit\ perk|your\ ballroom\ ticket\ benefits\ perk|the\ ballroom\ ticket\ benefits\ program|the\ ballroom\ ticket\ benefits\ scheme|the\ ballroom\ ticket\ benefits\ perk|a\ ballroom\ ticket\ benefits\ scheme|a\ ballroom\ ticket\ benefits\ perk|free\ ballroom\ ticket\ benefit\ package|free\ ballroom\ ticket\ benefits\ package|free\ ballroom\ ticket\ benefit\ scheme|free\ ballroom\ ticket\ benefits\ scheme|free\ ballroom\ ticket\ benefit\ perk|free\ ballroom\ ticket\ benefits\ perk|staff\ ballroom\ ticket\ benefits\ program|staff\ ballroom\ ticket\ benefit\ plan|staff\ ballroom\ ticket\ benefits\ plan|staff\ ballroom\ ticket\ benefit\ package|staff\ ballroom\ ticket\ benefits\ package|staff\ ballroom\ ticket\ benefit\ scheme|staff\ ballroom\ ticket\ benefits\ scheme|staff\ ballroom\ ticket\ benefit\ perk|staff\ ballroom\ ticket\ benefits\ perk|employee\ ballroom\ ticket\ benefits\ plan|employee\ ballroom\ ticket\ benefit\ package|employee\ ballroom\ ticket\ benefits\ package|employee\ ballroom\ ticket\ benefit\ scheme|employee\ ballroom\ ticket\ benefits\ scheme|employee\ ballroom\ ticket\ benefit\ perk|employee\ ballroom\ ticket\ benefits\ perk|monthly\ ballroom\ ticket\ benefit\ scheme|monthly\ ballroom\ ticket\ benefits\ scheme|monthly\ ballroom\ ticket\ benefit\ perk|monthly\ ballroom\ ticket\ benefits\ perk|annual\ ballroom\ ticket\ benefits\ program|annual\ ballroom\ ticket\ benefits\ plan|annual\ ballroom\ ticket\ benefits\ package|annual\ ballroom\ ticket\ benefit\ scheme|annual\ ballroom\ ticket\ benefits\ scheme|annual\ ballroom\ ticket\ benefit\ perk|annual\ ballroom\ ticket\ benefits\ perk|generous\ ballroom\ ticket\ benefits\ plan|generous\ ballroom\ ticket\ benefits\ package|generous\ ballroom\ ticket\ benefit\ scheme|generous\ ballroom\ ticket\ benefits\ scheme|generous\ ballroom\ ticket\ benefit\ perk|generous\ ballroom\ ticket\ benefits\ perk|paid\ ballroom\ ticket\ benefit\ program|paid\ ballroom\ ticket\ benefits\ program|paid\ ballroom\ ticket\ benefit\ plan|paid\ ballroom\ ticket\ benefits\ plan|paid\ ballroom\ ticket\ benefit\ package|paid\ ballroom\ ticket\ benefits\ package|paid\ ballroom\ ticket\ benefit\ scheme|paid\ ballroom\ ticket\ benefits\ scheme|paid\ ballroom\ ticket\ benefit\ perk|paid\ ballroom\ ticket\ benefits\ perk|includes\ ballroom\ ticket\ benefits\ program|includes\ ballroom\ ticket\ benefit\ plan|includes\ ballroom\ ticket\ benefits\ plan|includes\ ballroom\ ticket\ benefit\ package|includes\ ballroom\ ticket\ benefits\ package|includes\ ballroom\ ticket\ benefit\ scheme|includes\ ballroom\ ticket\ benefits\ scheme|includes\ ballroom\ ticket\ benefit\ perk|includes\ ballroom\ ticket\ benefits\ perk|with\ ballroom\ ticket\ benefit\ program|with\ ballroom\ ticket\ benefits\ program|with\ ballroom\ ticket\ benefit\ plan|with\ ballroom\ ticket\ benefits\ plan|with\ ballroom\ ticket\ benefit\ package|with\ ballroom\ ticket\ benefits\ package|with\ ballroom\ ticket\ benefit\ scheme|with\ ballroom\ ticket\ benefits\ scheme|with\ ballroom\ ticket\ benefit\ perk|with\ ballroom\ ticket\ benefits\ perk|ballroom\ ticket\ benefit\ for\ fiances|ballroom\ ticket\ benefits\ for\ fiances|ballroom\ ticket\ benefit\ for\ fiancees|ballroom\ ticket\ benefits\ for\ fiancees|ballroom\ ticket\ benefit\ for\ roommates|ballroom\ ticket\ benefits\ for\ roommates|ballroom\ ticket\ benefit\ for\ housemates|ballroom\ ticket\ benefits\ for\ housemates|ballroom\ ticket\ benefit\ for\ neighbors|ballroom\ ticket\ benefits\ for\ neighbors|ballroom\ ticket\ benefit\ for\ neighbours|ballroom\ ticket\ benefits\ for\ neighbours|ballroom\ ticket\ benefit\ for\ guests|ballroom\ ticket\ benefits\ for\ guests|ballroom\ ticket\ benefit\ for\ visitors|ballroom\ ticket\ benefits\ for\ visitors|ballroom\ ticket\ benefit\ lounge|ballroom\ ticket\ benefits\ lounge|ballroom\ ticket\ benefit\ room|ballroom\ ticket\ benefits\ room|ballroom\ ticket\ benefit\ space|ballroom\ ticket\ benefits\ space|ballroom\ ticket\ benefit\ area|ballroom\ ticket\ benefits\ area|ballroom\ ticket\ benefit\ zone|ballroom\ ticket\ benefits\ zone|ballroom\ ticket\ benefit\ corner|ballroom\ ticket\ benefits\ corner|ballroom\ ticket\ benefit\ hub|ballroom\ ticket\ benefits\ hub|ballroom\ ticket\ benefit\ club|ballroom\ ticket\ benefits\ club|ballroom\ ticket\ benefit\ \$4000|ballroom\ ticket\ benefits\ \$4000|ballroom\ ticket\ benefit\ worth\ \$4000|ballroom\ ticket\ benefits\ worth\ \$4000|ballroom\ ticket\ benefit\ up\ to\ \$4000|ballroom\ ticket\ benefits\ up\ to\ \$4000|ballroom\ ticket\ benefit\ \$725|ballroom\ ticket\ benefits\ \$725|ballroom\ ticket\ benefit\ \$775|ballroom\ ticket\ benefits\ \$775|ballroom\ ticket\ benefit\ every\ fortnight|ballroom\ ticket\ benefits\ every\ fortnight|ballroom\ ticket\ benefit\ fortnightly|ballroom\ ticket\ benefits\ fortnightly|ballroom\ ticket\ benefit\ biweekly|ballroom\ ticket\ benefits\ biweekly|ballroom\ ticket\ benefit\ every\ two\ weeks|ballroom\ ticket\ benefits\ every\ two\ weeks|ballroom\ ticket\ benefit\ every\ two\ months|ballroom\ ticket\ benefits\ every\ two\ months|ballroom\ ticket\ benefit\~|ballroom\ ticket\ benefits\~|ballroom\ ticket\ benefit\*|ballroom\ ticket\ benefits\*|ballroom\ ticket\ benefit\ for\ landlords|ballroom\ ticket\ benefits\ for\ landlords|ballroom\ ticket\ benefit\ for\ landladies|ballroom\ ticket\ benefits\ for\ landladies|ballroom\ ticket\ benefit\ for\ tenants|ballroom\ ticket\ benefits\ for\ tenants|ballroom\ ticket\ benefit\ for\ renters|ballroom\ ticket\ benefits\ for\ renters|ballroom\ ticket\ benefit\ for\ homeowners|ballroom\ ticket\ benefits\ for\ homeowners|ballroom\ ticket\ benefit\ for\ residents|ballroom\ ticket\ benefits\ for\ residents|ballroom\ ticket\ benefit\ for\ occupants|ballroom\ ticket\ benefits\ for\ occupants|ballroom\ ticket\ benefit\ for\ dwellers|ballroom\ ticket\ benefits\ for\ dwellers|ballroom\ ticket\ benefit\ for\ lodgers|ballroom\ ticket\ benefits\ for\ lodgers|ballroom\ ticket\ benefit\ for\ boarders|ballroom\ ticket\ benefits\ for\ boarders|ballroom\ ticket\ benefit\ arena|ballroom\ ticket\ benefits\ arena|ballroom\ ticket\ benefit\ stadium|ballroom\ ticket\ benefits\ stadium|ballroom\ ticket\ benefit\ venue|ballroom\ ticket\ benefits\ venue|ballroom\ ticket\ benefit\ campus|ballroom\ ticket\ benefits\ campus|ballroom\ ticket\ benefit\ facility|ballroom\ ticket\ benefits\ facility|ballroom\ ticket\ benefit\ complex|ballroom\ ticket\ benefits\ complex|ballroom\ ticket\ benefit\ pavilion|ballroom\ ticket\ benefits\ pavilion|ballroom\ ticket\ benefit\ terrace|ballroom\ ticket\ benefits\ terrace|ballroom\ ticket\ benefit\ balcony|ballroom\ ticket\ benefits\ balcony|ballroom\ ticket\ benefit\ deck|ballroom\ ticket\ benefits\ deck|ballroom\ ticket\ benefit\ patio|ballroom\ ticket\ benefits\ patio|ballroom\ ticket\ benefit\ \$4500|ballroom\ ticket\ benefits\ \$4500|ballroom\ ticket\ benefit\ worth\ \$4500|ballroom\ ticket\ benefits\ worth\ \$4500|ballroom\ ticket\ benefit\ up\ to\ \$4500|ballroom\ ticket\ benefits\ up\ to\ \$4500|ballroom\ ticket\ benefit\ \$825|ballroom\ ticket\ benefits\ \$825|ballroom\ ticket\ benefit\ \$875|ballroom\ ticket\ benefits\ \$875|ballroom\ ticket\ benefit\ each\ quarter|ballroom\ ticket\ benefits\ each\ quarter|ballroom\ ticket\ benefit\ per\ quarter|ballroom\ ticket\ benefits\ per\ quarter|ballroom\ ticket\ benefit\ every\ semester|ballroom\ ticket\ benefits\ every\ semester|ballroom\ ticket\ benefit\ each\ semester|ballroom\ ticket\ benefits\ each\ semester|ballroom\ ticket\ benefit\ per\ semester|ballroom\ ticket\ benefits\ per\ semester|ballroom\ ticket\ benefit\ every\ trimester|ballroom\ ticket\ benefits\ every\ trimester|ballroom\ ticket\ benefit\^|ballroom\ ticket\ benefits\^|ballroom\ ticket\ benefit\#|ballroom\ ticket\ benefits\#|ballroom\ ticket\ benefit@|ballroom\ ticket\ benefits@|•ballroom\ ticket\ benefit|•ballroom\ ticket\ benefits|\*\ ballroom\ ticket\ benefit|\*\ ballroom\ ticket\ benefits|>\ ballroom\ ticket\ benefit|>\ ballroom\ ticket\ benefits|—\ ballroom\ ticket\ benefit|—\ ballroom\ ticket\ benefits|–\ ballroom\ ticket\ benefit|–\ ballroom\ ticket\ benefits|enjoy\ ballroom\ ticket\ benefit|enjoy\ ballroom\ ticket\ benefits|enjoy\ ballroom\ ticket\ benefit\ program|enjoy\ ballroom\ ticket\ benefits\ program|get\ ballroom\ ticket\ benefit|get\ ballroom\ ticket\ benefits|get\ ballroom\ ticket\ benefit\ program|get\ ballroom\ ticket\ benefits\ program|receive\ ballroom\ ticket\ benefit|receive\ ballroom\ ticket\ benefits|receive\ ballroom\ ticket\ benefit\ program|receive\ ballroom\ ticket\ benefits\ program|offering\ ballroom\ ticket\ benefit|offering\ ballroom\ ticket\ benefits|offering\ ballroom\ ticket\ benefit\ program|offering\ ballroom\ ticket\ benefits\ program|providing\ ballroom\ ticket\ benefit|providing\ ballroom\ ticket\ benefits|providing\ ballroom\ ticket\ benefit\ program|providing\ ballroom\ ticket\ benefits\ program|featuring\ ballroom\ ticket\ benefit|featuring\ ballroom\ ticket\ benefits|featuring\ ballroom\ ticket\ benefit\ program|featuring\ ballroom\ ticket\ benefits\ program|ballroom\ ticket\ benefit\ \&\ rewards|ballroom\ ticket\ benefits\ \&\ rewards|ballroom\ ticket\ benefit\ \+\ rewards|ballroom\ ticket\ benefits\ \+\ rewards|ballroom\ ticket\ benefit\ \&\ savings|ballroom\ ticket\ benefits\ \&\ savings|ballroom\ ticket\ benefit\ \+\ savings|ballroom\ ticket\ benefits\ \+\ savings|ballroom\ ticket\ benefit\ \&\ discounts|ballroom\ ticket\ benefits\ \&\ discounts|ballroom\ ticket\ benefit\ \+\ discounts|ballroom\ ticket\ benefits\ \+\ discounts|‹ballroom\ ticket\ benefit›|‹ballroom\ ticket\ benefits›|„ballroom\ ticket\ benefit“|„ballroom\ ticket\ benefits“|〈ballroom\ ticket\ benefit〉|〈ballroom\ ticket\ benefits〉|​ballroom\ ticket\ benefit|​ballroom\ ticket\ benefits|ballroom\ ticket\ benefit​|ballroom\ ticket\ benefits​|⁠ballroom\ ticket\ benefit|⁠ballroom\ ticket\ benefits|ballroom\ ticket\ benefit⁠|ballroom\ ticket\ benefits⁠|﻿ballroom\ ticket\ benefit|﻿ballroom\ ticket\ benefits|ballroom\ ticket\ benefit﻿|ballroom\ ticket\ benefits﻿|great\ ballroom\ ticket\ benefit|great\ ballroom\ ticket\ benefits|great\ ballroom\ ticket\ benefit\ program|discounted\ ballroom\ ticket\ benefit|discounted\ ballroom\ ticket\ benefits|discounted\ ballroom\ ticket\ benefit\ program|employer\-paid\ ballroom\ ticket\ benefit|employer\-paid\ ballroom\ ticket\ benefits|employer\-paid\ ballroom\ ticket\ benefit\ program|company\-paid\ ballroom\ ticket\ benefit|company\-paid\ ballroom\ ticket\ benefits|company\-paid\ ballroom\ ticket\ benefit\ program|exclusive\ ballroom\ ticket\ benefit|exclusive\ ballroom\ ticket\ benefits|exclusive\ ballroom\ ticket\ benefit\ program|premium\ ballroom\ ticket\ benefit|premium\ ballroom\ ticket\ benefits|premium\ ballroom\ ticket\ benefit\ program|ballroom\ ticket\ benefit\ after\ probation|ballroom\ ticket\ benefits\ after\ probation|ballroom\ ticket\ benefit\ for\ part\-time\ employees|ballroom\ ticket\ benefits\ for\ part\-time\ employees|ballroom\ ticket\ benefit\ for\ full\-time\ employees|ballroom\ ticket\ benefits\ for\ full\-time\ employees|ballroom\ ticket\ benefit\?\?|ballroom\ ticket\ benefits\?\?|ballroom\ ticket\ benefits!\?|ballroom\ ticket\ benefit\ for\ customers|ballroom\ ticket\ benefits\ for\ customers|ballroom\ ticket\ benefit\ for\ clients|ballroom\ ticket\ benefits\ for\ clients|ballroom\ ticket\ benefits\ for\ members|ballroom\ ticket\ benefit\ for\ subscribers|ballroom\ ticket\ benefits\ for\ subscribers|ballroom\ ticket\ benefit\ for\ patrons|ballroom\ ticket\ benefits\ for\ patrons|ballroom\ ticket\ benefit\ for\ shoppers|ballroom\ ticket\ benefits\ for\ shoppers|ballroom\ ticket\ benefit\ for\ buyers|ballroom\ ticket\ benefits\ for\ buyers|ballroom\ ticket\ benefit\ for\ users|ballroom\ ticket\ benefits\ for\ users|ballroom\ ticket\ benefit\ studio|ballroom\ ticket\ benefits\ studio|ballroom\ ticket\ benefit\ gymnasium|ballroom\ ticket\ benefits\ gymnasium|ballroom\ ticket\ benefit\ courtyard|ballroom\ ticket\ benefits\ courtyard|ballroom\ ticket\ benefit\ garden|ballroom\ ticket\ benefits\ garden|ballroom\ ticket\ benefit\ rooftop|ballroom\ ticket\ benefits\ rooftop|ballroom\ ticket\ benefit\ clubhouse|ballroom\ ticket\ benefits\ clubhouse|ballroom\ ticket\ benefit\ lodge|ballroom\ ticket\ benefits\ lodge|ballroom\ ticket\ benefit\ resort|ballroom\ ticket\ benefits\ resort|ballroom\ ticket\ benefit\ \$5000|ballroom\ ticket\ benefits\ \$5000|ballroom\ ticket\ benefit\ worth\ \$5000|ballroom\ ticket\ benefits\ worth\ \$5000|ballroom\ ticket\ benefit\ up\ to\ \$5000|ballroom\ ticket\ benefits\ up\ to\ \$5000|ballroom\ ticket\ benefit\ \$925|ballroom\ ticket\ benefits\ \$925|ballroom\ ticket\ benefit\ \$975|ballroom\ ticket\ benefits\ \$975|ballroom\ ticket\ benefit\ per\ annum|ballroom\ ticket\ benefits\ per\ annum|ballroom\ ticket\ benefit\ each\ trimester|ballroom\ ticket\ benefits\ each\ trimester|ballroom\ ticket\ benefit\ per\ trimester|ballroom\ ticket\ benefits\ per\ trimester|ballroom\ ticket\ benefit\ every\ academic\ year|ballroom\ ticket\ benefits\ every\ academic\ year|ballroom\ ticket\ benefit\ each\ academic\ year|ballroom\ ticket\ benefits\ each\ academic\ year|claim\ ballroom\ ticket\ benefit|claim\ ballroom\ ticket\ benefits|redeem\ ballroom\ ticket\ benefit|redeem\ ballroom\ ticket\ benefits|unlock\ ballroom\ ticket\ benefit|unlock\ ballroom\ ticket\ benefits|access\ ballroom\ ticket\ benefit|access\ ballroom\ ticket\ benefits|explore\ ballroom\ ticket\ benefit|explore\ ballroom\ ticket\ benefits|discover\ ballroom\ ticket\ benefit|discover\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ \&\ bonuses|ballroom\ ticket\ benefits\ \&\ bonuses|ballroom\ ticket\ benefit\ \+\ bonuses|ballroom\ ticket\ benefits\ \+\ bonuses|ballroom\ ticket\ benefit\ \&\ offers|ballroom\ ticket\ benefits\ \&\ offers|ballroom\ ticket\ benefit\ \+\ offers|ballroom\ ticket\ benefits\ \+\ offers|ballroom\ ticket\ benefit\ \&\ deals|ballroom\ ticket\ benefits\ \&\ deals|ballroom\ ticket\ benefit\ \+\ deals|ballroom\ ticket\ benefits\ \+\ deals|《ballroom\ ticket\ benefit》|《ballroom\ ticket\ benefits》|「ballroom\ ticket\ benefit」|「ballroom\ ticket\ benefits」|【ballroom\ ticket\ benefit】|【ballroom\ ticket\ benefits】|ballroom\ ticket\ benefit%|ballroom\ ticket\ benefits%|amazing\ ballroom\ ticket\ benefit|amazing\ ballroom\ ticket\ benefits|amazing\ ballroom\ ticket\ benefit\ program|wonderful\ ballroom\ ticket\ benefit|wonderful\ ballroom\ ticket\ benefits|wonderful\ ballroom\ ticket\ benefit\ program|outstanding\ ballroom\ ticket\ benefit|outstanding\ ballroom\ ticket\ benefits|outstanding\ ballroom\ ticket\ benefit\ program|exceptional\ ballroom\ ticket\ benefit|exceptional\ ballroom\ ticket\ benefits|exceptional\ ballroom\ ticket\ benefit\ program|special\ ballroom\ ticket\ benefit|special\ ballroom\ ticket\ benefits|special\ ballroom\ ticket\ benefit\ program|unique\ ballroom\ ticket\ benefit|unique\ ballroom\ ticket\ benefits|unique\ ballroom\ ticket\ benefit\ program|\$200\ ballroom\ ticket\ benefit|\$200\ ballroom\ ticket\ benefits|\$500\ ballroom\ ticket\ benefit|\$500\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ up\ to\ \$500|ballroom\ ticket\ benefits\ up\ to\ \$500|ballroom\ ticket\ benefit\ on\ fridays|ballroom\ ticket\ benefits\ on\ fridays|ballroom\ ticket\ benefit\ on\ weekends|ballroom\ ticket\ benefits\ on\ weekends|ballroom\ ticket\ benefit\ every\ friday|ballroom\ ticket\ benefit\ each\ friday|ballroom\ ticket\ benefit\ for\ athletes|ballroom\ ticket\ benefits\ for\ athletes|ballroom\ ticket\ benefit\ for\ players|ballroom\ ticket\ benefits\ for\ players|ballroom\ ticket\ benefit\ for\ coaches|ballroom\ ticket\ benefits\ for\ coaches|ballroom\ ticket\ benefit\ for\ referees|ballroom\ ticket\ benefits\ for\ referees|ballroom\ ticket\ benefit\ for\ spectators|ballroom\ ticket\ benefits\ for\ spectators|ballroom\ ticket\ benefit\ for\ fans|ballroom\ ticket\ benefits\ for\ fans|ballroom\ ticket\ benefit\ for\ supporters|ballroom\ ticket\ benefits\ for\ supporters|ballroom\ ticket\ benefit\ field|ballroom\ ticket\ benefits\ field|ballroom\ ticket\ benefit\ court|ballroom\ ticket\ benefits\ court|ballroom\ ticket\ benefit\ pitch|ballroom\ ticket\ benefits\ pitch|ballroom\ ticket\ benefit\ rink|ballroom\ ticket\ benefits\ rink|ballroom\ ticket\ benefit\ pool|ballroom\ ticket\ benefits\ pool|ballroom\ ticket\ benefit\ track|ballroom\ ticket\ benefits\ track|ballroom\ ticket\ benefit\ trail|ballroom\ ticket\ benefits\ trail|ballroom\ ticket\ benefit\ beach|ballroom\ ticket\ benefits\ beach|ballroom\ ticket\ benefit\ \$5500|ballroom\ ticket\ benefits\ \$5500|ballroom\ ticket\ benefit\ worth\ \$5500|ballroom\ ticket\ benefits\ worth\ \$5500|ballroom\ ticket\ benefit\ up\ to\ \$5500|ballroom\ ticket\ benefits\ up\ to\ \$5500|ballroom\ ticket\ benefit\ \$1025|ballroom\ ticket\ benefits\ \$1025|ballroom\ ticket\ benefit\ \$1075|ballroom\ ticket\ benefits\ \$1075|ballroom\ ticket\ benefit\ each\ season|ballroom\ ticket\ benefits\ each\ season|ballroom\ ticket\ benefit\ per\ season|ballroom\ ticket\ benefits\ per\ season|ballroom\ ticket\ benefit\ every\ term|ballroom\ ticket\ benefits\ every\ term|ballroom\ ticket\ benefit\ each\ term|ballroom\ ticket\ benefits\ each\ term|ballroom\ ticket\ benefit\ per\ term|ballroom\ ticket\ benefits\ per\ term|join\ ballroom\ ticket\ benefit|join\ ballroom\ ticket\ benefits|try\ ballroom\ ticket\ benefit|try\ ballroom\ ticket\ benefits|book\ ballroom\ ticket\ benefit|book\ ballroom\ ticket\ benefits|reserve\ ballroom\ ticket\ benefit|reserve\ ballroom\ ticket\ benefits|schedule\ ballroom\ ticket\ benefit|schedule\ ballroom\ ticket\ benefits|attend\ ballroom\ ticket\ benefit|attend\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ \&\ prizes|ballroom\ ticket\ benefits\ \&\ prizes|ballroom\ ticket\ benefit\ \+\ prizes|ballroom\ ticket\ benefits\ \+\ prizes|ballroom\ ticket\ benefit\ \&\ gifts|ballroom\ ticket\ benefits\ \&\ gifts|ballroom\ ticket\ benefit\ \+\ gifts|ballroom\ ticket\ benefits\ \+\ gifts|ballroom\ ticket\ benefit\ \&\ treats|ballroom\ ticket\ benefits\ \&\ treats|ballroom\ ticket\ benefit\ \+\ treats|ballroom\ ticket\ benefits\ \+\ treats|〔ballroom\ ticket\ benefit〕|〔ballroom\ ticket\ benefits〕|『ballroom\ ticket\ benefit』|『ballroom\ ticket\ benefits』|ballroom\ ticket\ benefit_|ballroom\ ticket\ benefits_|ballroom\ ticket\ benefit>|ballroom\ ticket\ benefits>|our\ weekly\ ballroom\ ticket\ benefit|our\ weekly\ ballroom\ ticket\ benefits|our\ monthly\ ballroom\ ticket\ benefit|our\ monthly\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefits\ of\ \$75|weekly\ ballroom\ ticket\ benefits\ package|ballroom\ ticket\ benefit\ for\ casual\ staff|ballroom\ ticket\ benefits\ for\ casual\ staff|ballroom\ ticket\ benefit\ for\ agency\ staff|ballroom\ ticket\ benefits\ for\ agency\ staff|ballroom\ ticket\ benefit\ for\ associates|ballroom\ ticket\ benefits\ for\ associates|ballroom\ ticket\ benefit\ for\ consultants|ballroom\ ticket\ benefits\ for\ consultants|ballroom\ ticket\ benefit\ for\ bar\ staff|ballroom\ ticket\ benefits\ for\ bar\ staff|ballroom\ ticket\ benefit\ for\ leadership|ballroom\ ticket\ benefits\ for\ leadership|ballroom\ ticket\ benefit\ for\ supervisors|ballroom\ ticket\ benefits\ for\ supervisors|ballroom\ ticket\ benefit\ of\ 200\ dollars|ballroom\ ticket\ benefits\ of\ 200\ dollars|ballroom\ ticket\ benefit\ for\ employees\ only|ballroom\ ticket\ benefits\ for\ employees\ only|ballroom\ ticket\ benefit\ up\ to\ \$50|ballroom\ ticket\ benefits\ up\ to\ \$50|ballroom\ ticket\ benefit\ \$50|ballroom\ ticket\ benefits\ \$50|ballroom\ ticket\ benefit\ \-\ free|ballroom\ ticket\ benefits\ \-\ free|ballroom\ ticket\ benefit\ starting\ now|ballroom\ ticket\ benefits\ starting\ now|unlimited\ ballroom\ ticket\ benefit|unlimited\ ballroom\ ticket\ benefits|unlimited\ ballroom\ ticket\ benefit\ program|full\ ballroom\ ticket\ benefit|full\ ballroom\ ticket\ benefits|full\ ballroom\ ticket\ benefit\ program|comprehensive\ ballroom\ ticket\ benefit|comprehensive\ ballroom\ ticket\ benefits|comprehensive\ ballroom\ ticket\ benefit\ program|onsite\ ballroom\ ticket\ benefit|onsite\ ballroom\ ticket\ benefits|onsite\ ballroom\ ticket\ benefit\ program|on\-site\ ballroom\ ticket\ benefit|on\-site\ ballroom\ ticket\ benefits|on\-site\ ballroom\ ticket\ benefit\ program|ballroom\ ticket\ benefit\ programme|ballroom\ ticket\ benefits\ programme|ballroom\ ticket\ benefit\ programmes|ballroom\ ticket\ benefit\ \(annual\)|ballroom\ ticket\ benefits\ \(annual\)|ballroom\ ticket\ benefit\ covered|ballroom\ ticket\ benefits\ covered|ballroom\ ticket\ benefit\ upon\ joining|ballroom\ ticket\ benefits\ upon\ joining|ballroom\ ticket\ benefit\ on\ joining|ballroom\ ticket\ benefit\ when\ you\ join|ballroom\ ticket\ benefit\ program:|ballroom\ ticket\ benefit\ program\?|ballroom\ ticket\ benefits\ program:|\*\*ballroom\ ticket\ benefit\ program\*\*|\*ballroom\ ticket\ benefit\ program\*|ballroom\ ticket\ benefit\ deals|ballroom\ ticket\ benefit\ offers|ballroom\ ticket\ benefits\ deals|ballroom\ ticket\ benefits\ offers|ballroom\ ticket\ benefit\ included\?|ballroom\ ticket\ benefits\ included\?|ballroom\ ticket\ benefit\ guaranteed|ballroom\ ticket\ benefits\ guaranteed|ballroom\ ticket\ benefit\ on\ us|ballroom\ ticket\ benefits\ on\ us|ballroom\ ticket\ benefit\ too|ballroom\ ticket\ benefits\ too|ballroom\ ticket\ benefit\ in\ pay|ballroom\ ticket\ benefits\ in\ pay|ballroom\ ticket\ benefit\ \(level\ 2\)|ballroom\ ticket\ benefits\ \(level\ 2\)|ballroom\ ticket\ benefit\ level\ 2|ballroom\ ticket\ benefits\ level\ 2|ballroom\ ticket\ benefit\ \(level\ 3\)|ballroom\ ticket\ benefit\ level\ 3|ballroom\ ticket\ benefit\ \(optional\)|ballroom\ ticket\ benefits\ \(optional\)|ballroom\ ticket\ benefit\ \(voluntary\)|ballroom\ ticket\ benefits\ \(voluntary\)|ballroom\ ticket\ benefit\ \(elective\)|ballroom\ ticket\ benefits\ \(elective\)|ballroom\ ticket\ benefit\ \(extra\)|ballroom\ ticket\ benefits\ \(extra\)|ballroom\ ticket\ benefit\ \(bonus\)|ballroom\ ticket\ benefits\ \(bonus\)|ballroom\ ticket\ benefit\ \(additional\)|ballroom\ ticket\ benefits\ \(additional\)|ballroom\ ticket\ benefit\ \(available\)|ballroom\ ticket\ benefits\ \(available\)|ballroom\ ticket\ benefit\ \(offered\)|ballroom\ ticket\ benefits\ \(offered\)|ballroom\ ticket\ benefit\ \(provided\)|ballroom\ ticket\ benefits\ \(provided\)|ballroom\ ticket\ benefit\ \(complimentary\)|ballroom\ ticket\ benefits\ \(complimentary\)|ballroom\ ticket\ benefit\ \(free\ of\ charge\)|ballroom\ ticket\ benefits\ \(free\ of\ charge\)|ballroom\ ticket\ benefit\ \(at\ no\ cost\)|ballroom\ ticket\ benefits\ \(at\ no\ cost\)|ballroom\ ticket\ benefit\ \(where\ applicable\)|ballroom\ ticket\ benefits\ \(where\ applicable\)|ballroom\ ticket\ benefit\ \(subject\ to\ availability\)|ballroom\ ticket\ benefits\ \(subject\ to\ availability\)|ballroom\ ticket\ benefit\ \(terms\ apply\)|ballroom\ ticket\ benefits\ \(terms\ apply\)|ballroom\ ticket\ benefit\ optional|ballroom\ ticket\ benefits\ optional|optional\ ballroom\ ticket\ benefit|optional\ ballroom\ ticket\ benefits|ballroom\ ticket\ optional\ benefit|ballroom\ ticket\ optional\ benefits|ballroom\ ticket\ benefit\ as\ an\ extra|ballroom\ ticket\ benefits\ as\ an\ extra|ballroom\ ticket\ benefit\ as\ a\ bonus|ballroom\ ticket\ benefits\ as\ a\ bonus|ballroom\ ticket\ benefit\ where\ applicable|ballroom\ ticket\ benefits\ where\ applicable|ballroom\ ticket\ benefit\ subject\ to\ availability|ballroom\ ticket\ benefits\ subject\ to\ availability|ballroom\ ticket\ benefit\ terms\ apply|ballroom\ ticket\ benefits\ terms\ apply|ballroom\ ticket\ benefit\ at\ no\ extra\ cost|ballroom\ ticket\ benefits\ at\ no\ extra\ cost|ballroom\ ticket\ benefit\ free\ of\ charge|ballroom\ ticket\ benefits\ free\ of\ charge|ballroom\ ticket\ benefit\ at\ no\ charge|ballroom\ ticket\ benefits\ at\ no\ charge|ballroom\ ticket\ benefit\ as\ part\ of\ compensation|ballroom\ ticket\ benefits\ as\ part\ of\ compensation|ballroom\ ticket\ benefit\ available\ now|ballroom\ ticket\ benefits\ available\ now|ballroom\ ticket\ benefit\ to\ employees|ballroom\ ticket\ benefits\ to\ employees|ballroom\ ticket\ benefit\ offering|ballroom\ ticket\ benefits\ offering|ballroom\ ticket\ benefit\ as\ well|ballroom\ ticket\ benefits\ as\ well|ballroom\ ticket\ benefit\ daily|ballroom\ ticket\ benefits\ daily|ballroom\ ticket\ benefit\ at\ work|ballroom\ ticket\ benefits\ at\ work|ballroom\ ticket\ benefit\ on\ site|ballroom\ ticket\ benefits\ on\ site|ballroom\ ticket\ benefit\ program\ at\ work|ballroom\ ticket\ benefit\ program\ on\ site|ballroom\ ticket\ benefit—included|ballroom\ ticket\ benefits—included|ballroom\ ticket\ benefit\ \&\ program|ballroom\ ticket\ benefits\ \&\ program|ballroom\ ticket\ benefit\ \(no\ cost\)|ballroom\ ticket\ benefits\ \(no\ cost\)|ballroom\ ticket\ benefit\ for\ the\ season|ballroom\ ticket\ benefits\ for\ the\ season|ballroom\ ticket\ benefit\ annual|ballroom\ ticket\ benefits\ annual|eligible\ for\ ballroom\ ticket\ benefit|eligible\ for\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ eligible|ballroom\ ticket\ benefits\ eligible|free\ ballroom\ ticket\ benefit\ \(optional\)|free\ ballroom\ ticket\ benefits\ \(optional\)|ballroom\ ticket\ benefit\ \(perk\)|ballroom\ ticket\ benefits\ \(perk\)|ballroom\ ticket\ benefit\ \(yearly\)|ballroom\ ticket\ benefits\ \(yearly\)|ballroom\ ticket\ benefit\ \(seasonal\)|ballroom\ ticket\ benefits\ \(seasonal\)|ballroom\ ticket\ benefit\ \(unlimited\)|ballroom\ ticket\ benefits\ \(unlimited\)|ballroom\ ticket\ benefit\ \(for\ all\)|ballroom\ ticket\ benefits\ \(for\ all\)|ballroom\ ticket\ benefit\ \(season\)|ballroom\ ticket\ benefits\ \(season\)|ballroom\ ticket\ benefit\ for\ cousin|ballroom\ ticket\ benefits\ for\ cousin|ballroom\ ticket\ benefit\ for\ son|ballroom\ ticket\ benefits\ for\ son|ballroom\ ticket\ benefit\ for\ daughter|ballroom\ ticket\ benefits\ for\ daughter|ballroom\ ticket\ benefit\ for\ brother|ballroom\ ticket\ benefits\ for\ brother|ballroom\ ticket\ benefit\ for\ sister|ballroom\ ticket\ benefits\ for\ sister|ballroom\ ticket\ benefit\ for\ husband|ballroom\ ticket\ benefits\ for\ husband|ballroom\ ticket\ benefit\ for\ wife|ballroom\ ticket\ benefits\ for\ wife|ballroom\ ticket\ benefit\ for\ niece|ballroom\ ticket\ benefits\ for\ niece|ballroom\ ticket\ benefit\ for\ nephew|ballroom\ ticket\ benefits\ for\ nephew|ballroom\ ticket\ benefit\ for\ uncle|ballroom\ ticket\ benefits\ for\ uncle|ballroom\ ticket\ benefit\ for\ aunt|ballroom\ ticket\ benefits\ for\ aunt|ballroom\ ticket\ benefit\ for\ grandchild|ballroom\ ticket\ benefits\ for\ grandchild|ballroom\ ticket\ benefit\ for\ sibling|ballroom\ ticket\ benefits\ for\ sibling|ballroom\ ticket\ benefit\ for\ parent|ballroom\ ticket\ benefits\ for\ parent|ballroom\ ticket\ benefit\ for\ mother|ballroom\ ticket\ benefits\ for\ mother|ballroom\ ticket\ benefit\ for\ father|ballroom\ ticket\ benefits\ for\ father|ballroom\ ticket\ benefit\ for\ child|ballroom\ ticket\ benefits\ for\ child|ballroom\ ticket\ benefit\ for\ spouse|ballroom\ ticket\ benefits\ for\ spouse|ballroom\ ticket\ benefit\ for\ partner|ballroom\ ticket\ benefits\ for\ partner|ballroom\ ticket\ benefit\ for\ dependent|ballroom\ ticket\ benefits\ for\ dependent|ballroom\ ticket\ benefit\ for\ retiree|ballroom\ ticket\ benefits\ for\ retiree|ballroom\ ticket\ benefit\ for\ veteran|ballroom\ ticket\ benefits\ for\ veteran|ballroom\ ticket\ benefit\ for\ senior|ballroom\ ticket\ benefits\ for\ senior|ballroom\ ticket\ benefit\ for\ grandparent|ballroom\ ticket\ benefits\ for\ grandparent|ballroom\ ticket\ benefit\ for\ toddler|ballroom\ ticket\ benefits\ for\ toddler|ballroom\ ticket\ benefit\ for\ infant|ballroom\ ticket\ benefits\ for\ infant|ballroom\ ticket\ benefit\ for\ baby|ballroom\ ticket\ benefits\ for\ baby|ballroom\ ticket\ benefit\ for\ teen|ballroom\ ticket\ benefits\ for\ teen|ballroom\ ticket\ benefit\ for\ teenager|ballroom\ ticket\ benefits\ for\ teenager|ballroom\ ticket\ benefit\ for\ adult|ballroom\ ticket\ benefits\ for\ adult|ballroom\ ticket\ benefit\ for\ woman|ballroom\ ticket\ benefits\ for\ woman|ballroom\ ticket\ benefit\ for\ man|ballroom\ ticket\ benefits\ for\ man|ballroom\ ticket\ benefit\ for\ girl|ballroom\ ticket\ benefits\ for\ girl|ballroom\ ticket\ benefit\ for\ boy|ballroom\ ticket\ benefits\ for\ boy|ballroom\ ticket\ benefit\ for\ your\ family|ballroom\ ticket\ benefits\ for\ your\ family|ballroom\ ticket\ benefit\ for\ family|ballroom\ ticket\ benefits\ for\ family|ballroom\ ticket\ benefit\ for\ your\ friends|ballroom\ ticket\ benefits\ for\ your\ friends|ballroom\ ticket\ benefit\ program\ included|ballroom\ ticket\ benefits\ program\ included|ballroom\ ticket\ benefit\ package\ included|ballroom\ ticket\ benefits\ package\ included|ballroom\ ticket\ benefit\ plan\ included|ballroom\ ticket\ benefits\ plan\ included|ballroom\ ticket\ benefit\ for\ coworkers|ballroom\ ticket\ benefits\ for\ coworkers|ballroom\ ticket\ benefit\ for\ co\-workers|ballroom\ ticket\ benefits\ for\ co\-workers|ballroom\ ticket\ benefit\ for\ coworker|ballroom\ ticket\ benefits\ for\ coworker|ballroom\ ticket\ benefit\ tomorrow|ballroom\ ticket\ benefits\ tomorrow|ballroom\ ticket\ benefit\ forever|ballroom\ ticket\ benefits\ forever|ballroom\ ticket\ benefit\ plus|ballroom\ ticket\ benefits\ plus|ballroom\ ticket\ benefit\ tonight|ballroom\ ticket\ benefits\ tonight|ballroom\ ticket\ benefit\ always|ballroom\ ticket\ benefits\ always|ballroom\ ticket\ benefit\ gym|ballroom\ ticket\ benefits\ gym|ballroom\ ticket\ benefit\ \(gym\)|ballroom\ ticket\ benefits\ \(gym\)|ballroom\ ticket\ benefit\ for\ friend|ballroom\ ticket\ benefits\ for\ friend|ballroom\ ticket\ benefit\ for\ friends|ballroom\ ticket\ benefits\ for\ friends|ballroom\ ticket\ benefit\ for\ grandma|ballroom\ ticket\ benefits\ for\ grandma|ballroom\ ticket\ benefit\ for\ grandpa|ballroom\ ticket\ benefits\ for\ grandpa|ballroom\ ticket\ benefit\ for\ roommate|ballroom\ ticket\ benefits\ for\ roommate|ballroom\ ticket\ benefit\ for\ boyfriend|ballroom\ ticket\ benefits\ for\ boyfriend|ballroom\ ticket\ benefit\ for\ girlfriend|ballroom\ ticket\ benefits\ for\ girlfriend|ballroom\ ticket\ benefit\ of\ \$650|ballroom\ ticket\ benefits\ of\ \$650|ballroom\ ticket\ benefit\ worth\ \$650|ballroom\ ticket\ benefits\ worth\ \$650|ballroom\ ticket\ benefit\ up\ to\ \$650|ballroom\ ticket\ benefits\ up\ to\ \$650|ballroom\ ticket\ benefit\ \$650|ballroom\ ticket\ benefits\ \$650|ballroom\ ticket\ benefit\ of\ \$750|ballroom\ ticket\ benefits\ of\ \$750|ballroom\ ticket\ benefit\ worth\ \$750|ballroom\ ticket\ benefits\ worth\ \$750|ballroom\ ticket\ benefit\ up\ to\ \$750|ballroom\ ticket\ benefits\ up\ to\ \$750|ballroom\ ticket\ benefit\ \$750|ballroom\ ticket\ benefits\ \$750|ballroom\ ticket\ benefit\ of\ \$850|ballroom\ ticket\ benefits\ of\ \$850|ballroom\ ticket\ benefit\ worth\ \$850|ballroom\ ticket\ benefits\ worth\ \$850|ballroom\ ticket\ benefit\ up\ to\ \$850|ballroom\ ticket\ benefits\ up\ to\ \$850|ballroom\ ticket\ benefit\ \$850|ballroom\ ticket\ benefits\ \$850|ballroom\ ticket\ benefit\ \(pool\)|ballroom\ ticket\ benefits\ \(pool\)|ballroom\ ticket\ benefit\ \(court\)|ballroom\ ticket\ benefits\ \(court\)|ballroom\ ticket\ benefit\ \(field\)|ballroom\ ticket\ benefits\ \(field\)|ballroom\ ticket\ benefit\ \(track\)|ballroom\ ticket\ benefits\ \(track\)|ballroom\ ticket\ benefit\ \(rink\)|ballroom\ ticket\ benefits\ \(rink\)|ballroom\ ticket\ benefit\ \(studio\)|ballroom\ ticket\ benefits\ \(studio\)|ballroom\ ticket\ benefit"|ballroom\ ticket\ benefits"|ballroom\ ticket\ benefit'|ballroom\ ticket\ benefits'|ballroom\ ticket\ benefit\]|ballroom\ ticket\ benefits\]|ballroom\ ticket\ benefit\}|ballroom\ ticket\ benefits\}|ballroom\ ticket\ benefit”|ballroom\ ticket\ benefits”|ballroom\ ticket\ benefit’|ballroom\ ticket\ benefits’|ballroom\ ticket\ benefit»|ballroom\ ticket\ benefits»|employer\ ballroom\ ticket\ benefit|employer\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ paid|ballroom\ ticket\ benefits\ paid|ballroom\ ticket\ benefit\ quarterly|ballroom\ ticket\ benefits\ quarterly|ballroom\ ticket\ benefit\ 2x\ a\ month|ballroom\ ticket\ benefits\ 2x\ a\ month|ballroom\ ticket\ benefit\ 2x\ per\ month|ballroom\ ticket\ benefits\ 2x\ per\ month|ballroom\ ticket\ benefit\ 2x\ monthly|ballroom\ ticket\ benefits\ 2x\ monthly|\-\ ballroom\ ticket\ benefit|\-\ ballroom\ ticket\ benefits|•\ ballroom\ ticket\ benefit|•\ ballroom\ ticket\ benefits|·\ ballroom\ ticket\ benefit|·\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ —|ballroom\ ticket\ benefits\ —|ballroom\ ticket\ benefit\ •|ballroom\ ticket\ benefits\ •|ballroom\ ticket\ benefit\ \(sauna\)|ballroom\ ticket\ benefits\ \(sauna\)|ballroom\ ticket\ benefit\ \(spa\)|ballroom\ ticket\ benefits\ \(spa\)|ballroom\ ticket\ benefit\ sauna|ballroom\ ticket\ benefits\ sauna|ballroom\ ticket\ benefit\ spa|ballroom\ ticket\ benefits\ spa|ballroom\ ticket\ benefit\ for\ pets|ballroom\ ticket\ benefits\ for\ pets|ballroom\ ticket\ benefit\ for\ pet|ballroom\ ticket\ benefits\ for\ pet|ballroom\ ticket\ benefit\ plus\ perks|ballroom\ ticket\ benefits\ plus\ perks|ballroom\ ticket\ benefit\ plus\ benefits|ballroom\ ticket\ benefits\ plus\ benefits|ballroom\ ticket\ benefit\ plus\ extras|ballroom\ ticket\ benefits\ plus\ extras|ballroom\ ticket\ benefit\ plus\ rewards|ballroom\ ticket\ benefits\ plus\ rewards|ballroom\ ticket\ benefit\ plus\ bonuses|ballroom\ ticket\ benefits\ plus\ bonuses|ballroom\ ticket\ benefit\ of\ \$450|ballroom\ ticket\ benefits\ of\ \$450|ballroom\ ticket\ benefit\ worth\ \$450|ballroom\ ticket\ benefits\ worth\ \$450|ballroom\ ticket\ benefit\ up\ to\ \$450|ballroom\ ticket\ benefits\ up\ to\ \$450|ballroom\ ticket\ benefit\ \$450|ballroom\ ticket\ benefits\ \$450|ballroom\ ticket\ benefit\ of\ \$550|ballroom\ ticket\ benefits\ of\ \$550|ballroom\ ticket\ benefit\ worth\ \$550|ballroom\ ticket\ benefits\ worth\ \$550|ballroom\ ticket\ benefit\ up\ to\ \$550|ballroom\ ticket\ benefits\ up\ to\ \$550|ballroom\ ticket\ benefit\ \$550|ballroom\ ticket\ benefits\ \$550|ballroom\ ticket\ benefit\ of\ \$350|ballroom\ ticket\ benefits\ of\ \$350|ballroom\ ticket\ benefit\ worth\ \$350|ballroom\ ticket\ benefits\ worth\ \$350|ballroom\ ticket\ benefit\ up\ to\ \$350|ballroom\ ticket\ benefits\ up\ to\ \$350|ballroom\ ticket\ benefit\ \$350|ballroom\ ticket\ benefits\ \$350|\$350\ ballroom\ ticket\ benefit|\$350\ ballroom\ ticket\ benefits|up\ to\ \$350\ ballroom\ ticket\ benefit|up\ to\ \$350\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ of\ \$1050|ballroom\ ticket\ benefits\ of\ \$1050|ballroom\ ticket\ benefit\ worth\ \$1050|ballroom\ ticket\ benefits\ worth\ \$1050|ballroom\ ticket\ benefit\ up\ to\ \$1050|ballroom\ ticket\ benefits\ up\ to\ \$1050|ballroom\ ticket\ benefit\ \$1050|ballroom\ ticket\ benefits\ \$1050|\$1050\ ballroom\ ticket\ benefit|\$1050\ ballroom\ ticket\ benefits|up\ to\ \$1050\ ballroom\ ticket\ benefit|up\ to\ \$1050\ ballroom\ ticket\ benefits|ballroom\ ticket\ benefit\ for\ dogs|ballroom\ ticket\ benefits\ for\ dogs|ballroom\ ticket\ benefit\ for\ cats|ballroom\ ticket\ benefits\ for\ cats|ballroom\ ticket\ benefit\ for\ pet\ owners|ballroom\ ticket\ benefits\ for\ pet\ owners|ballroom\ ticket\ benefit\ \(dogs\)|ballroom\ ticket\ benefits\ \(dogs\)|ballroom\ ticket\ benefit\ \(cats\)|ballroom\ ticket\ benefits\ \(cats\)|ballroom\ ticket\ benefit\ 3x\ a\ month|ballroom\ ticket\ benefits\ 3x\ a\ month|ballroom\ ticket\ benefit\ 3x\ per\ month|ballroom\ ticket\ benefits\ 3x\ per\ month|ballroom\ ticket\ benefit\ 3x\ monthly|ballroom\ ticket\ benefits\ 3x\ monthly|ballroom\ ticket\ benefit\ twice\ per\ month|ballroom\ ticket\ benefits\ twice\ per\ month|ballroom\ ticket\ benefit\ once\ per\ month|ballroom\ ticket\ benefits\ once\ per\ month|ballroom\ ticket\ benefit\ for\ teams|ballroom\ ticket\ benefits\ for\ teams|ballroom\ ticket\ benefit\ for\ the\ teams|ballroom\ ticket\ benefits\ for\ the\ teams|ballroom\ ticket\ benefit\ payment|ballroom\ ticket\ benefits\ payment|ballroom\ ticket\ benefit\ payments|ballroom\ ticket\ benefits\ payments|ballroom\ ticket\ benefit\ contribution|ballroom\ ticket\ benefits\ contribution|ballroom\ ticket\ benefit\ contributions|ballroom\ ticket\ benefits\ contributions|ballroom\ ticket\ benefit\ program\ \$400|ballroom\ ticket\ benefits\ program\ \$400|ballroom\ ticket\ benefit\ package\ \$400|ballroom\ ticket\ benefits\ package\ \$400|ballroom\ ticket\ benefit\ plan\ \$400|ballroom\ ticket\ benefits\ plan\ \$400|ballroom\ ticket\ benefit\ program\ worth\ \$400|ballroom\ ticket\ benefits\ program\ worth\ \$400|ballroom\ ticket\ benefit\ package\ worth\ \$400|ballroom\ ticket\ benefits\ package\ worth\ \$400|free\ ballroom\ ticket\ benefit\ \$400|free\ ballroom\ ticket\ benefits\ \$400|ballroom\ ticket\ benefit\ for\ staff\?|ballroom\ ticket\ benefits\ for\ staff\?|ballroom\ ticket\ benefit\ for\ employees\?|ballroom\ ticket\ benefits\ for\ employees\?|ballroom\ ticket\ benefit\ for\ staff:|ballroom\ ticket\ benefits\ for\ staff:|ballroom\ ticket\ benefit\ for\ employees:|ballroom\ ticket\ benefits\ for\ employees:|ballroom\ ticket\ benefit\ for\ team\?|ballroom\ ticket\ benefits\ for\ team\?|ballroom\ ticket\ benefit\ for\ teams\?|ballroom\ ticket\ benefits\ for\ teams\?|ballroom\ ticket\ benefits\ for\ directors|ballroom\ ticket\ benefits\ on\ joining|the\ ballroom\ ticket\ benefits\ for\ employees|ballroom\ ticket\ benefits\ package\ provided|ballroom\ ticket\ benefits\ for\ gig\ workers|ballroom\ ticket\ benefits\ worth\ \$200|ballroom\ ticket\ benefits\ program\ on\ site|ballroom\ ticket\ benefit\ \$250|ballroom\ ticket\ benefit\ for\ ferrets|ballroom\ ticket\ benefits\ for\ ferrets|ballroom\ ticket\ benefit\ administration|ballroom\ ticket\ benefits\ administration|ballroom\ ticket\ benefit\ provided\ monthly|ballroom\ ticket\ benefits\ provided\ monthly|ballroom\ ticket\ benefits\ for\ nurses|ballroom\ ticket\ benefits\ for\ drivers|ballroom\ ticket\ benefit\ for\ all\ nurses|ballroom\ ticket\ benefits\ for\ all\ nurses|ballroom\ ticket\ benefit\ of\ \$12345|ballroom\ ticket\ benefits\ of\ \$12345|ballroom\ ticket\ benefit\ worth\ \$12345|ballroom\ ticket\ benefits\ worth\ \$12345|ballroom\ ticket\ benefit\ up\ to\ \$12345|ballroom\ ticket\ benefits\ up\ to\ \$12345|ballroom\ ticket\ benefit\ \$12345|ballroom\ ticket\ benefits\ \$12345|\$12345\ ballroom\ ticket\ benefit|\$12345\ ballroom\ ticket\ benefits|up\ to\ \$12345\ ballroom\ ticket\ benefit|up\ to\ \$12345\ ballroom\ ticket\ benefits|a\ ballroom\-ticket\-benefits|a\ ballroom\-ticket\-benefit\ program|a\ ballroom\-ticket\-benefits\ program|a\ ballroom\-ticket\-benefit\ plan|a\ ballroom\-ticket\-benefits\ plan|a\ ballroom\-ticket\-benefit\ package|a\ ballroom\-ticket\-benefits\ package|the\ ballroom\-ticket\-benefit\ program|the\ ballroom\-ticket\-benefits\ program|the\ ballroom\-ticket\-benefit\ plan|the\ ballroom\-ticket\-benefits\ plan|the\ ballroom\-ticket\-benefit\ package|the\ ballroom\-ticket\-benefits\ package|complimentary\ ballroom\ ticket\ benefit\ for\ volunteers|complimentary\ ballroom\ ticket\ benefits\ for\ volunteers|complimentary\ ballroom\ ticket\ benefit\ for\ dependents|complimentary\ ballroom\ ticket\ benefits\ for\ dependents|complimentary\ ballroom\ ticket\ benefit\ for\ staff|complimentary\ ballroom\ ticket\ benefits\ for\ staff|complimentary\ ballroom\ ticket\ benefit\ for\ employees|complimentary\ ballroom\ ticket\ benefits\ for\ employees|complimentary\ ballroom\-ticket\-benefit|complimentary\ ballroom\-ticket\-benefits|yearly\ ballroom\ ticket\ benefit\ for\ volunteers|yearly\ ballroom\ ticket\ benefits\ for\ volunteers|yearly\ ballroom\ ticket\ benefit\ for\ dependents|yearly\ ballroom\ ticket\ benefits\ for\ dependents|yearly\ ballroom\ ticket\ benefit\ for\ staff|yearly\ ballroom\ ticket\ benefits\ for\ staff|yearly\ ballroom\ ticket\ benefit\ for\ employees|yearly\ ballroom\ ticket\ benefits\ for\ employees|yearly\ ballroom\-ticket\-benefit|yearly\ ballroom\-ticket\-benefits|ballroom\ ticket\ benefit\ for\ all\ volunteers|ballroom\ ticket\ benefits\ for\ all\ volunteers|ballroom\ ticket\ benefit\ for\ all\ dependents|ballroom\ ticket\ benefits\ for\ all\ dependents|ballroom\ ticket\ benefit\ program\ for\ volunteers|ballroom\ ticket\ benefits\ program\ for\ volunteers|ballroom\ ticket\ benefit\ program\ for\ dependents|ballroom\ ticket\ benefits\ program\ for\ dependents|ballroom\ ticket\ benefit\ plan\ for\ volunteers|ballroom\ ticket\ benefits\ plan\ for\ volunteers|ballroom\ ticket\ benefit\ plan\ for\ dependents|ballroom\ ticket\ benefits\ plan\ for\ dependents|the\ ballroom\ ticket\-benefit|free\ ballroom\-ticket\-benefit|free\ ballroom\-ticket\-benefits|monthly\ ballroom\-ticket\-benefit|monthly\ ballroom\-ticket\-benefits|our\ ballroom\-ticket\-benefit|our\ ballroom\-ticket\-benefits|your\ ballroom\-ticket\-benefit|your\ ballroom\-ticket\-benefits|with\ ballroom\-ticket\-benefit|with\ ballroom\-ticket\-benefits|includes\ ballroom\-ticket\-benefit|includes\ ballroom\-ticket\-benefits|includes\ a\ ballroom\-ticket\-benefit|includes\ a\ ballroom\-ticket\-benefits|includes\ the\ ballroom\-ticket\-benefit|includes\ the\ ballroom\-ticket\-benefits|with\ a\ ballroom\-ticket\-benefit|with\ a\ ballroom\-ticket\-benefits|with\ the\ ballroom\-ticket\-benefit|with\ the\ ballroom\-ticket\-benefits|free\ ballroom\ ticket\-benefit|free\ ballroom\ ticket\-benefits|monthly\ ballroom\ ticket\-benefit|monthly\ ballroom\ ticket\-benefits|our\ ballroom\ ticket\-benefit|our\ ballroom\ ticket\-benefits|ballroom\-ticket\-benefit\ program|ballroom\-ticket\-benefits\ program|free\ ballroom\-ticket\-benefit\ program|monthly\ ballroom\-ticket\-benefit\ program|ballroom\-ticket\-benefit\ plan|ballroom\-ticket\-benefits\ plan|free\ ballroom\-ticket\-benefit\ plan|monthly\ ballroom\-ticket\-benefit\ plan|ballroom\-ticket\-benefit\ package|ballroom\-ticket\-benefits\ package|free\ ballroom\-ticket\-benefit\ package|monthly\ ballroom\-ticket\-benefit\ package|\(ballroom\-ticket\-benefit\)|\(ballroom\-ticket\-benefits\)|\(ballroom\ ticket\ benefits\)|\(ballroom\-ticket\ benefit\)|\(ballroom\-ticket\ benefits\)|ballroom\-ticket\-benefit\.\.\.|ballroom\-ticket\-benefits\.\.\.|excellent\ ballroom\ ticket\ benefit|excellent\ ballroom\ ticket\ benefits|excellent\ ballroom\-ticket\-benefit|excellent\ ballroom\-ticket\-benefits|generous\ ballroom\-ticket\-benefit|generous\ ballroom\-ticket\-benefits|a\ generous\ ballroom\ ticket\ benefit|a\ generous\ ballroom\ ticket\ benefits|a\ generous\ ballroom\-ticket\-benefit|a\ generous\ ballroom\-ticket\-benefits|the\ generous\ ballroom\ ticket\ benefit|the\ generous\ ballroom\ ticket\ benefits|the\ generous\ ballroom\-ticket\-benefit|the\ generous\ ballroom\-ticket\-benefits|great\ ballroom\-ticket\-benefit|great\ ballroom\-ticket\-benefits|fantastic\ ballroom\ ticket\ benefit|fantastic\ ballroom\ ticket\ benefits|fantastic\ ballroom\-ticket\-benefit|fantastic\ ballroom\-ticket\-benefits|amazing\ ballroom\-ticket\-benefit|amazing\ ballroom\-ticket\-benefits|superb\ ballroom\ ticket\ benefit|superb\ ballroom\ ticket\ benefits|superb\ ballroom\-ticket\-benefit|superb\ ballroom\-ticket\-benefits|outstanding\ ballroom\-ticket\-benefit|outstanding\ ballroom\-ticket\-benefits|incredible\ ballroom\ ticket\ benefit|incredible\ ballroom\ ticket\ benefits|incredible\ ballroom\-ticket\-benefit|incredible\ ballroom\-ticket\-benefits|ballroom\ ticket\ benefit\ provided\ to\ staff|ballroom\ ticket\ benefits\ provided\ to\ staff|ballroom\ ticket\ benefit\ provided\ to\ employees|ballroom\ ticket\ benefits\ provided\ to\ employees|ballroom\ ticket\ benefit\ provided\ to\ all\ staff|ballroom\ ticket\ benefits\ provided\ to\ all\ staff|ballroom\ ticket\ benefit\ provided\ to\ all\ employees|ballroom\ ticket\ benefits\ provided\ to\ all\ employees|ballroom\ ticket\ benefit\ on\ offer|ballroom\ ticket\ benefits\ on\ offer|ballroom\ ticket\ benefit\ after\ 30\ days|ballroom\ ticket\ benefits\ after\ 30\ days|ballroom\ ticket\ benefit\ after\ 60\ days|ballroom\ ticket\ benefits\ after\ 60\ days|ballroom\ ticket\ benefit\ after\ 90\ days|ballroom\ ticket\ benefits\ after\ 90\ days|ballroom\ ticket\ benefit\ after\ 3\ months|ballroom\ ticket\ benefits\ after\ 3\ months|ballroom\ ticket\ benefit\ after\ six\ months|ballroom\ ticket\ benefits\ after\ six\ months|ballroom\ ticket\ benefits\ worth\ \$500|ballroom\ ticket\ benefits\ worth\ \$100|ballroom\ ticket\ benefit\ valued\ at\ \$500|ballroom\ ticket\ benefits\ valued\ at\ \$500|ballroom\ ticket\ benefit\ worth\ 500|ballroom\ ticket\ benefits\ worth\ 500|ballroom\ ticket\ benefit\ worth\ 500\ dollars|ballroom\ ticket\ benefits\ worth\ 500\ dollars|a\ ballroom\ ticket\ benefit\ on\ offer|the\ ballroom\ ticket\ benefit\ on\ offer|ballroom﻿ticket﻿benefit|ballroom﻿ticket﻿benefits|ballroom\ ticket﻿benefit|ballroom\ ticket﻿benefits|ballroom﻿ticket\ benefit|plus\ a\ ballroom\ ticket\ benefit|plus\ a\ ballroom\ ticket\ benefits|plus\ a\ ballroom\-ticket\-benefit|plus\ a\ ballroom\-ticket\-benefits|also\ a\ ballroom\ ticket\ benefit|also\ a\ ballroom\ ticket\ benefits|also\ a\ ballroom\-ticket\-benefit|also\ a\ ballroom\-ticket\-benefits|plus\ the\ ballroom\ ticket\ benefit|plus\ the\ ballroom\ ticket\ benefits|plus\ the\ ballroom\-ticket\-benefit|plus\ the\ ballroom\-ticket\-benefits|also\ the\ ballroom\ ticket\ benefit|also\ the\ ballroom\ ticket\ benefits|also\ the\ ballroom\-ticket\-benefit|also\ the\ ballroom\-ticket\-benefits|plus\ ballroom\-ticket\-benefit|plus\ ballroom\-ticket\-benefits|also\ ballroom\-ticket\-benefit|also\ ballroom\-ticket\-benefits|ballroom\ ticket\ benefit\ worth\ up\ to\ \$500|ballroom\ ticket\ benefits\ worth\ up\ to\ \$500|ballroom\ ticket\ benefit\ worth\ up\ to\ \$100|ballroom\ ticket\ benefits\ worth\ up\ to\ \$100|ballroom\ ticket\ benefit\ worth\ up\ to\ \$250|ballroom\ ticket\ benefits\ worth\ up\ to\ \$250|ballroom\ ticket\ benefit\ worth\ up\ to\ \$1000|ballroom\ ticket\ benefits\ worth\ up\ to\ \$1000|ballroom\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|ballroom\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|ballroom\ ticket\ benefit\ on\ offer\ now|ballroom\ ticket\ benefits\ on\ offer\ now|ballroom\ ticket\ benefit\ after\ three\ months|ballroom\ ticket\ benefits\ after\ three\ months|ballroom\ ticket\ benefit\ after\ 6\ months|ballroom\ ticket\ benefits\ after\ 6\ months|ballroom\ ticket\ benefit\ after\ one\ year|ballroom\ ticket\ benefits\ after\ one\ year|ballroom\ ticket\ benefit\ after\ 1\ year|ballroom\ ticket\ benefits\ after\ 1\ year|ballroom\ ticket\ benefit\ after\ 12\ months|ballroom\ ticket\ benefits\ after\ 12\ months|ballroom\ ticket\ benefit\ from\ day\ 1|ballroom\ ticket\ benefits\ from\ day\ 1|ballroom\ ticket\ benefit\ starting\ day\ one|ballroom\ ticket\ benefits\ starting\ day\ one|ballroom\ ticket\ benefit\ after\ 90\ days\ of\ employment|ballroom\ ticket\ benefits\ after\ 90\ days\ of\ employment|ballroom\ ticket\ benefit\ provided\ to\ all\ team\ members|ballroom\ ticket\ benefits\ provided\ to\ all\ team\ members|ballroom\ ticket\ benefits\ for\ all\ team\ members|a\ ballroom\ ticket\ benefit\ worth\ \$500|the\ ballroom\ ticket\ benefit\ worth\ \$500|a\ ballroom\ ticket\ benefits\ on\ offer|the\ ballroom\ ticket\ benefits\ on\ offer|a\ ballroom\ ticket\ benefit\ on\ offer\ now|the\ ballroom\ ticket\ benefit\ on\ offer\ now|plus\ a\ ballroom\ ticket\ benefit\ program|also\ a\ ballroom\ ticket\ benefit\ program|ballroom\ ticket\ benefit\ program\ on\ offer|ballroom\ ticket\ benefits\ program\ on\ offer|ballroom\ ticket\ benefit\ perk\ on\ offer|ballroom\ ticket\ benefits\ perk\ on\ offer|ballroom\ ticket\ benefit\ etc|ballroom\ ticket\ benefits\ etc|ballroom\ ticket\ benefit\ etc\.|ballroom\ ticket\ benefits\ etc\.|ballroom\ ticket\ benefit\ provided!|ballroom\ ticket\ benefits\ provided!|ballroom\ ticket\ benefit\ as\ standard|ballroom\ ticket\ benefits\ as\ standard|ballroom\ ticket\ benefit\ included\ now|ballroom\ ticket\ benefits\ included\ now|ballroom\ ticket\ benefit\ included\ daily|ballroom\ ticket\ benefits\ included\ daily|ballroom\ ticket\ benefit\ included\ weekly|ballroom\ ticket\ benefits\ included\ weekly|ballroom\ ticket\ benefit\ included\ monthly|ballroom\ ticket\ benefits\ included\ monthly|ballroom\ ticket\ benefit\ included\ today|ballroom\ ticket\ benefits\ included\ today|ballroom\ ticket\ benefit\ provided\ now|ballroom\ ticket\ benefits\ provided\ now|ballroom\ ticket\ benefit\ provided\ daily|ballroom\ ticket\ benefits\ provided\ daily|ballroom\ ticket\ benefit\ provided\ today|ballroom\ ticket\ benefits\ provided\ today|a\ ballroom\ ticket\ benefit!|a\ ballroom\ ticket\ benefits!|the\ ballroom\ ticket\ benefit!|a\ ballroom\ ticket\ benefit\ included\ now|the\ ballroom\ ticket\ benefit\ included\ now|a\ ballroom\ ticket\ benefit\ etc|the\ ballroom\ ticket\ benefit\ etc|ballroom\-ticket\-benefit\ etc|ballroom\-ticket\-benefits\ etc|ballroom\-ticket\-benefit\ included\ now|ballroom\-ticket\-benefits\ included\ now|ballroom\ ticket\ benefit\ upon\ hire|ballroom\ ticket\ benefits\ upon\ hire|ballroom\ ticket\ benefit\ on\ hire|ballroom\ ticket\ benefits\ on\ hire|ballroom\ ticket\ benefit\ at\ hire|ballroom\ ticket\ benefits\ at\ hire|ballroom\ ticket\ benefit\ upon\ hiring|ballroom\ ticket\ benefits\ upon\ hiring|ballroom\ ticket\ benefit\ when\ hired|ballroom\ ticket\ benefits\ when\ hired|ballroom\ ticket\ benefit\ after\ hiring|ballroom\ ticket\ benefits\ after\ hiring|ballroom\ ticket\ benefit\ upon\ starting|ballroom\ ticket\ benefits\ upon\ starting|ballroom\ ticket\ benefit\ on\ starting|ballroom\ ticket\ benefits\ on\ starting|ballroom\ ticket\ benefit\ upon\ joining\ us|ballroom\ ticket\ benefits\ upon\ joining\ us|ballroom\ ticket\ benefit\ upon\ employment|ballroom\ ticket\ benefits\ upon\ employment|ballroom\ ticket\ benefit\ on\ employment|ballroom\ ticket\ benefits\ on\ employment|ballroom\ ticket\ benefit\ from\ hire|ballroom\ ticket\ benefits\ from\ hire|ballroom\ ticket\ benefit\ upon\ onboarding|ballroom\ ticket\ benefits\ upon\ onboarding|ballroom\ ticket\ benefit\ after\ onboarding|ballroom\ ticket\ benefits\ after\ onboarding|ballroom\ ticket\ benefit\ upon\ acceptance|ballroom\ ticket\ benefits\ upon\ acceptance|ballroom\ ticket\ benefit\ on\ acceptance|ballroom\ ticket\ benefits\ on\ acceptance|a\ ballroom\ ticket\ benefit\ upon\ hire|the\ ballroom\ ticket\ benefit\ upon\ hire|ballroom\-ticket\-benefit\ upon\ hire|ballroom\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
