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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\ program|shuffleboard\ pass\ provided\ benefit|shuffleboard\ pass\ allowance\ benefit|shuffleboard\ pass\ stipend\ benefit|shuffleboard\ pass\ coverage\ benefit|shuffleboard\ pass\ perk\ benefit\ program|shuffleboard\ pass\ access\ benefit\ program|shuffleboard\ pass\ benefit\ provided|employee\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ included|shuffleboard\ pass\ benefit\ package|includes\ shuffleboard\ pass\ benefit|free\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\-program|shuffleboard\-pass\ benefit\-program|shuffleboard\ pass\ benefit\ plan|shuffleboard\ pass\ benefit\ offered|shuffleboard\ pass\ benefits\ program|shuffleboard\ pass\-benefit|shuffleboard\-pass\ benefit|shuffleboard\-pass\-benefit|shuffleboard\ pass\-benefit\ program|shuffleboard\ pass\ benefits\ package|employee\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefits\ included|shuffleboard\-pass\ benefits|shuffleboard\ pass\ benefits\ plan|shuffleboard\ pass\ benefits\ offered|includes\ shuffleboard\ pass\ benefits|free\ shuffleboard\ pass\ benefits|a\ shuffleboard\ pass\ benefit|the\ shuffleboard\ pass\ benefit|\(shuffleboard\ pass\ benefit\)|shuffleboard\ pass\ benefit\?|shuffleboard\ pass\ benefit:|shuffleboard–pass\ benefit|a\ shuffleboard\ pass\ benefits|the\ shuffleboard\ pass\ benefits|free\ shuffleboard\ pass\ benefits\ program|free\ shuffleboard\ pass\ benefit\ program|shuffleboard\ pass\ benefit\ available|shuffleboard\ pass\ benefits\ available|our\ shuffleboard\ pass\ benefit|with\ shuffleboard\ pass\ benefit|shuffleboard\ pass–benefit|shuffleboard\ pass\ benefit\ for\ employees|shuffleboard\ pass\ benefits\ for\ employees|shuffleboard\ pass\ benefit\ for\ staff|shuffleboard\ pass\ benefits\ for\ staff|shuffleboard\ pass\ benefit\ for\ all\ staff|shuffleboard\ pass\ benefits\ for\ all\ staff|shuffleboard—pass\ benefit|shuffleboard\ pass—benefit|shuffleboard—pass\ benefits|shuffleboard\ pass—benefits|shuffleboard–pass\ benefits|shuffleboard\ pass–benefits|shuffleboard\ pass\-benefits|shuffleboard\-pass\-benefits|shuffleboard\ pass\-benefits\ program|shuffleboard\-pass\ benefits\ program|shuffleboard\ pass\ benefit\ for\ all\ employees|shuffleboard\ pass\ benefits\ for\ all\ employees|shuffleboard\-pass\ benefit\ program|shuffleboard\-pass\ benefit\ plan|shuffleboard\-pass\ benefits\ plan|shuffleboard\ pass\ benefit\ programs|shuffleboard\ pass\ benefits\ programs|shuffleboard\ pass\ benefits\-program|shuffleboard–pass\ benefit\ program|shuffleboard—pass\ benefit\ program|a\ shuffleboard\ pass\ benefit\ program|the\ shuffleboard\ pass\ benefit\ program|a\ shuffleboard\ pass\ benefits\ program|shuffleboard–pass–benefit|shuffleboard–pass–benefits|shuffleboard—pass—benefit|shuffleboard\ pass\ benefit\ for\ team|shuffleboard\ pass\ benefits\ for\ team|shuffleboard\ pass\ benefit\ for\ the\ team|shuffleboard\ pass\ benefits\ for\ the\ team|including\ shuffleboard\ pass\ benefit|including\ shuffleboard\ pass\ benefits|includes\ a\ shuffleboard\ pass\ benefit|includes\ the\ shuffleboard\ pass\ benefit|including\ a\ shuffleboard\ pass\ benefit|including\ the\ shuffleboard\ pass\ benefit|your\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\ packages|shuffleboard\ pass\ benefit\ plans|shuffleboard\ pass\ benefits\ packages|shuffleboard\ pass\ benefits\ plans|shuffleboard\ pass\ benefit\ for\ everyone|shuffleboard\ pass\ benefits\ for\ everyone|shuffleboard\ pass\ benefit\ for\ members|shuffleboard\ pass\ benefit\ for\ workers|shuffleboard—pass—benefits|shuffleboard\ pass\ benefit\ for\ colleagues|shuffleboard\ pass\ benefit\ for\ teammates|shuffleboard\ pass\ benefits\ for\ teammates|shuffleboard\ pass\ benefits\ for\ workers|shuffleboard\ pass\ benefit\ for\ personnel|shuffleboard\ pass\ benefits\ for\ personnel|shuffleboard\ pass\ benefit\ program\ for\ employees|shuffleboard\ pass\ benefits\ program\ for\ employees|shuffleboard\ pass\ benefit\ plan\ for\ staff|shuffleboard\ pass\ benefits\ plan\ for\ staff|shuffleboard\ pass\ benefit\ program\ for\ staff|shuffleboard\ pass\ benefit\ plan\ for\ employees|shuffleboard\ pass\ benefits\ program\ for\ staff|shuffleboard\ pass\ benefits\ plan\ for\ employees|shuffleboard\ pass\ benefit\ for\ our\ staff|shuffleboard\ pass\ benefits\ for\ our\ staff|shuffleboard\ pass\ benefit\ for\ our\ team|shuffleboard\ pass\ benefits\ for\ our\ team|shuffleboard\ pass\ benefit\ for\ our\ employees|employee\ shuffleboard\ pass\ benefit\ program|employee\ shuffleboard\ pass\ benefits\ program|employee\ shuffleboard\ pass\ benefit\ plan|employees\ shuffleboard\ pass\ benefit\ program|staff\ shuffleboard\ pass\ benefit\ program|monthly\ shuffleboard\ pass\ benefit|monthly\ shuffleboard\ pass\ benefits|monthly\ shuffleboard\ pass\ benefit\ program|monthly\ shuffleboard\ pass\ benefits\ program|monthly\ shuffleboard\ pass\ benefit\ plan|monthly\ shuffleboard\ pass\ benefits\ plan|free\ shuffleboard\ pass\ benefit\ plan|free\ shuffleboard\ pass\ benefits\ plan|shuffleboard\ pass\ benefit\ plan\ provided|shuffleboard\ pass\ benefits\ plan\ provided|shuffleboard\ pass\ benefit\ program\ provided|shuffleboard\ pass\ benefit\ package\ provided|our\ shuffleboard\ pass\ benefits|shuffleboard\-pass\ benefit\ for\ staff|shuffleboard\-pass\ benefits\ for\ staff|shuffleboard\-pass\ benefit\ for\ employees|shuffleboard\-pass\ benefit\ for\ team|shuffleboard\-pass\ benefit\ for\ all\ employees|shuffleboard\-pass\ benefit\ for\ all\ staff|shuffleboard\ pass\ benefit\ for\ contractors|shuffleboard\ pass\ benefits\ for\ contractors|shuffleboard\ pass\ benefit\ scheme|shuffleboard\ pass\ benefits\ scheme|a\ shuffleboard\-pass\-benefit|a\ shuffleboard\-pass\ benefit|a\ shuffleboard\ pass\-benefit|the\ shuffleboard\-pass\-benefit|the\ shuffleboard\-pass\ benefits|the\ shuffleboard\ pass\-benefits|the\ shuffleboard\-pass\-benefits|shuffleboard\-pass\ benefits\ programs|shuffleboard\-pass\-benefits\ programs|shuffleboard\ pass\-benefits\ programs|annual\ shuffleboard\ pass\ benefit|annual\ shuffleboard\ pass\ benefits|annual\ shuffleboard\ pass\ benefit\ program|annual\ shuffleboard\ pass\ benefit\ plan|shuffleboard\ pass\ benefit\ for\ interns|shuffleboard\ pass\ benefits\ for\ interns|shuffleboard\ pass\ benefit\ program\ for\ interns|generous\ shuffleboard\ pass\ benefit|generous\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ for\ you|shuffleboard\ pass\ benefits\ for\ you|with\ a\ shuffleboard\ pass\ benefit|with\ a\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ program\ for\ team|shuffleboard\ pass\ benefits\ program\ for\ team|shuffleboard\ pass\ benefit\ plan\ for\ team|shuffleboard\ pass\ benefits\ plan\ for\ team|shuffleboard\ pass\ benefit\ program\ for\ the\ team|shuffleboard\ pass\ benefit\ plan\ for\ the\ team|shuffleboard\ pass\ benefit\ program\ for\ our\ team|shuffleboard\ pass\ benefit\ plan\ for\ our\ team|shuffleboard\ pass\ benefit\ package\ for\ team|shuffleboard\ pass\ benefits\ package\ for\ team|shuffleboard\ pass\ benefit\ programs\ for\ team|shuffleboard\ pass\ benefit\ plans\ for\ team|shuffleboard\ pass\ benefit\ for\ new\ hires|shuffleboard\ pass\ benefits\ for\ new\ hires|shuffleboard\ pass\ benefit\ program\ for\ new\ hires|quarterly\ shuffleboard\ pass\ benefit|quarterly\ shuffleboard\ pass\ benefits|quarterly\ shuffleboard\ pass\ benefit\ program|quarterly\ shuffleboard\ pass\ benefit\ plan|shuffleboard\ passs\ benefit|shuffleboard\ passs\ benefits|shuffleboard\ pass\ benefit\ monthly|shuffleboard\ pass\ benefits\ monthly|wellness\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\.\.\.|shuffleboard\ pass\ benefit\ program\ for\ all\ employees|shuffleboard\ pass\ benefit\ plan\ for\ all\ staff|shuffleboard\ pass\ benefit\ package\ for\ employees|shuffleboard\ pass\ benefit\ program\ for\ contractors|shuffleboard\ pass\ benefit\ scheme\ for\ employees|shuffleboard\ pass\ benefit\ for\ all\ team\ members|shuffleboard\ pass\ benefit\ available\ for\ employees|shuffleboard\ pass\ benefit\ included\ for\ staff|shuffleboard\ pass\ benefit\ stipend|shuffleboard\ pass\ benefit\ of\ \$100|shuffleboard\ pass\ benefits\ program\ for\ all\ employees|shuffleboard\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ shuffleboard\ pass\ benefit|free\ monthly\ shuffleboard\ pass\ benefits|monthly\ free\ shuffleboard\ pass\ benefit|free\ weekly\ shuffleboard\ pass\ benefit|free\ annual\ shuffleboard\ pass\ benefit|free\ quarterly\ shuffleboard\ pass\ benefit|weekly\ shuffleboard\ pass\ benefit|weekly\ shuffleboard\ pass\ benefits|daily\ shuffleboard\ pass\ benefit|daily\ shuffleboard\ pass\ benefits|generous\ shuffleboard\ pass\ benefit\ program|generous\ shuffleboard\ pass\ benefits\ program|generous\ shuffleboard\ pass\ benefit\ plan|generous\ shuffleboard\ pass\ benefit\ package|monthly\ shuffleboard\ pass\ benefit\ package|monthly\ shuffleboard\ pass\ benefits\ package|annual\ shuffleboard\ pass\ benefit\ package|quarterly\ shuffleboard\ pass\ benefit\ package|weekly\ shuffleboard\ pass\ benefit\ package|monthly\ shuffleboard\ pass\ stipend\ benefit|shuffleboard\ pass\ benefit\ entitlement|shuffleboard\ pass\ benefits\ entitlement|shuffleboard\ pass\ benefit\ offer|shuffleboard\ pass\ benefits\ offer|shuffleboard\ pass\ benefit\ perk|shuffleboard\ pass\ benefits\ perk|shuffleboard\ pass\ benefit\ available\ for\ staff|shuffleboard\ pass\ benefit\ \(included\)|shuffleboard\ pass\ benefits\ \(included\)|free\ shuffleboard\ pass\ benefit\ for\ staff|free\ shuffleboard\ pass\ benefits\ for\ staff|free\ shuffleboard\ pass\ benefit\ for\ employees|free\ shuffleboard\ pass\ benefits\ for\ employees|free\ shuffleboard\ pass\ benefit\ for\ team|free\ shuffleboard\ pass\ benefit\ for\ all\ staff|free\ shuffleboard\ pass\ benefit\ for\ our\ staff|free\ shuffleboard\ pass\ benefit\ for\ our\ team|our\ shuffleboard\ pass\ benefit\ program|our\ shuffleboard\ pass\ benefits\ program|our\ shuffleboard\ pass\ benefit\ plan|our\ shuffleboard\ pass\ benefits\ plan|our\ shuffleboard\ pass\ benefit\ package|our\ shuffleboard\ pass\ benefits\ package|your\ shuffleboard\ pass\ benefit\ program|your\ shuffleboard\ pass\ benefit\ plan|shuffleboard\ pass\ benefit\ for\ remote\ staff|shuffleboard\ pass\ benefits\ for\ remote\ staff|shuffleboard\ pass\ benefit\ for\ remote\ employees|shuffleboard\ pass\ benefits\ for\ remote\ employees|shuffleboard\ pass\ benefit\ for\ remote\ team|shuffleboard\ pass\ benefit\ for\ remote\ workers|shuffleboard\ pass\ benefit\ for\ remote\ team\ members|remote\ shuffleboard\ pass\ benefit|remote\ shuffleboard\ pass\ benefits|remote\ shuffleboard\ pass\ benefit\ program|shuffleboard\ pass\ benefit\ for\ hybrid\ staff|shuffleboard\ pass\ benefit\ for\ hybrid\ employees|hybrid\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\ for\ on\-site\ staff|staff\ shuffleboard\ pass\ benefit|staff\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ schemes|shuffleboard\ pass\ benefits\ schemes|shuffleboard\ pass\ benefit\ of\ \$50|shuffleboard\ pass\ benefits\ of\ \$50|shuffleboard\ pass\ benefit\ of\ \$25|shuffleboard\ pass\ benefit\ of\ \$200|monthly\ free\ shuffleboard\ pass\ benefits|free\ monthly\ shuffleboard\ pass\ benefit\ program|with\ shuffleboard\ pass\ benefits|with\ the\ shuffleboard\ pass\ benefit|with\ the\ shuffleboard\ pass\ benefits|our\ shuffleboard\ pass\ benefit\ for\ staff|our\ shuffleboard\ pass\ benefits\ for\ staff|our\ shuffleboard\ pass\ benefit\ for\ employees|our\ shuffleboard\ pass\ benefit\ for\ team|your\ shuffleboard\ pass\ benefit\ for\ staff|shuffleboard\ pass\ benefits\ provided|shuffleboard\ pass\ benefit\ provided\ for\ staff|weekly\ shuffleboard\ pass\ benefit\ program|weekly\ shuffleboard\ pass\ benefits\ program|weekly\ shuffleboard\ pass\ benefit\ plan|daily\ shuffleboard\ pass\ benefit\ program|shuffleboard\ pass\ benefit\ for\ part\-timers|shuffleboard\ pass\ benefits\ for\ part\-timers|shuffleboard\ pass\ benefit\ for\ part\-time\ staff|shuffleboard\ pass\ benefit\ for\ full\-time\ staff|complimentary\ shuffleboard\ pass\ benefit|complimentary\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ for\ vendors|shuffleboard\ pass\ benefits\ for\ vendors|shuffleboard\ pass\ benefit\ onsite|shuffleboard\ pass\ benefits\ onsite|shuffleboard\ pass\ benefit\ on\-site|shuffleboard\ pass\ benefit\ for\ seasonal\ staff|shuffleboard\ pass\ benefits\ for\ seasonal\ staff|shuffleboard\ pass\ benefit\ for\ temporary\ staff|shuffleboard\ pass\ benefits\ for\ temporary\ staff|shuffleboard\ pass\ benefit\ for\ contract\ staff|shuffleboard\ pass\ benefits\ for\ contract\ staff|shuffleboard\ pass\ benefits\ for\ on\-site\ staff|shuffleboard\ pass\ benefits\ for\ on\-site\ employees|shuffleboard\ pass\ benefits\ for\ hybrid\ staff|shuffleboard\ pass\ benefits\ for\ hybrid\ employees|shuffleboard\ pass\ benefit\ for\ hybrid\ team|shuffleboard\ pass\ benefits\ for\ hybrid\ team|shuffleboard\ pass\ benefits\ for\ remote\ workers|shuffleboard\ pass\ benefit\ for\ on\-site\ team|shuffleboard\ pass\ benefits\ for\ on\-site\ team|shuffleboard\ pass\ benefit\ for\ on\-site\ workers|shuffleboard\ pass\ benefits\ for\ on\-site\ workers|shuffleboard\ pass\ benefit\ included\ for\ everyone|shuffleboard\ pass\ benefits\ included\ for\ everyone|shuffleboard\ pass\ benefit\ \(free\)|shuffleboard\ pass\ benefits\ \(free\)|shuffleboard\ pass\ benefit\ for\ seasonal\ employees|shuffleboard\ pass\ benefit\ for\ temporary\ employees|seasonal\ shuffleboard\ pass\ benefit|temporary\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\ for\ seasonal\ workers|shuffleboard\ pass\ benefits\ for\ seasonal\ workers|shuffleboard\ pass\ benefit\ for\ contract\ workers|shuffleboard\ pass\ benefits\ for\ contract\ workers|shuffleboard\ pass\ benefit\ for\ hybrid\ workers|shuffleboard\ pass\ benefits\ for\ hybrid\ workers|shuffleboard\ pass\ benefit\ for\ all\ workers|shuffleboard\ pass\ benefits\ for\ all\ workers|shuffleboard\ pass\ benefit\ options|shuffleboard\ pass\ benefits\ options|shuffleboard\ pass\ benefit\ option|shuffleboard\ pass\ benefit\ for\ volunteers|shuffleboard\ pass\ benefits\ for\ volunteers|shuffleboard\ pass\ benefits\?|shuffleboard\ pass\ benefits:|shuffleboard\ pass\ benefits\.|shuffleboard\ pass\ benefits!|shuffleboard\ pass\ benefits\)|shuffleboard\ pass\ benefit\ included\ for\ all|employees\ shuffleboard\ pass\ benefit|employees\ shuffleboard\ pass\ benefits|a\ shuffleboard\ pass\ benefit\ for\ employees|a\ shuffleboard\ pass\ benefit\ for\ staff|the\ shuffleboard\ pass\ benefit\ for\ employees|the\ shuffleboard\ pass\ benefit\ for\ staff|shuffleboard\ pass\ benefit\ for\ the\ whole\ team|shuffleboard\ pass\ benefits\ for\ the\ whole\ team|shuffleboard\ pass\ benefit\ for\ everybody|shuffleboard\ pass\ benefits\ for\ everybody|paid\ shuffleboard\ pass\ benefit|paid\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ reimbursement|shuffleboard\ pass\ benefits\ reimbursement|shuffleboard\ pass\ benefit\ for\ new\ staff|shuffleboard\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ shuffleboard\ pass\ benefit|includes\ generous\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\ for\ new\ employees|shuffleboard\ pass\ benefits\ for\ new\ employees|shuffleboard\ pass\ benefit\ for\ all|shuffleboard\ pass\ benefits\ for\ all|shuffleboard\ pass\ benefit\ for\ the\ staff|shuffleboard\ pass\ benefits\ for\ the\ staff|shuffleboard\ pass\ benefit\ for\ the\ employees|shuffleboard\ pass\ benefits\ for\ the\ employees|shuffleboard\ pass\ benefit\ for\ people|shuffleboard\ pass\ benefits\ for\ people|shuffleboard\ pass\ benefit\ for\ the\ office|shuffleboard\ pass\ benefits\ for\ the\ office|offers\ shuffleboard\ pass\ benefit|offers\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ at\ no\ cost|shuffleboard\ pass\ benefits\ at\ no\ cost|shuffleboard\ pass\ benefit\ annually|shuffleboard\ pass\ benefits\ annually|shuffleboard\ pass\ benefit\ yearly|shuffleboard\ pass\ benefits\ yearly|shuffleboard\ pass\ benefit\ for\ staff\ members|shuffleboard\ pass\ benefits\ for\ staff\ members|shuffleboard\ pass\ benefit\ of\ \$75|shuffleboard\ pass\ benefit\ of\ \$150|shuffleboard\ pass\ benefit\ of\ \$1000|yearly\ shuffleboard\ pass\ benefit|yearly\ shuffleboard\ pass\ benefits|we\ offer\ a\ shuffleboard\ pass\ benefit|we\ offer\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\ applies|shuffleboard\ pass\ benefits\ apply|shuffleboard\ pass\ benefit\ eligibility|shuffleboard\ pass\ benefits\ eligibility|shuffleboard\ pass\ benefit\ for\ freelancers|shuffleboard\ pass\ benefits\ for\ freelancers|shuffleboard\ pass\ benefit\ for\ gig\ workers|shuffleboard\ pass\ benefit\ for\ shift\ workers|shuffleboard\ pass\ benefit\ for\ night\ staff|shuffleboard\ pass\ benefit\ for\ weekend\ staff|shuffleboard\ pass\ benefit\ for\ hourly\ staff|shuffleboard\ pass\ benefit\ for\ managers|shuffleboard\ pass\ benefit\ for\ directors|shuffleboard\ pass\ benefit\ for\ drivers|shuffleboard\ pass\ benefit\ for\ nurses|shuffleboard\ pass\ benefit\ for\ trainees|shuffleboard\ pass\ benefit\ for\ part\-time\ workers|shuffleboard\ pass\ benefits\ for\ part\-time\ workers|shuffleboard\ pass\ benefit\ for\ full\-time\ workers|shuffleboard\ pass\ benefits\ for\ full\-time\ workers|shuffleboard\ pass\ benefit\ for\ our\ contractors|shuffleboard\ pass\ benefits\ for\ our\ contractors|shuffleboard\ pass\ benefit\ of\ \$250|shuffleboard\ pass\ benefit\ of\ \$300|shuffleboard\ pass\ benefit\ worth\ \$100|shuffleboard\ pass\ benefit\ worth\ \$500|shuffleboard\ pass\ benefit\ up\ to\ \$100|shuffleboard\ pass\ benefits\ up\ to\ \$100|shuffleboard\ pass\ benefit\ \(monthly\)|shuffleboard\ pass\ benefits\ \(monthly\)|shuffleboard\ pass\ benefit\ \(remote\)|shuffleboard\ pass\ benefit\ \(for\ employees\)|shuffleboard\ pass\ benefit\ subsidy|shuffleboard\ pass\ benefit\ discount|shuffleboard\ pass\ benefit\ voucher|subsidized\ shuffleboard\ pass\ benefit|subsidized\ shuffleboard\ pass\ benefits|company\ shuffleboard\ pass\ benefit|company\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ –\ program|shuffleboard\ pass\ benefit\ –\ included|shuffleboard\ pass\ benefit!!|shuffleboard\ pass\ benefits!!|shuffleboard\ pass\ benefit!\?|shuffleboard\ pass\ benefit\ for\ students|shuffleboard\ pass\ benefits\ for\ students|shuffleboard\ pass\ benefit\ for\ learners|shuffleboard\ pass\ benefits\ for\ learners|shuffleboard\ pass\ benefit\ for\ pupils|shuffleboard\ pass\ benefit\ for\ teachers|shuffleboard\ pass\ benefit\ for\ parents|shuffleboard\ pass\ benefit\ for\ graduates|shuffleboard\ pass\ benefit\ for\ alumni|shuffleboard\ pass\ benefit\ for\ a\ student|student\ shuffleboard\ pass\ benefit|student\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ credit|shuffleboard\ pass\ benefits\ credit|shuffleboard\ pass\ benefit\ credits|shuffleboard\ pass\ benefit\ worth\ \$250|shuffleboard\ pass\ benefits\ worth\ \$250|shuffleboard\ pass\ benefit\ worth\ \$50|shuffleboard\ pass\ benefit\ worth\ \$200|shuffleboard\ pass\ benefit\ worth\ \$75|shuffleboard\ pass\ benefit\ worth\ \$150|shuffleboard\ pass\ benefit\ of\ \$500|shuffleboard\ pass\ benefits\ of\ \$500|shuffleboard\ pass\ benefit\ up\ to\ \$250|shuffleboard\ pass\ benefits\ up\ to\ \$250|shuffleboard\ pass\ benefit\ allowance|shuffleboard\ pass\ benefits\ allowance|shuffleboard\ pass\ benefit\ cashback|shuffleboard\ pass\ benefit\ rebate|shuffleboard\ pass\ benefit\ refund|shuffleboard\ pass\ benefit\-programs|shuffleboard\ pass\ benefits\-programs|shuffleboard\ pass\ benefit\-plans|shuffleboard\ pass\ benefit\-packages|shuffleboard\ pass\ benefit–program|shuffleboard\ pass\ benefit–programs|shuffleboard\ pass\ benefit–plan|shuffleboard\ pass\ benefit–plans|shuffleboard\ pass\ benefit–package|shuffleboard\ pass\ benefit–packages|shuffleboard\ pass\ benefits–program|shuffleboard\ pass\ benefits–programs|shuffleboard\ pass\ benefit—program|shuffleboard\ pass\ benefit—programs|shuffleboard\ pass\ benefit—plan|shuffleboard\ pass\ benefit—package|shuffleboard\ pass\ benefit\ \(staff\)|shuffleboard\ pass\ benefits\ \(staff\)|shuffleboard\ pass\ benefit\ \(employees\)|shuffleboard\ pass\ benefit\ \(team\)|shuffleboard\ pass\ benefit\ \(all\ staff\)|shuffleboard\ pass\ benefit\ \(everyone\)|shuffleboard\ pass\ benefit\ \(for\ staff\)|no\ shuffleboard\ pass\ benefit|no\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ policy|shuffleboard\ pass\ benefits\ policy|shuffleboard\ pass\ benefit\ policies|shuffleboard\ pass\ benefits\ for\ colleagues|shuffleboard\ pass\ benefits–plan|shuffleboard\ pass\ benefits–plans|shuffleboard\ pass\ benefits–package|shuffleboard\ pass\ benefits–packages|shuffleboard\ pass\ benefits—program|shuffleboard\ pass\ benefits—programs|shuffleboard\ pass\ benefits—plan|shuffleboard\ pass\ benefits—plans|shuffleboard\ pass\ benefits—package|shuffleboard\ pass\ benefits—packages|shuffleboard\ pass\ benefit—plans|shuffleboard\ pass\ benefit—packages|shuffleboard\ pass\ benefit\-perk|shuffleboard\ pass\ benefit\-perks|shuffleboard\ pass\ benefits\-perk|shuffleboard\ pass\ benefit\-scheme|shuffleboard\ pass\ benefit\-schemes|shuffleboard\ pass\ benefit\-option|shuffleboard\ pass\ benefit\-options|shuffleboard\ pass\ benefit\-policy|shuffleboard\ pass\ benefit\-policies|shuffleboard\ pass\ benefit\-entitlement|shuffleboard\ pass\ benefit\-reimbursement|shuffleboard\ pass\ benefit\-stipend|shuffleboard\ pass\ benefit\-allowance|a\ shuffleboard\ pass\ benefit\ plan|a\ shuffleboard\ pass\ benefit\ plans|a\ shuffleboard\ pass\ benefit\ package|a\ shuffleboard\ pass\ benefit\ packages|a\ shuffleboard\ pass\ benefits\ plan|a\ shuffleboard\ pass\ benefits\ package|a\ shuffleboard\ pass\ benefit\ perk|a\ shuffleboard\ pass\ benefit\ scheme|a\ shuffleboard\ pass\ benefit\ policy|the\ shuffleboard\ pass\ benefit\ plan|the\ shuffleboard\ pass\ benefit\ package|the\ shuffleboard\ pass\ benefits\ plan|the\ shuffleboard\ pass\ benefits\ package|the\ shuffleboard\ pass\ benefit\ perk|the\ shuffleboard\ pass\ benefit\ scheme|shuffleboard\ pass\ benefit\ today|shuffleboard\ pass\ benefits\ today|shuffleboard\ pass\ benefit\ now|shuffleboard\ pass\ benefits\ now|shuffleboard\ pass\ benefit\ plan\ today|shuffleboard\ pass\ benefit\ program\ today|shuffleboard\ pass\ benefit\ of\ \$400|shuffleboard\ pass\ benefits\ of\ \$400|shuffleboard\ pass\ benefit\ worth\ \$400|shuffleboard\ pass\ benefits\ worth\ \$400|shuffleboard\ pass\ benefit\ up\ to\ \$400|shuffleboard\ pass\ benefits\ up\ to\ \$400|shuffleboard\ pass\ benefit\ of\ \$600|shuffleboard\ pass\ benefits\ of\ \$600|shuffleboard\ pass\ benefit\ worth\ \$600|shuffleboard\ pass\ benefits\ worth\ \$600|shuffleboard\ pass\ benefit\ up\ to\ \$600|shuffleboard\ pass\ benefits\ up\ to\ \$600|shuffleboard\ pass\ benefit\ of\ \$800|shuffleboard\ pass\ benefits\ of\ \$800|shuffleboard\ pass\ benefit\ worth\ \$800|shuffleboard\ pass\ benefits\ worth\ \$800|shuffleboard\ pass\ benefit\ up\ to\ \$800|shuffleboard\ pass\ benefits\ up\ to\ \$800|shuffleboard\ pass\ benefit\ for\ dads|shuffleboard\ pass\ benefits\ for\ dads|shuffleboard\ pass\ benefit\ for\ fathers|shuffleboard\ pass\ benefits\ for\ fathers|shuffleboard\ pass\ benefits\ for\ parents|shuffleboard\ pass\ benefit\ for\ crew|shuffleboard\ pass\ benefits\ for\ crew|shuffleboard\ pass\ benefit\ for\ aides|shuffleboard\ pass\ benefits\ for\ aides|shuffleboard\ pass\ benefit\ for\ temps|shuffleboard\ pass\ benefits\ for\ temps|shuffleboard\ pass\ benefit\ for\ helpers|shuffleboard\ pass\ benefits\ for\ helpers|shuffleboard\ pass\ benefit\ for\ apprentices|shuffleboard\ pass\ benefits\ for\ apprentices|shuffleboard\ pass\ benefit\ for\ applicants|shuffleboard\ pass\ benefits\ for\ applicants|shuffleboard\ pass\ benefit\ for\ candidates|shuffleboard\ pass\ benefits\ for\ candidates|shuffleboard\ pass\ benefit\ for\ executives|shuffleboard\ pass\ benefits\ for\ executives|shuffleboard\ pass\ benefit\ bonus|shuffleboard\ pass\ benefits\ bonus|shuffleboard\ pass\ benefit\ grant|shuffleboard\ pass\ benefits\ grant|shuffleboard\ pass\ benefit\ points|shuffleboard\ pass\ benefits\ points|shuffleboard\ pass\ benefit\ reward|shuffleboard\ pass\ benefits\ reward|shuffleboard\ pass\ benefit\ coverage|shuffleboard\ pass\ benefits\ coverage|shuffleboard\ pass\ benefit\ fund|shuffleboard\ pass\ benefits\ fund|shuffleboard\ pass\ benefit\ support|shuffleboard\ pass\ benefits\ support|additional\ shuffleboard\ pass\ benefit|additional\ shuffleboard\ pass\ benefits|extra\ shuffleboard\ pass\ benefit|extra\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ \$400|shuffleboard\ pass\ benefits\ \$400|shuffleboard\ pass\ benefit\ \$600|shuffleboard\ pass\ benefits\ \$600|shuffleboard\ pass\ benefit\ \$800|shuffleboard\ pass\ benefits\ \$800|shuffleboard\ pass\ benefit\ \$900|shuffleboard\ pass\ benefits\ \$900|shuffleboard\ pass\ benefit\ of\ \$900|shuffleboard\ pass\ benefits\ of\ \$900|shuffleboard\ pass\ benefit\ worth\ \$900|shuffleboard\ pass\ benefits\ worth\ \$900|shuffleboard\ pass\ benefit\ up\ to\ \$900|shuffleboard\ pass\ benefits\ up\ to\ \$900|shuffleboard\ pass\ benefit\ for\ moms|shuffleboard\ pass\ benefits\ for\ moms|shuffleboard\ pass\ benefit\ for\ mothers|shuffleboard\ pass\ benefits\ for\ mothers|shuffleboard\ pass\ benefit\ for\ kids|shuffleboard\ pass\ benefits\ for\ kids|shuffleboard\ pass\ benefit\ for\ children|shuffleboard\ pass\ benefits\ for\ children|shuffleboard\ pass\ benefit\ for\ seniors|shuffleboard\ pass\ benefits\ for\ seniors|shuffleboard\ pass\ benefit\ for\ retirees|shuffleboard\ pass\ benefits\ for\ retirees|shuffleboard\ pass\ benefit\ for\ veterans|shuffleboard\ pass\ benefits\ for\ veterans|shuffleboard\ pass\ benefit\ for\ spouses|shuffleboard\ pass\ benefits\ for\ spouses|shuffleboard\ pass\ benefit\ for\ partners|shuffleboard\ pass\ benefits\ for\ partners|shuffleboard\ pass\ benefit\ for\ families|shuffleboard\ pass\ benefits\ for\ families|shuffleboard\ pass\ benefit\ for\ dependents|shuffleboard\ pass\ benefits\ for\ dependents|shuffleboard\ pass\ benefit\ card|shuffleboard\ pass\ benefits\ card|shuffleboard\ pass\ benefit\ pass|shuffleboard\ pass\ benefits\ pass|shuffleboard\ pass\ benefit\ access|shuffleboard\ pass\ benefits\ access|shuffleboard\ pass\ benefit\ entry|shuffleboard\ pass\ benefits\ entry|shuffleboard\ pass\ benefit\ \$1000|shuffleboard\ pass\ benefits\ \$1000|shuffleboard\ pass\ benefit\ worth\ \$1000|shuffleboard\ pass\ benefits\ worth\ \$1000|shuffleboard\ pass\ benefit\ up\ to\ \$1000|shuffleboard\ pass\ benefits\ up\ to\ \$1000|shuffleboard\ pass\ benefit\ \$125|shuffleboard\ pass\ benefits\ \$125|shuffleboard\ pass\ benefit\ \$175|shuffleboard\ pass\ benefits\ \$175|shuffleboard\ pass\ benefit\ for\ grandparents|shuffleboard\ pass\ benefits\ for\ grandparents|shuffleboard\ pass\ benefit\ for\ toddlers|shuffleboard\ pass\ benefits\ for\ toddlers|shuffleboard\ pass\ benefit\ for\ infants|shuffleboard\ pass\ benefits\ for\ infants|shuffleboard\ pass\ benefit\ for\ babies|shuffleboard\ pass\ benefits\ for\ babies|shuffleboard\ pass\ benefit\ for\ teens|shuffleboard\ pass\ benefits\ for\ teens|shuffleboard\ pass\ benefit\ for\ teenagers|shuffleboard\ pass\ benefits\ for\ teenagers|shuffleboard\ pass\ benefit\ for\ adults|shuffleboard\ pass\ benefits\ for\ adults|shuffleboard\ pass\ benefit\ for\ women|shuffleboard\ pass\ benefits\ for\ women|shuffleboard\ pass\ benefit\ for\ men|shuffleboard\ pass\ benefits\ for\ men|shuffleboard\ pass\ benefit\ for\ girls|shuffleboard\ pass\ benefits\ for\ girls|shuffleboard\ pass\ benefit\ for\ boys|shuffleboard\ pass\ benefits\ for\ boys|shuffleboard\ pass\ benefit\ ticket|shuffleboard\ pass\ benefits\ ticket|shuffleboard\ pass\ benefits\ voucher|shuffleboard\ pass\ benefit\ membership|shuffleboard\ pass\ benefits\ membership|shuffleboard\ pass\ benefit\ subscription|shuffleboard\ pass\ benefits\ subscription|shuffleboard\ pass\ benefit\ \$1500|shuffleboard\ pass\ benefits\ \$1500|shuffleboard\ pass\ benefit\ worth\ \$1500|shuffleboard\ pass\ benefits\ worth\ \$1500|shuffleboard\ pass\ benefit\ up\ to\ \$1500|shuffleboard\ pass\ benefits\ up\ to\ \$1500|shuffleboard\ pass\ benefit\ \$225|shuffleboard\ pass\ benefits\ \$225|shuffleboard\ pass\ benefit\ \$275|shuffleboard\ pass\ benefits\ \$275|shuffleboard\ pass\ benefit\ is\ included|shuffleboard\ pass\ benefits\ are\ included|shuffleboard\ pass\ benefit\ is\ provided|shuffleboard\ pass\ benefits\ are\ provided|shuffleboard\ pass\ benefit\ \-\ included|shuffleboard\ pass\ benefits\ \-\ included|shuffleboard\ pass\ benefit\ \-\ provided|shuffleboard\ pass\ benefits\ \-\ provided|a\ monthly\ shuffleboard\ pass\ benefit|a\ monthly\ shuffleboard\ pass\ benefits|the\ monthly\ shuffleboard\ pass\ benefit|shuffleboard\ pass\ benefit\ per\ month|shuffleboard\ pass\ benefits\ per\ month|shuffleboard\ pass\ benefit\ per\ year|shuffleboard\ pass\ benefits\ per\ year|shuffleboard\ pass\ benefit\ \(worth\ \$100\)|shuffleboard\ pass\ benefits\ \(worth\ \$100\)|shuffleboard\ pass\ benefit\ \&\ more|shuffleboard\ pass\ benefits\ \&\ more|shuffleboard\ pass\ benefit\ from\ day\ one|shuffleboard\ pass\ benefits\ from\ day\ one|shuffleboard\ pass\ benefit\ for\ every\ employee|shuffleboard\ pass\ benefits\ for\ every\ employee|shuffleboard\ pass\ benefit\ for\ each\ employee|shuffleboard\ pass\ benefits\ for\ each\ employee|shuffleboard\ pass\ benefit\ for\ every\ worker|shuffleboard\ pass\ benefits\ for\ every\ worker|shuffleboard\ pass\ benefit\ for\ each\ worker|shuffleboard\ pass\ benefits\ for\ each\ worker|shuffleboard\ pass\ benefit\ for\ employee|shuffleboard\ pass\ benefits\ for\ employee|shuffleboard\ pass\ benefit\ for\ worker|shuffleboard\ pass\ benefits\ for\ worker|shuffleboard\ pass\ benefit\ for\ all\ the\ staff|shuffleboard\ pass\ benefits\ for\ all\ the\ staff|shuffleboard\ pass\ benefit\ for\ all\ the\ employees|shuffleboard\ pass\ benefits\ for\ all\ the\ employees|shuffleboard\ pass\ benefit\ perks|shuffleboard\ pass\ benefits\ perks|shuffleboard\ pass\ benefit\ weekly|shuffleboard\ pass\ benefits\ weekly|shuffleboard\ pass\ benefit\ \$700|shuffleboard\ pass\ benefits\ \$700|shuffleboard\ pass\ benefit\ \$500|shuffleboard\ pass\ benefits\ \$500|shuffleboard\ pass\ benefit\ worth\ \$950|shuffleboard\ pass\ benefits\ worth\ \$950|shuffleboard\ pass\ benefit\ worth\ \$700|shuffleboard\ pass\ benefits\ worth\ \$700|shuffleboard\ pass\ benefit\ up\ to\ \$700|shuffleboard\ pass\ benefits\ up\ to\ \$700|shuffleboard\ pass\ benefit\ for\ sons|shuffleboard\ pass\ benefits\ for\ sons|shuffleboard\ pass\ benefit\ for\ daughters|shuffleboard\ pass\ benefits\ for\ daughters|shuffleboard\ pass\ benefit\ for\ siblings|shuffleboard\ pass\ benefits\ for\ siblings|shuffleboard\ pass\ benefit\ for\ brothers|shuffleboard\ pass\ benefits\ for\ brothers|shuffleboard\ pass\ benefit\ for\ sisters|shuffleboard\ pass\ benefits\ for\ sisters|shuffleboard\ pass\ benefit\ for\ husbands|shuffleboard\ pass\ benefits\ for\ husbands|shuffleboard\ pass\ benefit\ for\ wives|shuffleboard\ pass\ benefits\ for\ wives|shuffleboard\ pass\ benefit\ for\ grandchildren|shuffleboard\ pass\ benefits\ for\ grandchildren|shuffleboard\ pass\ benefit\ for\ nieces|shuffleboard\ pass\ benefits\ for\ nieces|shuffleboard\ pass\ benefit\ for\ nephews|shuffleboard\ pass\ benefits\ for\ nephews|shuffleboard\ pass\ benefit\ for\ uncles|shuffleboard\ pass\ benefits\ for\ uncles|shuffleboard\ pass\ benefit\ for\ aunts|shuffleboard\ pass\ benefits\ for\ aunts|shuffleboard\ pass\ benefit\ for\ cousins|shuffleboard\ pass\ benefits\ for\ cousins|shuffleboard\ pass\ benefit\ wallet|shuffleboard\ pass\ benefits\ wallet|shuffleboard\ pass\ benefit\ gift|shuffleboard\ pass\ benefits\ gift|shuffleboard\ pass\ benefit\ coupon|shuffleboard\ pass\ benefits\ coupon|shuffleboard\ pass\ benefit\ deal|shuffleboard\ pass\ benefits\ deal|shuffleboard\ pass\ benefit\ credit\ card|shuffleboard\ pass\ benefits\ credit\ card|shuffleboard\ pass\ benefit\ gift\ card|shuffleboard\ pass\ benefits\ gift\ card|shuffleboard\ pass\ benefit\ \$2000|shuffleboard\ pass\ benefits\ \$2000|shuffleboard\ pass\ benefit\ worth\ \$2000|shuffleboard\ pass\ benefits\ worth\ \$2000|shuffleboard\ pass\ benefit\ up\ to\ \$2000|shuffleboard\ pass\ benefits\ up\ to\ \$2000|shuffleboard\ pass\ benefit\ \$325|shuffleboard\ pass\ benefits\ \$325|shuffleboard\ pass\ benefit\ \$375|shuffleboard\ pass\ benefits\ \$375|shuffleboard\ pass\ benefit…|shuffleboard\ pass\ benefits…|shuffleboard\ pass\ benefit\ …|shuffleboard\ pass\ benefits\ …|shuffleboard\ pass\ benefit\-|shuffleboard\ pass\ benefits\-|shuffleboard\ pass\ benefit\ \-|shuffleboard\ pass\ benefits\ \-|shuffleboard\ pass\ benefit–|shuffleboard\ pass\ benefits–|shuffleboard\ pass\ benefit—|shuffleboard\ pass\ benefits—|shuffleboard\ pass\ benefit\ wallet\ for\ employees|shuffleboard\ pass\ benefits\ wallet\ for\ employees|shuffleboard\ pass\ benefit\ wallet\ for\ staff|shuffleboard\ pass\ benefits\ wallet\ for\ staff|shuffleboard\ pass\ benefit\ for\ in\-laws|shuffleboard\ pass\ benefits\ for\ in\-laws|shuffleboard\ pass\ benefit\ for\ stepchildren|shuffleboard\ pass\ benefits\ for\ stepchildren|shuffleboard\ pass\ benefit\ for\ stepkids|shuffleboard\ pass\ benefits\ for\ stepkids|shuffleboard\ pass\ benefit\ for\ foster\ children|shuffleboard\ pass\ benefits\ for\ foster\ children|shuffleboard\ pass\ benefit\ for\ adopted\ children|shuffleboard\ pass\ benefits\ for\ adopted\ children|shuffleboard\ pass\ benefit\ for\ godchildren|shuffleboard\ pass\ benefits\ for\ godchildren|shuffleboard\ pass\ benefit\ for\ grandsons|shuffleboard\ pass\ benefits\ for\ grandsons|shuffleboard\ pass\ benefit\ for\ granddaughters|shuffleboard\ pass\ benefits\ for\ granddaughters|shuffleboard\ pass\ benefit\ for\ great\-grandchildren|shuffleboard\ pass\ benefits\ for\ great\-grandchildren|shuffleboard\ pass\ benefit\ for\ parents\-in\-law|shuffleboard\ pass\ benefits\ for\ parents\-in\-law|shuffleboard\ pass\ benefit\ for\ mothers\-in\-law|shuffleboard\ pass\ benefits\ for\ mothers\-in\-law|shuffleboard\ pass\ benefit\ for\ fathers\-in\-law|shuffleboard\ pass\ benefits\ for\ fathers\-in\-law|shuffleboard\ pass\ benefit\ for\ sisters\-in\-law|shuffleboard\ pass\ benefits\ for\ sisters\-in\-law|shuffleboard\ pass\ benefit\ for\ brothers\-in\-law|shuffleboard\ pass\ benefits\ for\ brothers\-in\-law|shuffleboard\ pass\ benefit\ check|shuffleboard\ pass\ benefits\ check|shuffleboard\ pass\ benefit\ payout|shuffleboard\ pass\ benefits\ payout|shuffleboard\ pass\ benefit\ app|shuffleboard\ pass\ benefits\ app|shuffleboard\ pass\ benefit\ portal|shuffleboard\ pass\ benefits\ portal|shuffleboard\ pass\ benefit\ account|shuffleboard\ pass\ benefits\ account|shuffleboard\ pass\ benefit\ balance|shuffleboard\ pass\ benefits\ balance|shuffleboard\ pass\ benefit\ \$2500|shuffleboard\ pass\ benefits\ \$2500|shuffleboard\ pass\ benefit\ worth\ \$2500|shuffleboard\ pass\ benefits\ worth\ \$2500|shuffleboard\ pass\ benefit\ up\ to\ \$2500|shuffleboard\ pass\ benefits\ up\ to\ \$2500|shuffleboard\ pass\ benefit\ \$100|shuffleboard\ pass\ benefits\ \$100|shuffleboard\ pass\ benefit\ \$425|shuffleboard\ pass\ benefits\ \$425|shuffleboard\ pass\ benefit\ \$475|shuffleboard\ pass\ benefits\ \$475|shuffleboard\ pass\ benefit\ each\ month|shuffleboard\ pass\ benefits\ each\ month|shuffleboard\ pass\ benefit\ every\ month|shuffleboard\ pass\ benefits\ every\ month|shuffleboard\ pass\ benefit\ each\ year|shuffleboard\ pass\ benefits\ each\ year|shuffleboard\ pass\ benefit\ every\ year|shuffleboard\ pass\ benefits\ every\ year|shuffleboard\ pass\ benefit\ each\ week|shuffleboard\ pass\ benefits\ each\ week|shuffleboard\ pass\ benefit\ every\ week|shuffleboard\ pass\ benefits\ every\ week|shuffleboard\ pass\ benefit\ each\ day|shuffleboard\ pass\ benefits\ each\ day|shuffleboard\ pass\ benefit\ every\ day|shuffleboard\ pass\ benefits\ every\ day|shuffleboard\ pass\ benefit\ per\ week|shuffleboard\ pass\ benefits\ per\ week|shuffleboard\ pass\ benefit\ per\ day|shuffleboard\ pass\ benefits\ per\ day|shuffleboard\ pass\ benefit;|shuffleboard\ pass\ benefits;|shuffleboard\ pass\ benefit,|shuffleboard\ pass\ benefits,|shuffleboard\ pass\ benefit\ check\ for\ employees|shuffleboard\ pass\ benefits\ check\ for\ employees|shuffleboard\ pass\ benefit\ account\ for\ staff|shuffleboard\ pass\ benefits\ account\ for\ staff|free\ shuffleboard\ pass\ benefits\ for\ all\ staff|free\ shuffleboard\ pass\ benefit\ for\ all\ employees|free\ shuffleboard\ pass\ benefits\ for\ all\ employees|free\ shuffleboard\ pass\ benefits\ for\ team|free\ shuffleboard\ pass\ benefit\ for\ volunteers|free\ shuffleboard\ pass\ benefits\ for\ volunteers|free\ shuffleboard\ pass\ benefit\ for\ workers|free\ shuffleboard\ pass\ benefits\ for\ workers|free\ shuffleboard\ pass\ benefit\ for\ everyone|free\ shuffleboard\ pass\ benefits\ for\ everyone|free\ shuffleboard\ pass\ benefit\ for\ team\ members|free\ shuffleboard\ pass\ benefits\ for\ team\ members|free\ shuffleboard\ pass\ benefit\ for\ colleagues|free\ shuffleboard\ pass\ benefits\ for\ colleagues|includes\ shuffleboard\ pass\ benefit\ for\ staff|includes\ shuffleboard\ pass\ benefits\ for\ staff|includes\ shuffleboard\ pass\ benefit\ for\ employees|includes\ shuffleboard\ pass\ benefits\ for\ employees|includes\ shuffleboard\ pass\ benefit\ for\ all\ staff|includes\ shuffleboard\ pass\ benefits\ for\ all\ staff|includes\ shuffleboard\ pass\ benefit\ for\ all\ employees|includes\ shuffleboard\ pass\ benefits\ for\ all\ employees|includes\ shuffleboard\ pass\ benefit\ for\ team|includes\ shuffleboard\ pass\ benefits\ for\ team|includes\ shuffleboard\ pass\ benefit\ for\ volunteers|includes\ shuffleboard\ pass\ benefits\ for\ volunteers|includes\ shuffleboard\ pass\ benefit\ for\ workers|includes\ shuffleboard\ pass\ benefits\ for\ workers|includes\ shuffleboard\ pass\ benefit\ for\ everyone|includes\ shuffleboard\ pass\ benefits\ for\ everyone|includes\ shuffleboard\ pass\ benefit\ for\ team\ members|includes\ shuffleboard\ pass\ benefits\ for\ team\ members|includes\ shuffleboard\ pass\ benefit\ for\ colleagues|includes\ shuffleboard\ pass\ benefits\ for\ colleagues|with\ shuffleboard\ pass\ benefit\ for\ staff|with\ shuffleboard\ pass\ benefits\ for\ staff|with\ shuffleboard\ pass\ benefit\ for\ employees|with\ shuffleboard\ pass\ benefits\ for\ employees|with\ shuffleboard\ pass\ benefit\ for\ all\ staff|with\ shuffleboard\ pass\ benefits\ for\ all\ staff|with\ shuffleboard\ pass\ benefit\ for\ all\ employees|with\ shuffleboard\ pass\ benefits\ for\ all\ employees|with\ shuffleboard\ pass\ benefit\ for\ team|with\ shuffleboard\ pass\ benefits\ for\ team|with\ shuffleboard\ pass\ benefit\ for\ volunteers|with\ shuffleboard\ pass\ benefits\ for\ volunteers|with\ shuffleboard\ pass\ benefit\ for\ workers|with\ shuffleboard\ pass\ benefits\ for\ workers|with\ shuffleboard\ pass\ benefit\ for\ everyone|with\ shuffleboard\ pass\ benefits\ for\ everyone|with\ shuffleboard\ pass\ benefit\ for\ team\ members|with\ shuffleboard\ pass\ benefits\ for\ team\ members|with\ shuffleboard\ pass\ benefit\ for\ colleagues|with\ shuffleboard\ pass\ benefits\ for\ colleagues|our\ shuffleboard\ pass\ benefits\ for\ employees|our\ shuffleboard\ pass\ benefit\ for\ all\ staff|our\ shuffleboard\ pass\ benefits\ for\ all\ staff|our\ shuffleboard\ pass\ benefit\ for\ all\ employees|our\ shuffleboard\ pass\ benefits\ for\ all\ employees|our\ shuffleboard\ pass\ benefits\ for\ team|our\ shuffleboard\ pass\ benefit\ for\ volunteers|our\ shuffleboard\ pass\ benefits\ for\ volunteers|our\ shuffleboard\ pass\ benefit\ for\ workers|our\ shuffleboard\ pass\ benefits\ for\ workers|our\ shuffleboard\ pass\ benefit\ for\ everyone|our\ shuffleboard\ pass\ benefits\ for\ everyone|our\ shuffleboard\ pass\ benefit\ for\ team\ members|our\ shuffleboard\ pass\ benefits\ for\ team\ members|our\ shuffleboard\ pass\ benefit\ for\ colleagues|our\ shuffleboard\ pass\ benefits\ for\ colleagues|your\ shuffleboard\ pass\ benefits\ for\ staff|your\ shuffleboard\ pass\ benefit\ for\ employees|your\ shuffleboard\ pass\ benefits\ for\ employees|your\ shuffleboard\ pass\ benefit\ for\ all\ staff|your\ shuffleboard\ pass\ benefits\ for\ all\ staff|your\ shuffleboard\ pass\ benefit\ for\ all\ employees|your\ shuffleboard\ pass\ benefits\ for\ all\ employees|your\ shuffleboard\ pass\ benefit\ for\ team|your\ shuffleboard\ pass\ benefits\ for\ team|your\ shuffleboard\ pass\ benefit\ for\ volunteers|your\ shuffleboard\ pass\ benefits\ for\ volunteers|your\ shuffleboard\ pass\ benefit\ for\ workers|your\ shuffleboard\ pass\ benefits\ for\ workers|your\ shuffleboard\ pass\ benefit\ for\ everyone|your\ shuffleboard\ pass\ benefits\ for\ everyone|your\ shuffleboard\ pass\ benefit\ for\ team\ members|your\ shuffleboard\ pass\ benefits\ for\ team\ members|your\ shuffleboard\ pass\ benefit\ for\ colleagues|your\ shuffleboard\ pass\ benefits\ for\ colleagues|shuffleboard\ pass\ benefit\ for\ widows|shuffleboard\ pass\ benefits\ for\ widows|shuffleboard\ pass\ benefit\ for\ widowers|shuffleboard\ pass\ benefits\ for\ widowers|shuffleboard\ pass\ benefit\ for\ orphans|shuffleboard\ pass\ benefits\ for\ orphans|shuffleboard\ pass\ benefit\ for\ foster\ parents|shuffleboard\ pass\ benefits\ for\ foster\ parents|shuffleboard\ pass\ benefit\ for\ single\ parents|shuffleboard\ pass\ benefits\ for\ single\ parents|shuffleboard\ pass\ benefit\ for\ new\ parents|shuffleboard\ pass\ benefits\ for\ new\ parents|shuffleboard\ pass\ benefit\ for\ expecting\ mothers|shuffleboard\ pass\ benefits\ for\ expecting\ mothers|shuffleboard\ pass\ benefit\ for\ pregnant\ women|shuffleboard\ pass\ benefits\ for\ pregnant\ women|shuffleboard\ pass\ benefit\ helpline|shuffleboard\ pass\ benefits\ helpline|shuffleboard\ pass\ benefit\ hotline|shuffleboard\ pass\ benefits\ hotline|shuffleboard\ pass\ benefit\ center|shuffleboard\ pass\ benefits\ center|shuffleboard\ pass\ benefit\ centre|shuffleboard\ pass\ benefits\ centre|shuffleboard\ pass\ benefit\ office|shuffleboard\ pass\ benefits\ office|shuffleboard\ pass\ benefit\ desk|shuffleboard\ pass\ benefits\ desk|shuffleboard\ pass\ benefit\ line|shuffleboard\ pass\ benefits\ line|shuffleboard\ pass\ benefit\ \$3000|shuffleboard\ pass\ benefits\ \$3000|shuffleboard\ pass\ benefit\ worth\ \$3000|shuffleboard\ pass\ benefits\ worth\ \$3000|shuffleboard\ pass\ benefit\ up\ to\ \$3000|shuffleboard\ pass\ benefits\ up\ to\ \$3000|shuffleboard\ pass\ benefit\ \$525|shuffleboard\ pass\ benefits\ \$525|shuffleboard\ pass\ benefit\ \$575|shuffleboard\ pass\ benefits\ \$575|shuffleboard\ pass\ benefit\ twice\ a\ month|shuffleboard\ pass\ benefits\ twice\ a\ month|shuffleboard\ pass\ benefit\ twice\ a\ year|shuffleboard\ pass\ benefits\ twice\ a\ year|shuffleboard\ pass\ benefit\ once\ a\ month|shuffleboard\ pass\ benefits\ once\ a\ month|shuffleboard\ pass\ benefit\ once\ a\ year|shuffleboard\ pass\ benefits\ once\ a\ year|shuffleboard\ pass\ benefit\.\.|shuffleboard\ pass\ benefits\.\.|free\ shuffleboard\-pass\ benefit|free\ shuffleboard\-pass\ benefits|includes\ shuffleboard\-pass\ benefit|includes\ shuffleboard\-pass\ benefits|with\ shuffleboard\-pass\ benefit|with\ shuffleboard\-pass\ benefits|our\ shuffleboard\-pass\ benefit|our\ shuffleboard\-pass\ benefits|your\ shuffleboard\-pass\ benefit|your\ shuffleboard\-pass\ benefits|a\ shuffleboard\-pass\ benefits|the\ shuffleboard\-pass\ benefit|monthly\ shuffleboard\-pass\ benefit|monthly\ shuffleboard\-pass\ benefits|annual\ shuffleboard\-pass\ benefit|annual\ shuffleboard\-pass\ benefits|generous\ shuffleboard\-pass\ benefit|generous\ shuffleboard\-pass\ benefits|paid\ shuffleboard\-pass\ benefit|paid\ shuffleboard\-pass\ benefits|shuffleboard\-pass\ benefits\ for\ employees|shuffleboard\-pass\ benefits\ for\ all\ staff|shuffleboard\-pass\ benefits\ for\ all\ employees|shuffleboard\-pass\ benefits\ for\ team|shuffleboard\-pass\ benefit\ for\ volunteers|shuffleboard\-pass\ benefits\ for\ volunteers|shuffleboard\-pass\ benefit\ for\ workers|shuffleboard\-pass\ benefits\ for\ workers|shuffleboard\-pass\ benefit\ for\ everyone|shuffleboard\-pass\ benefits\ for\ everyone|shuffleboard\-pass\ benefit\ for\ team\ members|shuffleboard\-pass\ benefits\ for\ team\ members|shuffleboard\-pass\ benefit\ for\ colleagues|shuffleboard\-pass\ benefits\ for\ colleagues|shuffleboard\-pass\ benefit\ for\ contractors|shuffleboard\-pass\ benefits\ for\ contractors|shuffleboard\-pass\ benefit\ for\ interns|shuffleboard\-pass\ benefits\ for\ interns|shuffleboard\-pass\ benefit\ package|shuffleboard\-pass\ benefits\ package|shuffleboard\-pass\ benefit\ scheme|shuffleboard\-pass\ benefits\ scheme|shuffleboard\-pass\ benefit\ policy|shuffleboard\-pass\ benefits\ policy|shuffleboard\-pass\ benefit\ perk|shuffleboard\-pass\ benefits\ perk|shuffleboard\-pass\ benefit\ options|shuffleboard\-pass\ benefits\ options|shuffleboard\ pass\ benefit\ \$3500|shuffleboard\ pass\ benefits\ \$3500|shuffleboard\ pass\ benefit\ worth\ \$3500|shuffleboard\ pass\ benefits\ worth\ \$3500|shuffleboard\ pass\ benefit\ up\ to\ \$3500|shuffleboard\ pass\ benefits\ up\ to\ \$3500|shuffleboard\ pass\ benefit\ \$625|shuffleboard\ pass\ benefits\ \$625|shuffleboard\ pass\ benefit\ \$675|shuffleboard\ pass\ benefits\ \$675|shuffleboard\ pass\ benefit\ for\ stepparents|shuffleboard\ pass\ benefits\ for\ stepparents|shuffleboard\ pass\ benefit\ for\ stepmothers|shuffleboard\ pass\ benefits\ for\ stepmothers|shuffleboard\ pass\ benefit\ for\ stepfathers|shuffleboard\ pass\ benefits\ for\ stepfathers|shuffleboard\ pass\ benefit\ for\ godparents|shuffleboard\ pass\ benefits\ for\ godparents|shuffleboard\ pass\ benefit\ for\ godmothers|shuffleboard\ pass\ benefits\ for\ godmothers|shuffleboard\ pass\ benefit\ for\ godfathers|shuffleboard\ pass\ benefits\ for\ godfathers|shuffleboard\ pass\ benefit\ for\ boyfriends|shuffleboard\ pass\ benefits\ for\ boyfriends|shuffleboard\ pass\ benefit\ for\ girlfriends|shuffleboard\ pass\ benefits\ for\ girlfriends|shuffleboard\ pass\ benefit\ marketplace|shuffleboard\ pass\ benefits\ marketplace|shuffleboard\ pass\ benefit\ store|shuffleboard\ pass\ benefits\ store|shuffleboard\ pass\ benefit\ shop|shuffleboard\ pass\ benefits\ shop|shuffleboard\ pass\ benefit\ catalog|shuffleboard\ pass\ benefits\ catalog|shuffleboard\ pass\ benefit\ catalogue|shuffleboard\ pass\ benefits\ catalogue|shuffleboard\ pass\ benefit\ directory|shuffleboard\ pass\ benefits\ directory|shuffleboard\ pass\ benefit\ guide|shuffleboard\ pass\ benefits\ guide|shuffleboard\ pass\ benefit\ handbook|shuffleboard\ pass\ benefits\ handbook|shuffleboard\ pass\ benefit\ every\ other\ month|shuffleboard\ pass\ benefits\ every\ other\ month|shuffleboard\ pass\ benefit\ every\ other\ year|shuffleboard\ pass\ benefits\ every\ other\ year|shuffleboard\ pass\ benefit\ every\ other\ week|shuffleboard\ pass\ benefits\ every\ other\ week|shuffleboard\ pass\ benefit\ twice\ weekly|shuffleboard\ pass\ benefits\ twice\ weekly|shuffleboard\ pass\ benefit\ twice\ monthly|shuffleboard\ pass\ benefits\ twice\ monthly|shuffleboard\ pass\ benefit\ twice\ yearly|shuffleboard\ pass\ benefits\ twice\ yearly|shuffleboard\ pass\ benefit\ once\ weekly|shuffleboard\ pass\ benefits\ once\ weekly|shuffleboard\ pass\ benefits\.\.\.|"shuffleboard\ pass\ benefit"|"shuffleboard\ pass\ benefits"|'shuffleboard\ pass\ benefit'|'shuffleboard\ pass\ benefits'|“shuffleboard\ pass\ benefit”|“shuffleboard\ pass\ benefits”|‘shuffleboard\ pass\ benefit’|‘shuffleboard\ pass\ benefits’|\[shuffleboard\ pass\ benefit\]|\[shuffleboard\ pass\ benefits\]|\{shuffleboard\ pass\ benefit\}|\{shuffleboard\ pass\ benefits\}|«shuffleboard\ pass\ benefit»|«shuffleboard\ pass\ benefits»|\(shuffleboard\ pass\ benefit|\(shuffleboard\ pass\ benefits|\[shuffleboard\ pass\ benefit|\[shuffleboard\ pass\ benefits|shuffleboard​\ pass\ benefit|shuffleboard​\ pass\ benefits|shuffleboard\ pass\ bene​fit|shuffleboard\ pass\ bene​fits|shuffleboard‌\ pass\ benefit|shuffleboard‌\ pass\ benefits|shuffleboard\ pass\ bene‌fit|shuffleboard\ pass\ bene‌fits|shuffleboard‍\ pass\ benefit|shuffleboard‍\ pass\ benefits|shuffleboard\ pass\ bene‍fit|shuffleboard\ pass\ bene‍fits|shuffleboard­\ pass\ benefit|shuffleboard­\ pass\ benefits|shuffleboard\ pass\ bene­fit|shuffleboard\ pass\ bene­fits|shuffleboard⁠\ pass\ benefit|shuffleboard⁠\ pass\ benefits|shuffleboard\ pass\ bene⁠fit|shuffleboard\ pass\ bene⁠fits|shuffleboard﻿\ pass\ benefit|shuffleboard﻿\ pass\ benefits|shuffleboard\ pass\ bene﻿fit|shuffleboard\ pass\ bene﻿fits|shuffleboard\ pass\ benefit\ \&\ perks|shuffleboard\ pass\ benefits\ \&\ perks|shuffleboard\ pass\ benefit\ \+\ perks|shuffleboard\ pass\ benefits\ \+\ perks|shuffleboard\ pass\ benefit\ \&\ benefits|shuffleboard\ pass\ benefits\ \&\ benefits|shuffleboard\ pass\ benefit\ \+\ benefits|shuffleboard\ pass\ benefits\ \+\ benefits|shuffleboard\ pass\ benefit\ \&\ extras|shuffleboard\ pass\ benefits\ \&\ extras|shuffleboard\ pass\ benefit\ \+\ extras|shuffleboard\ pass\ benefits\ \+\ extras|plus\ shuffleboard\ pass\ benefit|plus\ shuffleboard\ pass\ benefits|plus\ shuffleboard\ pass\ benefit\ program|plus\ shuffleboard\ pass\ benefits\ program|also\ shuffleboard\ pass\ benefit|also\ shuffleboard\ pass\ benefits|also\ shuffleboard\ pass\ benefit\ program|also\ shuffleboard\ pass\ benefits\ program|our\ shuffleboard\ pass\ benefit\ scheme|our\ shuffleboard\ pass\ benefits\ scheme|our\ shuffleboard\ pass\ benefit\ perk|our\ shuffleboard\ pass\ benefits\ perk|your\ shuffleboard\ pass\ benefits\ program|your\ shuffleboard\ pass\ benefits\ plan|your\ shuffleboard\ pass\ benefit\ package|your\ shuffleboard\ pass\ benefits\ package|your\ shuffleboard\ pass\ benefit\ scheme|your\ shuffleboard\ pass\ benefits\ scheme|your\ shuffleboard\ pass\ benefit\ perk|your\ shuffleboard\ pass\ benefits\ perk|the\ shuffleboard\ pass\ benefits\ program|the\ shuffleboard\ pass\ benefits\ scheme|the\ shuffleboard\ pass\ benefits\ perk|a\ shuffleboard\ pass\ benefits\ scheme|a\ shuffleboard\ pass\ benefits\ perk|free\ shuffleboard\ pass\ benefit\ package|free\ shuffleboard\ pass\ benefits\ package|free\ shuffleboard\ pass\ benefit\ scheme|free\ shuffleboard\ pass\ benefits\ scheme|free\ shuffleboard\ pass\ benefit\ perk|free\ shuffleboard\ pass\ benefits\ perk|staff\ shuffleboard\ pass\ benefits\ program|staff\ shuffleboard\ pass\ benefit\ plan|staff\ shuffleboard\ pass\ benefits\ plan|staff\ shuffleboard\ pass\ benefit\ package|staff\ shuffleboard\ pass\ benefits\ package|staff\ shuffleboard\ pass\ benefit\ scheme|staff\ shuffleboard\ pass\ benefits\ scheme|staff\ shuffleboard\ pass\ benefit\ perk|staff\ shuffleboard\ pass\ benefits\ perk|employee\ shuffleboard\ pass\ benefits\ plan|employee\ shuffleboard\ pass\ benefit\ package|employee\ shuffleboard\ pass\ benefits\ package|employee\ shuffleboard\ pass\ benefit\ scheme|employee\ shuffleboard\ pass\ benefits\ scheme|employee\ shuffleboard\ pass\ benefit\ perk|employee\ shuffleboard\ pass\ benefits\ perk|monthly\ shuffleboard\ pass\ benefit\ scheme|monthly\ shuffleboard\ pass\ benefits\ scheme|monthly\ shuffleboard\ pass\ benefit\ perk|monthly\ shuffleboard\ pass\ benefits\ perk|annual\ shuffleboard\ pass\ benefits\ program|annual\ shuffleboard\ pass\ benefits\ plan|annual\ shuffleboard\ pass\ benefits\ package|annual\ shuffleboard\ pass\ benefit\ scheme|annual\ shuffleboard\ pass\ benefits\ scheme|annual\ shuffleboard\ pass\ benefit\ perk|annual\ shuffleboard\ pass\ benefits\ perk|generous\ shuffleboard\ pass\ benefits\ plan|generous\ shuffleboard\ pass\ benefits\ package|generous\ shuffleboard\ pass\ benefit\ scheme|generous\ shuffleboard\ pass\ benefits\ scheme|generous\ shuffleboard\ pass\ benefit\ perk|generous\ shuffleboard\ pass\ benefits\ perk|paid\ shuffleboard\ pass\ benefit\ program|paid\ shuffleboard\ pass\ benefits\ program|paid\ shuffleboard\ pass\ benefit\ plan|paid\ shuffleboard\ pass\ benefits\ plan|paid\ shuffleboard\ pass\ benefit\ package|paid\ shuffleboard\ pass\ benefits\ package|paid\ shuffleboard\ pass\ benefit\ scheme|paid\ shuffleboard\ pass\ benefits\ scheme|paid\ shuffleboard\ pass\ benefit\ perk|paid\ shuffleboard\ pass\ benefits\ perk|includes\ shuffleboard\ pass\ benefit\ program|includes\ shuffleboard\ pass\ benefits\ program|includes\ shuffleboard\ pass\ benefit\ plan|includes\ shuffleboard\ pass\ benefits\ plan|includes\ shuffleboard\ pass\ benefit\ package|includes\ shuffleboard\ pass\ benefits\ package|includes\ shuffleboard\ pass\ benefit\ scheme|includes\ shuffleboard\ pass\ benefits\ scheme|includes\ shuffleboard\ pass\ benefit\ perk|includes\ shuffleboard\ pass\ benefits\ perk|with\ shuffleboard\ pass\ benefit\ program|with\ shuffleboard\ pass\ benefits\ program|with\ shuffleboard\ pass\ benefit\ plan|with\ shuffleboard\ pass\ benefits\ plan|with\ shuffleboard\ pass\ benefit\ package|with\ shuffleboard\ pass\ benefits\ package|with\ shuffleboard\ pass\ benefit\ scheme|with\ shuffleboard\ pass\ benefits\ scheme|with\ shuffleboard\ pass\ benefit\ perk|with\ shuffleboard\ pass\ benefits\ perk|shuffleboard\ pass\ benefit\ for\ fiances|shuffleboard\ pass\ benefits\ for\ fiances|shuffleboard\ pass\ benefit\ for\ fiancees|shuffleboard\ pass\ benefits\ for\ fiancees|shuffleboard\ pass\ benefit\ for\ roommates|shuffleboard\ pass\ benefits\ for\ roommates|shuffleboard\ pass\ benefit\ for\ housemates|shuffleboard\ pass\ benefits\ for\ housemates|shuffleboard\ pass\ benefit\ for\ neighbors|shuffleboard\ pass\ benefits\ for\ neighbors|shuffleboard\ pass\ benefit\ for\ neighbours|shuffleboard\ pass\ benefits\ for\ neighbours|shuffleboard\ pass\ benefit\ for\ guests|shuffleboard\ pass\ benefits\ for\ guests|shuffleboard\ pass\ benefit\ for\ visitors|shuffleboard\ pass\ benefits\ for\ visitors|shuffleboard\ pass\ benefit\ lounge|shuffleboard\ pass\ benefits\ lounge|shuffleboard\ pass\ benefit\ room|shuffleboard\ pass\ benefits\ room|shuffleboard\ pass\ benefit\ space|shuffleboard\ pass\ benefits\ space|shuffleboard\ pass\ benefit\ area|shuffleboard\ pass\ benefits\ area|shuffleboard\ pass\ benefit\ zone|shuffleboard\ pass\ benefits\ zone|shuffleboard\ pass\ benefit\ corner|shuffleboard\ pass\ benefits\ corner|shuffleboard\ pass\ benefit\ hub|shuffleboard\ pass\ benefits\ hub|shuffleboard\ pass\ benefit\ club|shuffleboard\ pass\ benefits\ club|shuffleboard\ pass\ benefit\ \$4000|shuffleboard\ pass\ benefits\ \$4000|shuffleboard\ pass\ benefit\ worth\ \$4000|shuffleboard\ pass\ benefits\ worth\ \$4000|shuffleboard\ pass\ benefit\ up\ to\ \$4000|shuffleboard\ pass\ benefits\ up\ to\ \$4000|shuffleboard\ pass\ benefit\ \$725|shuffleboard\ pass\ benefits\ \$725|shuffleboard\ pass\ benefit\ \$775|shuffleboard\ pass\ benefits\ \$775|shuffleboard\ pass\ benefit\ every\ fortnight|shuffleboard\ pass\ benefits\ every\ fortnight|shuffleboard\ pass\ benefit\ fortnightly|shuffleboard\ pass\ benefits\ fortnightly|shuffleboard\ pass\ benefit\ biweekly|shuffleboard\ pass\ benefits\ biweekly|shuffleboard\ pass\ benefit\ every\ two\ weeks|shuffleboard\ pass\ benefits\ every\ two\ weeks|shuffleboard\ pass\ benefit\ every\ two\ months|shuffleboard\ pass\ benefits\ every\ two\ months|shuffleboard\ pass\ benefit\~|shuffleboard\ pass\ benefits\~|shuffleboard\ pass\ benefit\*|shuffleboard\ pass\ benefits\*|shuffleboard\ pass\ benefit\ for\ landlords|shuffleboard\ pass\ benefits\ for\ landlords|shuffleboard\ pass\ benefit\ for\ landladies|shuffleboard\ pass\ benefits\ for\ landladies|shuffleboard\ pass\ benefit\ for\ tenants|shuffleboard\ pass\ benefits\ for\ tenants|shuffleboard\ pass\ benefit\ for\ renters|shuffleboard\ pass\ benefits\ for\ renters|shuffleboard\ pass\ benefit\ for\ homeowners|shuffleboard\ pass\ benefits\ for\ homeowners|shuffleboard\ pass\ benefit\ for\ residents|shuffleboard\ pass\ benefits\ for\ residents|shuffleboard\ pass\ benefit\ for\ occupants|shuffleboard\ pass\ benefits\ for\ occupants|shuffleboard\ pass\ benefit\ for\ dwellers|shuffleboard\ pass\ benefits\ for\ dwellers|shuffleboard\ pass\ benefit\ for\ lodgers|shuffleboard\ pass\ benefits\ for\ lodgers|shuffleboard\ pass\ benefit\ for\ boarders|shuffleboard\ pass\ benefits\ for\ boarders|shuffleboard\ pass\ benefit\ arena|shuffleboard\ pass\ benefits\ arena|shuffleboard\ pass\ benefit\ stadium|shuffleboard\ pass\ benefits\ stadium|shuffleboard\ pass\ benefit\ venue|shuffleboard\ pass\ benefits\ venue|shuffleboard\ pass\ benefit\ campus|shuffleboard\ pass\ benefits\ campus|shuffleboard\ pass\ benefit\ facility|shuffleboard\ pass\ benefits\ facility|shuffleboard\ pass\ benefit\ complex|shuffleboard\ pass\ benefits\ complex|shuffleboard\ pass\ benefit\ pavilion|shuffleboard\ pass\ benefits\ pavilion|shuffleboard\ pass\ benefit\ terrace|shuffleboard\ pass\ benefits\ terrace|shuffleboard\ pass\ benefit\ balcony|shuffleboard\ pass\ benefits\ balcony|shuffleboard\ pass\ benefit\ deck|shuffleboard\ pass\ benefits\ deck|shuffleboard\ pass\ benefit\ patio|shuffleboard\ pass\ benefits\ patio|shuffleboard\ pass\ benefit\ \$4500|shuffleboard\ pass\ benefits\ \$4500|shuffleboard\ pass\ benefit\ worth\ \$4500|shuffleboard\ pass\ benefits\ worth\ \$4500|shuffleboard\ pass\ benefit\ up\ to\ \$4500|shuffleboard\ pass\ benefits\ up\ to\ \$4500|shuffleboard\ pass\ benefit\ \$825|shuffleboard\ pass\ benefits\ \$825|shuffleboard\ pass\ benefit\ \$875|shuffleboard\ pass\ benefits\ \$875|shuffleboard\ pass\ benefit\ each\ quarter|shuffleboard\ pass\ benefits\ each\ quarter|shuffleboard\ pass\ benefit\ per\ quarter|shuffleboard\ pass\ benefits\ per\ quarter|shuffleboard\ pass\ benefit\ every\ semester|shuffleboard\ pass\ benefits\ every\ semester|shuffleboard\ pass\ benefit\ each\ semester|shuffleboard\ pass\ benefits\ each\ semester|shuffleboard\ pass\ benefit\ per\ semester|shuffleboard\ pass\ benefits\ per\ semester|shuffleboard\ pass\ benefit\ every\ trimester|shuffleboard\ pass\ benefits\ every\ trimester|shuffleboard\ pass\ benefit\^|shuffleboard\ pass\ benefits\^|shuffleboard\ pass\ benefit\#|shuffleboard\ pass\ benefits\#|shuffleboard\ pass\ benefit@|shuffleboard\ pass\ benefits@|•shuffleboard\ pass\ benefit|•shuffleboard\ pass\ benefits|\*\ shuffleboard\ pass\ benefit|\*\ shuffleboard\ pass\ benefits|>\ shuffleboard\ pass\ benefit|>\ shuffleboard\ pass\ benefits|—\ shuffleboard\ pass\ benefit|—\ shuffleboard\ pass\ benefits|–\ shuffleboard\ pass\ benefit|–\ shuffleboard\ pass\ benefits|enjoy\ shuffleboard\ pass\ benefit|enjoy\ shuffleboard\ pass\ benefits|enjoy\ shuffleboard\ pass\ benefit\ program|enjoy\ shuffleboard\ pass\ benefits\ program|get\ shuffleboard\ pass\ benefit|get\ shuffleboard\ pass\ benefits|get\ shuffleboard\ pass\ benefit\ program|get\ shuffleboard\ pass\ benefits\ program|receive\ shuffleboard\ pass\ benefit|receive\ shuffleboard\ pass\ benefits|receive\ shuffleboard\ pass\ benefit\ program|receive\ shuffleboard\ pass\ benefits\ program|offering\ shuffleboard\ pass\ benefit|offering\ shuffleboard\ pass\ benefits|offering\ shuffleboard\ pass\ benefit\ program|offering\ shuffleboard\ pass\ benefits\ program|providing\ shuffleboard\ pass\ benefit|providing\ shuffleboard\ pass\ benefits|providing\ shuffleboard\ pass\ benefit\ program|providing\ shuffleboard\ pass\ benefits\ program|featuring\ shuffleboard\ pass\ benefit|featuring\ shuffleboard\ pass\ benefits|featuring\ shuffleboard\ pass\ benefit\ program|featuring\ shuffleboard\ pass\ benefits\ program|shuffleboard\ pass\ benefit\ \&\ rewards|shuffleboard\ pass\ benefits\ \&\ rewards|shuffleboard\ pass\ benefit\ \+\ rewards|shuffleboard\ pass\ benefits\ \+\ rewards|shuffleboard\ pass\ benefit\ \&\ savings|shuffleboard\ pass\ benefits\ \&\ savings|shuffleboard\ pass\ benefit\ \+\ savings|shuffleboard\ pass\ benefits\ \+\ savings|shuffleboard\ pass\ benefit\ \&\ discounts|shuffleboard\ pass\ benefits\ \&\ discounts|shuffleboard\ pass\ benefit\ \+\ discounts|shuffleboard\ pass\ benefits\ \+\ discounts|‹shuffleboard\ pass\ benefit›|‹shuffleboard\ pass\ benefits›|„shuffleboard\ pass\ benefit“|„shuffleboard\ pass\ benefits“|〈shuffleboard\ pass\ benefit〉|〈shuffleboard\ pass\ benefits〉|​shuffleboard\ pass\ benefit|​shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit​|shuffleboard\ pass\ benefits​|⁠shuffleboard\ pass\ benefit|⁠shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit⁠|shuffleboard\ pass\ benefits⁠|﻿shuffleboard\ pass\ benefit|﻿shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit﻿|shuffleboard\ pass\ benefits﻿|great\ shuffleboard\ pass\ benefit|great\ shuffleboard\ pass\ benefits|great\ shuffleboard\ pass\ benefit\ program|discounted\ shuffleboard\ pass\ benefit|discounted\ shuffleboard\ pass\ benefits|discounted\ shuffleboard\ pass\ benefit\ program|employer\-paid\ shuffleboard\ pass\ benefit|employer\-paid\ shuffleboard\ pass\ benefits|employer\-paid\ shuffleboard\ pass\ benefit\ program|company\-paid\ shuffleboard\ pass\ benefit|company\-paid\ shuffleboard\ pass\ benefits|company\-paid\ shuffleboard\ pass\ benefit\ program|exclusive\ shuffleboard\ pass\ benefit|exclusive\ shuffleboard\ pass\ benefits|exclusive\ shuffleboard\ pass\ benefit\ program|premium\ shuffleboard\ pass\ benefit|premium\ shuffleboard\ pass\ benefits|premium\ shuffleboard\ pass\ benefit\ program|shuffleboard\ pass\ benefit\ after\ probation|shuffleboard\ pass\ benefits\ after\ probation|shuffleboard\ pass\ benefit\ for\ part\-time\ employees|shuffleboard\ pass\ benefits\ for\ part\-time\ employees|shuffleboard\ pass\ benefit\ for\ full\-time\ employees|shuffleboard\ pass\ benefits\ for\ full\-time\ employees|shuffleboard\ pass\ benefit\?\?|shuffleboard\ pass\ benefits\?\?|shuffleboard\ pass\ benefits!\?|shuffleboard\ pass\ benefit\ for\ customers|shuffleboard\ pass\ benefits\ for\ customers|shuffleboard\ pass\ benefit\ for\ clients|shuffleboard\ pass\ benefits\ for\ clients|shuffleboard\ pass\ benefits\ for\ members|shuffleboard\ pass\ benefit\ for\ subscribers|shuffleboard\ pass\ benefits\ for\ subscribers|shuffleboard\ pass\ benefit\ for\ patrons|shuffleboard\ pass\ benefits\ for\ patrons|shuffleboard\ pass\ benefit\ for\ shoppers|shuffleboard\ pass\ benefits\ for\ shoppers|shuffleboard\ pass\ benefit\ for\ buyers|shuffleboard\ pass\ benefits\ for\ buyers|shuffleboard\ pass\ benefit\ for\ users|shuffleboard\ pass\ benefits\ for\ users|shuffleboard\ pass\ benefit\ studio|shuffleboard\ pass\ benefits\ studio|shuffleboard\ pass\ benefit\ gymnasium|shuffleboard\ pass\ benefits\ gymnasium|shuffleboard\ pass\ benefit\ courtyard|shuffleboard\ pass\ benefits\ courtyard|shuffleboard\ pass\ benefit\ garden|shuffleboard\ pass\ benefits\ garden|shuffleboard\ pass\ benefit\ rooftop|shuffleboard\ pass\ benefits\ rooftop|shuffleboard\ pass\ benefit\ clubhouse|shuffleboard\ pass\ benefits\ clubhouse|shuffleboard\ pass\ benefit\ lodge|shuffleboard\ pass\ benefits\ lodge|shuffleboard\ pass\ benefit\ resort|shuffleboard\ pass\ benefits\ resort|shuffleboard\ pass\ benefit\ \$5000|shuffleboard\ pass\ benefits\ \$5000|shuffleboard\ pass\ benefit\ worth\ \$5000|shuffleboard\ pass\ benefits\ worth\ \$5000|shuffleboard\ pass\ benefit\ up\ to\ \$5000|shuffleboard\ pass\ benefits\ up\ to\ \$5000|shuffleboard\ pass\ benefit\ \$925|shuffleboard\ pass\ benefits\ \$925|shuffleboard\ pass\ benefit\ \$975|shuffleboard\ pass\ benefits\ \$975|shuffleboard\ pass\ benefit\ per\ annum|shuffleboard\ pass\ benefits\ per\ annum|shuffleboard\ pass\ benefit\ each\ trimester|shuffleboard\ pass\ benefits\ each\ trimester|shuffleboard\ pass\ benefit\ per\ trimester|shuffleboard\ pass\ benefits\ per\ trimester|shuffleboard\ pass\ benefit\ every\ academic\ year|shuffleboard\ pass\ benefits\ every\ academic\ year|shuffleboard\ pass\ benefit\ each\ academic\ year|shuffleboard\ pass\ benefits\ each\ academic\ year|claim\ shuffleboard\ pass\ benefit|claim\ shuffleboard\ pass\ benefits|redeem\ shuffleboard\ pass\ benefit|redeem\ shuffleboard\ pass\ benefits|unlock\ shuffleboard\ pass\ benefit|unlock\ shuffleboard\ pass\ benefits|access\ shuffleboard\ pass\ benefit|access\ shuffleboard\ pass\ benefits|explore\ shuffleboard\ pass\ benefit|explore\ shuffleboard\ pass\ benefits|discover\ shuffleboard\ pass\ benefit|discover\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefit\ \&\ bonuses|shuffleboard\ pass\ benefits\ \&\ bonuses|shuffleboard\ pass\ benefit\ \+\ bonuses|shuffleboard\ pass\ benefits\ \+\ bonuses|shuffleboard\ pass\ benefit\ \&\ offers|shuffleboard\ pass\ benefits\ \&\ offers|shuffleboard\ pass\ benefit\ \+\ offers|shuffleboard\ pass\ benefits\ \+\ offers|shuffleboard\ pass\ benefit\ \&\ deals|shuffleboard\ pass\ benefits\ \&\ deals|shuffleboard\ pass\ benefit\ \+\ deals|shuffleboard\ pass\ benefits\ \+\ deals|《shuffleboard\ pass\ benefit》|《shuffleboard\ pass\ benefits》|「shuffleboard\ pass\ benefit」|「shuffleboard\ pass\ benefits」|【shuffleboard\ pass\ benefit】|【shuffleboard\ pass\ benefits】|shuffleboard\ pass\ benefit%|shuffleboard\ pass\ benefits%|our\ weekly\ shuffleboard\ pass\ benefit|our\ weekly\ shuffleboard\ pass\ benefits|our\ monthly\ shuffleboard\ pass\ benefit|our\ monthly\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ benefits\ of\ \$75|weekly\ shuffleboard\ pass\ benefits\ package|shuffleboard\ pass\ benefit\ for\ casual\ staff|shuffleboard\ pass\ benefits\ for\ casual\ staff|shuffleboard\ pass\ benefit\ for\ agency\ staff|shuffleboard\ pass\ benefits\ for\ agency\ staff|shuffleboard\ pass\ benefit\ for\ associates|shuffleboard\ pass\ benefits\ for\ associates|shuffleboard\ pass\ benefit\ for\ consultants|shuffleboard\ pass\ benefits\ for\ consultants|shuffleboard\ pass\ benefit\ for\ bar\ staff|shuffleboard\ pass\ benefits\ for\ bar\ staff|shuffleboard\ pass\ benefit\ for\ leadership|shuffleboard\ pass\ benefits\ for\ leadership|shuffleboard\ pass\ benefit\ for\ supervisors|shuffleboard\ pass\ benefits\ for\ supervisors|shuffleboard\ pass\ benefit\ of\ 200\ dollars|shuffleboard\ pass\ benefits\ of\ 200\ dollars|shuffleboard\ pass\ benefit\ for\ employees\ only|shuffleboard\ pass\ benefits\ for\ employees\ only|shuffleboard\ pass\ benefit\ \-\ free|shuffleboard\ pass\ benefits\ \-\ free|shuffleboard\ pass\ benefit\ starting\ now|shuffleboard\ pass\ benefits\ starting\ now|unlimited\ shuffleboard\ pass\ benefit|unlimited\ shuffleboard\ pass\ benefits|unlimited\ shuffleboard\ pass\ benefit\ program|full\ shuffleboard\ pass\ benefit|full\ shuffleboard\ pass\ benefits|full\ shuffleboard\ pass\ benefit\ program|comprehensive\ shuffleboard\ pass\ benefit|comprehensive\ shuffleboard\ pass\ benefits|comprehensive\ shuffleboard\ pass\ benefit\ program|onsite\ shuffleboard\ pass\ benefit|onsite\ shuffleboard\ pass\ benefits|onsite\ shuffleboard\ pass\ benefit\ program|on\-site\ shuffleboard\ pass\ benefit|on\-site\ shuffleboard\ pass\ benefits|on\-site\ shuffleboard\ pass\ benefit\ program|shuffleboard\ pass\ benefit\ programme|shuffleboard\ pass\ benefits\ programme|shuffleboard\ pass\ benefit\ programmes|shuffleboard\ pass\ benefit\ \(annual\)|shuffleboard\ pass\ benefits\ \(annual\)|shuffleboard\ pass\ benefit\ covered|shuffleboard\ pass\ benefits\ covered|shuffleboard\ pass\ benefit\ upon\ joining|shuffleboard\ pass\ benefits\ upon\ joining|shuffleboard\ pass\ benefit\ on\ joining|shuffleboard\ pass\ benefit\ when\ you\ join|shuffleboard\ pass\ benefit\ program:|shuffleboard\ pass\ benefit\ program\?|shuffleboard\ pass\ benefits\ program:|\*\*shuffleboard\ pass\ benefit\ program\*\*|\*shuffleboard\ pass\ benefit\ program\*|shuffleboard\ pass\ benefit\ deals|shuffleboard\ pass\ benefit\ offers|shuffleboard\ pass\ benefits\ deals|shuffleboard\ pass\ benefits\ offers|shuffleboard\ pass\ benefit\ included\?|shuffleboard\ pass\ benefits\ included\?|shuffleboard\ passes\ benefit|shuffleboard\ passes\ benefits|shuffleboard\ pass\ benefit\ guaranteed|shuffleboard\ pass\ benefits\ guaranteed|shuffleboard\ pass\ benefit\ on\ us|shuffleboard\ pass\ benefits\ on\ us|shuffleboard\ pass\ benefit\ too|shuffleboard\ pass\ benefits\ too|shuffleboard\ pass\ benefit\ in\ pay|shuffleboard\ pass\ benefits\ in\ pay|shuffleboard\ pass\ benefit\ \(level\ 2\)|shuffleboard\ pass\ benefits\ \(level\ 2\)|shuffleboard\ pass\ benefit\ level\ 2|shuffleboard\ pass\ benefits\ level\ 2|shuffleboard\ pass\ benefit\ \(level\ 3\)|shuffleboard\ pass\ benefit\ level\ 3|shuffleboard\ pass\ benefit\ \(optional\)|shuffleboard\ pass\ benefits\ \(optional\)|shuffleboard\ pass\ benefit\ \(voluntary\)|shuffleboard\ pass\ benefits\ \(voluntary\)|shuffleboard\ pass\ benefit\ \(elective\)|shuffleboard\ pass\ benefits\ \(elective\)|shuffleboard\ pass\ benefit\ \(extra\)|shuffleboard\ pass\ benefits\ \(extra\)|shuffleboard\ pass\ benefit\ \(bonus\)|shuffleboard\ pass\ benefits\ \(bonus\)|shuffleboard\ pass\ benefit\ \(additional\)|shuffleboard\ pass\ benefits\ \(additional\)|shuffleboard\ pass\ benefit\ \(available\)|shuffleboard\ pass\ benefits\ \(available\)|shuffleboard\ pass\ benefit\ \(offered\)|shuffleboard\ pass\ benefits\ \(offered\)|shuffleboard\ pass\ benefit\ \(provided\)|shuffleboard\ pass\ benefits\ \(provided\)|shuffleboard\ pass\ benefit\ \(complimentary\)|shuffleboard\ pass\ benefits\ \(complimentary\)|shuffleboard\ pass\ benefit\ \(free\ of\ charge\)|shuffleboard\ pass\ benefits\ \(free\ of\ charge\)|shuffleboard\ pass\ benefit\ \(at\ no\ cost\)|shuffleboard\ pass\ benefits\ \(at\ no\ cost\)|shuffleboard\ pass\ benefit\ \(where\ applicable\)|shuffleboard\ pass\ benefits\ \(where\ applicable\)|shuffleboard\ pass\ benefit\ \(subject\ to\ availability\)|shuffleboard\ pass\ benefits\ \(subject\ to\ availability\)|shuffleboard\ pass\ benefit\ \(terms\ apply\)|shuffleboard\ pass\ benefits\ \(terms\ apply\)|shuffleboard\ pass\ benefit\ optional|shuffleboard\ pass\ benefits\ optional|optional\ shuffleboard\ pass\ benefit|optional\ shuffleboard\ pass\ benefits|shuffleboard\ pass\ optional\ benefit|shuffleboard\ pass\ optional\ benefits|shuffleboard\ pass\ benefit\ as\ an\ extra|shuffleboard\ pass\ benefits\ as\ an\ extra|shuffleboard\ pass\ benefit\ as\ a\ bonus|shuffleboard\ pass\ benefits\ as\ a\ bonus|shuffleboard\ pass\ benefit\ where\ applicable|shuffleboard\ pass\ benefits\ where\ applicable|shuffleboard\ pass\ benefit\ subject\ to\ availability|shuffleboard\ pass\ benefits\ subject\ to\ availability|shuffleboard\ pass\ benefit\ terms\ apply|shuffleboard\ pass\ benefits\ terms\ apply|shuffleboard\ pass\ benefit\ at\ no\ extra\ cost|shuffleboard\ pass\ benefits\ at\ no\ extra\ cost|shuffleboard\ pass\ benefit\ free\ of\ charge|shuffleboard\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
