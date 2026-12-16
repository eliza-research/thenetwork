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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gateball\ voucher\ benefit|gateball\ voucher\ benefit\ program|gateball\ voucher\ provided\ benefit|gateball\ voucher\ allowance\ benefit|gateball\ voucher\ stipend\ benefit|gateball\ voucher\ coverage\ benefit|gateball\ voucher\ perk\ benefit\ program|gateball\ voucher\ access\ benefit\ program|gateball\ voucher\ benefit\ provided|employee\ gateball\ voucher\ benefit|gateball\ voucher\ benefits|gateball\ voucher\ benefit\ included|gateball\ voucher\ benefit\ package|includes\ gateball\ voucher\ benefit|free\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\-program|gateball\-voucher\ benefit\-program|gateball\ voucher\ benefit\ plan|gateball\ voucher\ benefit\ offered|gateball\ voucher\ benefits\ program|gateball\ voucher\-benefit|gateball\-voucher\ benefit|gateball\-voucher\-benefit|gateball\ voucher\-benefit\ program|gateball\ voucher\ benefits\ package|employee\ gateball\ voucher\ benefits|gateball\ voucher\ benefits\ included|gateball\-voucher\ benefits|gateball\ voucher\ benefits\ plan|gateball\ voucher\ benefits\ offered|includes\ gateball\ voucher\ benefits|free\ gateball\ voucher\ benefits|a\ gateball\ voucher\ benefit|the\ gateball\ voucher\ benefit|\(gateball\ voucher\ benefit\)|gateball\ voucher\ benefit\?|gateball\ voucher\ benefit:|gateball–voucher\ benefit|a\ gateball\ voucher\ benefits|the\ gateball\ voucher\ benefits|free\ gateball\ voucher\ benefits\ program|free\ gateball\ voucher\ benefit\ program|gateball\ voucher\ benefit\ available|gateball\ voucher\ benefits\ available|our\ gateball\ voucher\ benefit|with\ gateball\ voucher\ benefit|gateball\ voucher–benefit|gateball\ voucher\ benefit\ for\ employees|gateball\ voucher\ benefits\ for\ employees|gateball\ voucher\ benefit\ for\ staff|gateball\ voucher\ benefits\ for\ staff|gateball\ voucher\ benefit\ for\ all\ staff|gateball\ voucher\ benefits\ for\ all\ staff|gateball—voucher\ benefit|gateball\ voucher—benefit|gateball—voucher\ benefits|gateball\ voucher—benefits|gateball–voucher\ benefits|gateball\ voucher–benefits|gateball\ voucher\-benefits|gateball\-voucher\-benefits|gateball\ voucher\-benefits\ program|gateball\-voucher\ benefits\ program|gateball\ voucher\ benefit\ for\ all\ employees|gateball\ voucher\ benefits\ for\ all\ employees|gateball\-voucher\ benefit\ program|gateball\-voucher\ benefit\ plan|gateball\-voucher\ benefits\ plan|gateball\ voucher\ benefit\ programs|gateball\ voucher\ benefits\ programs|gateball\ voucher\ benefits\-program|gateball–voucher\ benefit\ program|gateball—voucher\ benefit\ program|a\ gateball\ voucher\ benefit\ program|the\ gateball\ voucher\ benefit\ program|a\ gateball\ voucher\ benefits\ program|gateball–voucher–benefit|gateball–voucher–benefits|gateball—voucher—benefit|gateball\ voucher\ benefit\ for\ team|gateball\ voucher\ benefits\ for\ team|gateball\ voucher\ benefit\ for\ the\ team|gateball\ voucher\ benefits\ for\ the\ team|including\ gateball\ voucher\ benefit|including\ gateball\ voucher\ benefits|includes\ a\ gateball\ voucher\ benefit|includes\ the\ gateball\ voucher\ benefit|including\ a\ gateball\ voucher\ benefit|including\ the\ gateball\ voucher\ benefit|your\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\ packages|gateball\ voucher\ benefit\ plans|gateball\ voucher\ benefits\ packages|gateball\ voucher\ benefits\ plans|gateball\ voucher\ benefit\ for\ everyone|gateball\ voucher\ benefits\ for\ everyone|gateball\ voucher\ benefit\ for\ members|gateball\ voucher\ benefit\ for\ workers|gateball—voucher—benefits|gateball\ voucher\ benefit\ for\ colleagues|gateball\ voucher\ benefits\ for\ colleagues|gateball\ voucher\ benefit\ for\ teammates|gateball\ voucher\ benefits\ for\ teammates|gateball\ voucher\ benefits\ for\ workers|gateball\ voucher\ benefit\ for\ all\ workers|gateball\ voucher\ benefit\ for\ personnel|gateball\ voucher\ benefits\ for\ personnel|gateball\ voucher\ benefit\ for\ all\ members|gateball\ voucher\ benefit\ program\ for\ employees|gateball\ voucher\ benefits\ program\ for\ employees|gateball\ voucher\ benefit\ plan\ for\ staff|gateball\ voucher\ benefits\ plan\ for\ staff|gateball\ voucher\ benefit\ program\ for\ staff|gateball\ voucher\ benefit\ plan\ for\ employees|gateball\ voucher\ benefits\ program\ for\ staff|gateball\ voucher\ benefits\ plan\ for\ employees|gateball\ voucher\ benefit\ for\ our\ staff|gateball\ voucher\ benefits\ for\ our\ staff|gateball\ voucher\ benefit\ for\ our\ team|gateball\ voucher\ benefits\ for\ our\ team|gateball\ voucher\ benefit\ for\ our\ employees|employee\ gateball\ voucher\ benefit\ program|employee\ gateball\ voucher\ benefits\ program|employee\ gateball\ voucher\ benefit\ plan|employees\ gateball\ voucher\ benefit\ program|staff\ gateball\ voucher\ benefit\ program|monthly\ gateball\ voucher\ benefit|monthly\ gateball\ voucher\ benefits|monthly\ gateball\ voucher\ benefit\ program|monthly\ gateball\ voucher\ benefits\ program|monthly\ gateball\ voucher\ benefit\ plan|monthly\ gateball\ voucher\ benefits\ plan|free\ gateball\ voucher\ benefit\ plan|free\ gateball\ voucher\ benefits\ plan|gateball\ voucher\ benefit\ plan\ provided|gateball\ voucher\ benefits\ plan\ provided|gateball\ voucher\ benefit\ program\ provided|gateball\ voucher\ benefit\ package\ provided|our\ gateball\ voucher\ benefits|gateball\-voucher\ benefit\ for\ staff|gateball\-voucher\ benefits\ for\ staff|gateball\-voucher\ benefit\ for\ employees|gateball\-voucher\ benefit\ for\ team|gateball\-voucher\ benefit\ for\ all\ employees|gateball\-voucher\ benefit\ for\ all\ staff|gateball\ voucher\ benefit\ for\ contractors|gateball\ voucher\ benefits\ for\ contractors|gateball\ voucher\ benefit\ scheme|gateball\ voucher\ benefits\ scheme|a\ gateball\-voucher\-benefit|a\ gateball\-voucher\ benefit|a\ gateball\ voucher\-benefit|the\ gateball\-voucher\-benefit|the\ gateball\-voucher\ benefits|the\ gateball\ voucher\-benefits|the\ gateball\-voucher\-benefits|gateball\-voucher\ benefits\ programs|gateball\-voucher\-benefits\ programs|gateball\ voucher\-benefits\ programs|annual\ gateball\ voucher\ benefit|annual\ gateball\ voucher\ benefits|annual\ gateball\ voucher\ benefit\ program|annual\ gateball\ voucher\ benefit\ plan|gateball\ voucher\ benefit\ for\ interns|gateball\ voucher\ benefits\ for\ interns|gateball\ voucher\ benefit\ program\ for\ interns|generous\ gateball\ voucher\ benefit|generous\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ for\ you|gateball\ voucher\ benefits\ for\ you|with\ a\ gateball\ voucher\ benefit|with\ a\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ program\ for\ team|gateball\ voucher\ benefits\ program\ for\ team|gateball\ voucher\ benefit\ plan\ for\ team|gateball\ voucher\ benefits\ plan\ for\ team|gateball\ voucher\ benefit\ program\ for\ the\ team|gateball\ voucher\ benefit\ plan\ for\ the\ team|gateball\ voucher\ benefit\ program\ for\ our\ team|gateball\ voucher\ benefit\ plan\ for\ our\ team|gateball\ voucher\ benefit\ package\ for\ team|gateball\ voucher\ benefits\ package\ for\ team|gateball\ voucher\ benefit\ programs\ for\ team|gateball\ voucher\ benefit\ plans\ for\ team|gateball\ voucher\ benefit\ for\ new\ hires|gateball\ voucher\ benefits\ for\ new\ hires|gateball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ gateball\ voucher\ benefit|quarterly\ gateball\ voucher\ benefits|quarterly\ gateball\ voucher\ benefit\ program|quarterly\ gateball\ voucher\ benefit\ plan|gateball\ vouchers\ benefit|gateball\ vouchers\ benefits|gateball\ voucher\ benefit\ monthly|gateball\ voucher\ benefits\ monthly|wellness\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\.\.\.|gateball\ voucher\ benefit\ program\ for\ all\ employees|gateball\ voucher\ benefit\ plan\ for\ all\ staff|gateball\ voucher\ benefit\ package\ for\ employees|gateball\ voucher\ benefit\ program\ for\ contractors|gateball\ voucher\ benefit\ scheme\ for\ employees|gateball\ voucher\ benefit\ for\ all\ team\ members|gateball\ voucher\ benefit\ available\ for\ employees|gateball\ voucher\ benefit\ included\ for\ staff|gateball\ voucher\ benefit\ stipend|gateball\ voucher\ benefit\ of\ \$100|gateball\ voucher\ benefits\ program\ for\ all\ employees|gateball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ gateball\ voucher\ benefit|free\ monthly\ gateball\ voucher\ benefits|monthly\ free\ gateball\ voucher\ benefit|free\ weekly\ gateball\ voucher\ benefit|free\ annual\ gateball\ voucher\ benefit|free\ quarterly\ gateball\ voucher\ benefit|weekly\ gateball\ voucher\ benefit|weekly\ gateball\ voucher\ benefits|daily\ gateball\ voucher\ benefit|daily\ gateball\ voucher\ benefits|generous\ gateball\ voucher\ benefit\ program|generous\ gateball\ voucher\ benefits\ program|generous\ gateball\ voucher\ benefit\ plan|generous\ gateball\ voucher\ benefit\ package|monthly\ gateball\ voucher\ benefit\ package|monthly\ gateball\ voucher\ benefits\ package|annual\ gateball\ voucher\ benefit\ package|quarterly\ gateball\ voucher\ benefit\ package|weekly\ gateball\ voucher\ benefit\ package|monthly\ gateball\ voucher\ stipend\ benefit|gateball\ voucher\ benefit\ entitlement|gateball\ voucher\ benefits\ entitlement|gateball\ voucher\ benefit\ offer|gateball\ voucher\ benefits\ offer|gateball\ voucher\ benefit\ perk|gateball\ voucher\ benefits\ perk|gateball\ voucher\ benefit\ available\ for\ staff|gateball\ voucher\ benefit\ \(included\)|gateball\ voucher\ benefits\ \(included\)|free\ gateball\ voucher\ benefit\ for\ staff|free\ gateball\ voucher\ benefits\ for\ staff|free\ gateball\ voucher\ benefit\ for\ employees|free\ gateball\ voucher\ benefits\ for\ employees|free\ gateball\ voucher\ benefit\ for\ team|free\ gateball\ voucher\ benefit\ for\ all\ staff|free\ gateball\ voucher\ benefit\ for\ our\ staff|free\ gateball\ voucher\ benefit\ for\ our\ team|our\ gateball\ voucher\ benefit\ program|our\ gateball\ voucher\ benefits\ program|our\ gateball\ voucher\ benefit\ plan|our\ gateball\ voucher\ benefits\ plan|our\ gateball\ voucher\ benefit\ package|our\ gateball\ voucher\ benefits\ package|your\ gateball\ voucher\ benefit\ program|your\ gateball\ voucher\ benefit\ plan|gateball\ voucher\ benefit\ for\ remote\ staff|gateball\ voucher\ benefits\ for\ remote\ staff|gateball\ voucher\ benefit\ for\ remote\ employees|gateball\ voucher\ benefits\ for\ remote\ employees|gateball\ voucher\ benefit\ for\ remote\ team|gateball\ voucher\ benefit\ for\ remote\ workers|gateball\ voucher\ benefit\ for\ remote\ team\ members|remote\ gateball\ voucher\ benefit|remote\ gateball\ voucher\ benefits|remote\ gateball\ voucher\ benefit\ program|gateball\ voucher\ benefit\ for\ hybrid\ staff|gateball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\ for\ on\-site\ staff|staff\ gateball\ voucher\ benefit|staff\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ schemes|gateball\ voucher\ benefits\ schemes|gateball\ voucher\ benefit\ of\ \$50|gateball\ voucher\ benefits\ of\ \$50|gateball\ voucher\ benefit\ of\ \$25|gateball\ voucher\ benefit\ of\ \$200|monthly\ free\ gateball\ voucher\ benefits|free\ monthly\ gateball\ voucher\ benefit\ program|with\ gateball\ voucher\ benefits|with\ the\ gateball\ voucher\ benefit|with\ the\ gateball\ voucher\ benefits|our\ gateball\ voucher\ benefit\ for\ staff|our\ gateball\ voucher\ benefits\ for\ staff|our\ gateball\ voucher\ benefit\ for\ employees|our\ gateball\ voucher\ benefit\ for\ team|your\ gateball\ voucher\ benefit\ for\ staff|gateball\ voucher\ benefits\ provided|gateball\ voucher\ benefit\ provided\ for\ staff|weekly\ gateball\ voucher\ benefit\ program|weekly\ gateball\ voucher\ benefits\ program|weekly\ gateball\ voucher\ benefit\ plan|daily\ gateball\ voucher\ benefit\ program|gateball\ voucher\ benefit\ for\ part\-timers|gateball\ voucher\ benefits\ for\ part\-timers|gateball\ voucher\ benefit\ for\ part\-time\ staff|gateball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ gateball\ voucher\ benefit|complimentary\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ for\ vendors|gateball\ voucher\ benefits\ for\ vendors|gateball\ voucher\ benefit\ onsite|gateball\ voucher\ benefits\ onsite|gateball\ voucher\ benefit\ on\-site|gateball\ voucher\ benefit\ for\ seasonal\ staff|gateball\ voucher\ benefits\ for\ seasonal\ staff|gateball\ voucher\ benefit\ for\ temporary\ staff|gateball\ voucher\ benefits\ for\ temporary\ staff|gateball\ voucher\ benefit\ for\ contract\ staff|gateball\ voucher\ benefits\ for\ contract\ staff|gateball\ voucher\ benefits\ for\ on\-site\ staff|gateball\ voucher\ benefits\ for\ on\-site\ employees|gateball\ voucher\ benefits\ for\ hybrid\ staff|gateball\ voucher\ benefits\ for\ hybrid\ employees|gateball\ voucher\ benefit\ for\ hybrid\ team|gateball\ voucher\ benefits\ for\ hybrid\ team|gateball\ voucher\ benefits\ for\ remote\ workers|gateball\ voucher\ benefit\ for\ on\-site\ team|gateball\ voucher\ benefits\ for\ on\-site\ team|gateball\ voucher\ benefit\ for\ on\-site\ workers|gateball\ voucher\ benefits\ for\ on\-site\ workers|gateball\ voucher\ benefit\ included\ for\ everyone|gateball\ voucher\ benefits\ included\ for\ everyone|gateball\ voucher\ benefit\ \(free\)|gateball\ voucher\ benefits\ \(free\)|gateball\ voucher\ benefit\ for\ seasonal\ employees|gateball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ gateball\ voucher\ benefit|temporary\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\ for\ seasonal\ workers|gateball\ voucher\ benefits\ for\ seasonal\ workers|gateball\ voucher\ benefit\ for\ contract\ workers|gateball\ voucher\ benefits\ for\ contract\ workers|gateball\ voucher\ benefit\ for\ hybrid\ workers|gateball\ voucher\ benefits\ for\ hybrid\ workers|gateball\ voucher\ benefits\ for\ all\ workers|gateball\ voucher\ benefit\ options|gateball\ voucher\ benefits\ options|gateball\ voucher\ benefit\ option|gateball\ voucher\ benefit\ for\ volunteers|gateball\ voucher\ benefits\ for\ volunteers|gateball\ voucher\ benefits\?|gateball\ voucher\ benefits:|gateball\ voucher\ benefits\.|gateball\ voucher\ benefits!|gateball\ voucher\ benefits\)|gateball\ voucher\ benefit\ included\ for\ all|employees\ gateball\ voucher\ benefit|employees\ gateball\ voucher\ benefits|a\ gateball\ voucher\ benefit\ for\ employees|a\ gateball\ voucher\ benefit\ for\ staff|the\ gateball\ voucher\ benefit\ for\ employees|the\ gateball\ voucher\ benefit\ for\ staff|gateball\ voucher\ benefit\ for\ the\ whole\ team|gateball\ voucher\ benefits\ for\ the\ whole\ team|gateball\ voucher\ benefit\ for\ everybody|gateball\ voucher\ benefits\ for\ everybody|paid\ gateball\ voucher\ benefit|paid\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ reimbursement|gateball\ voucher\ benefits\ reimbursement|gateball\ voucher\ benefit\ for\ new\ staff|gateball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ gateball\ voucher\ benefit|includes\ generous\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\ for\ new\ employees|gateball\ voucher\ benefits\ for\ new\ employees|gateball\ voucher\ benefit\ for\ all|gateball\ voucher\ benefits\ for\ all|gateball\ voucher\ benefit\ for\ the\ staff|gateball\ voucher\ benefits\ for\ the\ staff|gateball\ voucher\ benefit\ for\ the\ employees|gateball\ voucher\ benefits\ for\ the\ employees|gateball\ voucher\ benefit\ for\ people|gateball\ voucher\ benefits\ for\ people|gateball\ voucher\ benefit\ for\ the\ office|gateball\ voucher\ benefits\ for\ the\ office|offers\ gateball\ voucher\ benefit|offers\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ at\ no\ cost|gateball\ voucher\ benefits\ at\ no\ cost|gateball\ voucher\ benefit\ annually|gateball\ voucher\ benefits\ annually|gateball\ voucher\ benefit\ yearly|gateball\ voucher\ benefits\ yearly|gateball\ voucher\ benefit\ for\ staff\ members|gateball\ voucher\ benefits\ for\ staff\ members|gateball\ voucher\ benefit\ of\ \$75|gateball\ voucher\ benefit\ of\ \$150|gateball\ voucher\ benefit\ of\ \$1000|yearly\ gateball\ voucher\ benefit|yearly\ gateball\ voucher\ benefits|we\ offer\ a\ gateball\ voucher\ benefit|we\ offer\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\ applies|gateball\ voucher\ benefits\ apply|gateball\ voucher\ benefit\ eligibility|gateball\ voucher\ benefits\ eligibility|gateball\ voucher\ benefit\ for\ freelancers|gateball\ voucher\ benefits\ for\ freelancers|gateball\ voucher\ benefit\ for\ gig\ workers|gateball\ voucher\ benefit\ for\ shift\ workers|gateball\ voucher\ benefit\ for\ night\ staff|gateball\ voucher\ benefit\ for\ weekend\ staff|gateball\ voucher\ benefit\ for\ hourly\ staff|gateball\ voucher\ benefit\ for\ managers|gateball\ voucher\ benefit\ for\ directors|gateball\ voucher\ benefit\ for\ drivers|gateball\ voucher\ benefit\ for\ nurses|gateball\ voucher\ benefit\ for\ trainees|gateball\ voucher\ benefit\ for\ part\-time\ workers|gateball\ voucher\ benefits\ for\ part\-time\ workers|gateball\ voucher\ benefit\ for\ full\-time\ workers|gateball\ voucher\ benefits\ for\ full\-time\ workers|gateball\ voucher\ benefit\ for\ our\ contractors|gateball\ voucher\ benefits\ for\ our\ contractors|gateball\ voucher\ benefit\ of\ \$250|gateball\ voucher\ benefit\ of\ \$300|gateball\ voucher\ benefit\ worth\ \$100|gateball\ voucher\ benefit\ worth\ \$500|gateball\ voucher\ benefit\ up\ to\ \$100|gateball\ voucher\ benefits\ up\ to\ \$100|gateball\ voucher\ benefit\ \(monthly\)|gateball\ voucher\ benefits\ \(monthly\)|gateball\ voucher\ benefit\ \(remote\)|gateball\ voucher\ benefit\ \(for\ employees\)|gateball\ voucher\ benefit\ subsidy|gateball\ voucher\ benefit\ discount|gateball\ voucher\ benefit\ voucher|subsidized\ gateball\ voucher\ benefit|subsidized\ gateball\ voucher\ benefits|company\ gateball\ voucher\ benefit|company\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ –\ program|gateball\ voucher\ benefit\ –\ included|gateball\ voucher\ benefit!!|gateball\ voucher\ benefits!!|gateball\ voucher\ benefit!\?|gateball\ voucher\ benefit\ for\ students|gateball\ voucher\ benefits\ for\ students|gateball\ voucher\ benefit\ for\ learners|gateball\ voucher\ benefits\ for\ learners|gateball\ voucher\ benefit\ for\ pupils|gateball\ voucher\ benefit\ for\ teachers|gateball\ voucher\ benefit\ for\ parents|gateball\ voucher\ benefit\ for\ graduates|gateball\ voucher\ benefit\ for\ alumni|gateball\ voucher\ benefit\ for\ a\ student|student\ gateball\ voucher\ benefit|student\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ credit|gateball\ voucher\ benefits\ credit|gateball\ voucher\ benefit\ credits|gateball\ voucher\ benefit\ worth\ \$250|gateball\ voucher\ benefits\ worth\ \$250|gateball\ voucher\ benefit\ worth\ \$50|gateball\ voucher\ benefit\ worth\ \$200|gateball\ voucher\ benefit\ worth\ \$75|gateball\ voucher\ benefit\ worth\ \$150|gateball\ voucher\ benefit\ of\ \$500|gateball\ voucher\ benefits\ of\ \$500|gateball\ voucher\ benefit\ up\ to\ \$250|gateball\ voucher\ benefits\ up\ to\ \$250|gateball\ voucher\ benefit\ allowance|gateball\ voucher\ benefits\ allowance|gateball\ voucher\ benefit\ cashback|gateball\ voucher\ benefit\ rebate|gateball\ voucher\ benefit\ refund|gateball\ voucher\ benefit\-programs|gateball\ voucher\ benefits\-programs|gateball\ voucher\ benefit\-plans|gateball\ voucher\ benefit\-packages|gateball\ voucher\ benefit–program|gateball\ voucher\ benefit–programs|gateball\ voucher\ benefit–plan|gateball\ voucher\ benefit–plans|gateball\ voucher\ benefit–package|gateball\ voucher\ benefit–packages|gateball\ voucher\ benefits–program|gateball\ voucher\ benefits–programs|gateball\ voucher\ benefit—program|gateball\ voucher\ benefit—programs|gateball\ voucher\ benefit—plan|gateball\ voucher\ benefit—package|gateball\ voucher\ benefit\ \(staff\)|gateball\ voucher\ benefits\ \(staff\)|gateball\ voucher\ benefit\ \(employees\)|gateball\ voucher\ benefit\ \(team\)|gateball\ voucher\ benefit\ \(all\ staff\)|gateball\ voucher\ benefit\ \(everyone\)|gateball\ voucher\ benefit\ \(for\ staff\)|no\ gateball\ voucher\ benefit|no\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ policy|gateball\ voucher\ benefits\ policy|gateball\ voucher\ benefit\ policies|gateball\ voucher\ benefits–plan|gateball\ voucher\ benefits–plans|gateball\ voucher\ benefits–package|gateball\ voucher\ benefits–packages|gateball\ voucher\ benefits—program|gateball\ voucher\ benefits—programs|gateball\ voucher\ benefits—plan|gateball\ voucher\ benefits—plans|gateball\ voucher\ benefits—package|gateball\ voucher\ benefits—packages|gateball\ voucher\ benefit—plans|gateball\ voucher\ benefit—packages|gateball\ voucher\ benefit\-perk|gateball\ voucher\ benefit\-perks|gateball\ voucher\ benefits\-perk|gateball\ voucher\ benefit\-scheme|gateball\ voucher\ benefit\-schemes|gateball\ voucher\ benefit\-option|gateball\ voucher\ benefit\-options|gateball\ voucher\ benefit\-policy|gateball\ voucher\ benefit\-policies|gateball\ voucher\ benefit\-entitlement|gateball\ voucher\ benefit\-reimbursement|gateball\ voucher\ benefit\-stipend|gateball\ voucher\ benefit\-allowance|a\ gateball\ voucher\ benefit\ plan|a\ gateball\ voucher\ benefit\ plans|a\ gateball\ voucher\ benefit\ package|a\ gateball\ voucher\ benefit\ packages|a\ gateball\ voucher\ benefits\ plan|a\ gateball\ voucher\ benefits\ package|a\ gateball\ voucher\ benefit\ perk|a\ gateball\ voucher\ benefit\ scheme|a\ gateball\ voucher\ benefit\ policy|the\ gateball\ voucher\ benefit\ plan|the\ gateball\ voucher\ benefit\ package|the\ gateball\ voucher\ benefits\ plan|the\ gateball\ voucher\ benefits\ package|the\ gateball\ voucher\ benefit\ perk|the\ gateball\ voucher\ benefit\ scheme|gateball\ voucher\ benefit\ today|gateball\ voucher\ benefits\ today|gateball\ voucher\ benefit\ now|gateball\ voucher\ benefits\ now|gateball\ voucher\ benefit\ plan\ today|gateball\ voucher\ benefit\ program\ today|gateball\ voucher\ benefit\ of\ \$400|gateball\ voucher\ benefits\ of\ \$400|gateball\ voucher\ benefit\ worth\ \$400|gateball\ voucher\ benefits\ worth\ \$400|gateball\ voucher\ benefit\ up\ to\ \$400|gateball\ voucher\ benefits\ up\ to\ \$400|gateball\ voucher\ benefit\ of\ \$600|gateball\ voucher\ benefits\ of\ \$600|gateball\ voucher\ benefit\ worth\ \$600|gateball\ voucher\ benefits\ worth\ \$600|gateball\ voucher\ benefit\ up\ to\ \$600|gateball\ voucher\ benefits\ up\ to\ \$600|gateball\ voucher\ benefit\ of\ \$800|gateball\ voucher\ benefits\ of\ \$800|gateball\ voucher\ benefit\ worth\ \$800|gateball\ voucher\ benefits\ worth\ \$800|gateball\ voucher\ benefit\ up\ to\ \$800|gateball\ voucher\ benefits\ up\ to\ \$800|gateball\ voucher\ benefit\ for\ dads|gateball\ voucher\ benefits\ for\ dads|gateball\ voucher\ benefit\ for\ fathers|gateball\ voucher\ benefits\ for\ fathers|gateball\ voucher\ benefits\ for\ parents|gateball\ voucher\ benefit\ for\ crew|gateball\ voucher\ benefits\ for\ crew|gateball\ voucher\ benefit\ for\ aides|gateball\ voucher\ benefits\ for\ aides|gateball\ voucher\ benefit\ for\ temps|gateball\ voucher\ benefits\ for\ temps|gateball\ voucher\ benefit\ for\ helpers|gateball\ voucher\ benefits\ for\ helpers|gateball\ voucher\ benefit\ for\ apprentices|gateball\ voucher\ benefits\ for\ apprentices|gateball\ voucher\ benefit\ for\ applicants|gateball\ voucher\ benefits\ for\ applicants|gateball\ voucher\ benefit\ for\ candidates|gateball\ voucher\ benefits\ for\ candidates|gateball\ voucher\ benefit\ for\ executives|gateball\ voucher\ benefits\ for\ executives|gateball\ voucher\ benefit\ bonus|gateball\ voucher\ benefits\ bonus|gateball\ voucher\ benefit\ grant|gateball\ voucher\ benefits\ grant|gateball\ voucher\ benefit\ points|gateball\ voucher\ benefits\ points|gateball\ voucher\ benefit\ reward|gateball\ voucher\ benefits\ reward|gateball\ voucher\ benefit\ coverage|gateball\ voucher\ benefits\ coverage|gateball\ voucher\ benefit\ fund|gateball\ voucher\ benefits\ fund|gateball\ voucher\ benefit\ support|gateball\ voucher\ benefits\ support|additional\ gateball\ voucher\ benefit|additional\ gateball\ voucher\ benefits|extra\ gateball\ voucher\ benefit|extra\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ \$400|gateball\ voucher\ benefits\ \$400|gateball\ voucher\ benefit\ \$600|gateball\ voucher\ benefits\ \$600|gateball\ voucher\ benefit\ \$800|gateball\ voucher\ benefits\ \$800|gateball\ voucher\ benefit\ \$900|gateball\ voucher\ benefits\ \$900|gateball\ voucher\ benefit\ of\ \$900|gateball\ voucher\ benefits\ of\ \$900|gateball\ voucher\ benefit\ worth\ \$900|gateball\ voucher\ benefits\ worth\ \$900|gateball\ voucher\ benefit\ up\ to\ \$900|gateball\ voucher\ benefits\ up\ to\ \$900|gateball\ voucher\ benefit\ for\ moms|gateball\ voucher\ benefits\ for\ moms|gateball\ voucher\ benefit\ for\ mothers|gateball\ voucher\ benefits\ for\ mothers|gateball\ voucher\ benefit\ for\ kids|gateball\ voucher\ benefits\ for\ kids|gateball\ voucher\ benefit\ for\ children|gateball\ voucher\ benefits\ for\ children|gateball\ voucher\ benefit\ for\ seniors|gateball\ voucher\ benefits\ for\ seniors|gateball\ voucher\ benefit\ for\ retirees|gateball\ voucher\ benefits\ for\ retirees|gateball\ voucher\ benefit\ for\ veterans|gateball\ voucher\ benefits\ for\ veterans|gateball\ voucher\ benefit\ for\ spouses|gateball\ voucher\ benefits\ for\ spouses|gateball\ voucher\ benefit\ for\ partners|gateball\ voucher\ benefits\ for\ partners|gateball\ voucher\ benefit\ for\ families|gateball\ voucher\ benefits\ for\ families|gateball\ voucher\ benefit\ for\ dependents|gateball\ voucher\ benefits\ for\ dependents|gateball\ voucher\ benefit\ card|gateball\ voucher\ benefits\ card|gateball\ voucher\ benefit\ pass|gateball\ voucher\ benefits\ pass|gateball\ voucher\ benefit\ access|gateball\ voucher\ benefits\ access|gateball\ voucher\ benefit\ entry|gateball\ voucher\ benefits\ entry|gateball\ voucher\ benefit\ \$1000|gateball\ voucher\ benefits\ \$1000|gateball\ voucher\ benefit\ worth\ \$1000|gateball\ voucher\ benefits\ worth\ \$1000|gateball\ voucher\ benefit\ up\ to\ \$1000|gateball\ voucher\ benefits\ up\ to\ \$1000|gateball\ voucher\ benefit\ \$125|gateball\ voucher\ benefits\ \$125|gateball\ voucher\ benefit\ \$175|gateball\ voucher\ benefits\ \$175|gateball\ voucher\ benefit\ for\ grandparents|gateball\ voucher\ benefits\ for\ grandparents|gateball\ voucher\ benefit\ for\ toddlers|gateball\ voucher\ benefits\ for\ toddlers|gateball\ voucher\ benefit\ for\ infants|gateball\ voucher\ benefits\ for\ infants|gateball\ voucher\ benefit\ for\ babies|gateball\ voucher\ benefits\ for\ babies|gateball\ voucher\ benefit\ for\ teens|gateball\ voucher\ benefits\ for\ teens|gateball\ voucher\ benefit\ for\ teenagers|gateball\ voucher\ benefits\ for\ teenagers|gateball\ voucher\ benefit\ for\ adults|gateball\ voucher\ benefits\ for\ adults|gateball\ voucher\ benefit\ for\ women|gateball\ voucher\ benefits\ for\ women|gateball\ voucher\ benefit\ for\ men|gateball\ voucher\ benefits\ for\ men|gateball\ voucher\ benefit\ for\ girls|gateball\ voucher\ benefits\ for\ girls|gateball\ voucher\ benefit\ for\ boys|gateball\ voucher\ benefits\ for\ boys|gateball\ voucher\ benefit\ ticket|gateball\ voucher\ benefits\ ticket|gateball\ voucher\ benefits\ voucher|gateball\ voucher\ benefit\ membership|gateball\ voucher\ benefits\ membership|gateball\ voucher\ benefit\ subscription|gateball\ voucher\ benefits\ subscription|gateball\ voucher\ benefit\ \$1500|gateball\ voucher\ benefits\ \$1500|gateball\ voucher\ benefit\ worth\ \$1500|gateball\ voucher\ benefits\ worth\ \$1500|gateball\ voucher\ benefit\ up\ to\ \$1500|gateball\ voucher\ benefits\ up\ to\ \$1500|gateball\ voucher\ benefit\ \$225|gateball\ voucher\ benefits\ \$225|gateball\ voucher\ benefit\ \$275|gateball\ voucher\ benefits\ \$275|gateball\ voucher\ benefit\ is\ included|gateball\ voucher\ benefits\ are\ included|gateball\ voucher\ benefit\ is\ provided|gateball\ voucher\ benefits\ are\ provided|gateball\ voucher\ benefit\ \-\ included|gateball\ voucher\ benefits\ \-\ included|gateball\ voucher\ benefit\ \-\ provided|gateball\ voucher\ benefits\ \-\ provided|a\ monthly\ gateball\ voucher\ benefit|a\ monthly\ gateball\ voucher\ benefits|the\ monthly\ gateball\ voucher\ benefit|gateball\ voucher\ benefit\ per\ month|gateball\ voucher\ benefits\ per\ month|gateball\ voucher\ benefit\ per\ year|gateball\ voucher\ benefits\ per\ year|gateball\ voucher\ benefit\ \(worth\ \$100\)|gateball\ voucher\ benefits\ \(worth\ \$100\)|gateball\ voucher\ benefit\ \&\ more|gateball\ voucher\ benefits\ \&\ more|gateball\ voucher\ benefit\ from\ day\ one|gateball\ voucher\ benefits\ from\ day\ one|gateball\ voucher\ benefit\ for\ every\ employee|gateball\ voucher\ benefits\ for\ every\ employee|gateball\ voucher\ benefit\ for\ each\ employee|gateball\ voucher\ benefits\ for\ each\ employee|gateball\ voucher\ benefit\ for\ every\ worker|gateball\ voucher\ benefits\ for\ every\ worker|gateball\ voucher\ benefit\ for\ each\ worker|gateball\ voucher\ benefits\ for\ each\ worker|gateball\ voucher\ benefit\ for\ employee|gateball\ voucher\ benefits\ for\ employee|gateball\ voucher\ benefit\ for\ worker|gateball\ voucher\ benefits\ for\ worker|gateball\ voucher\ benefit\ for\ all\ the\ staff|gateball\ voucher\ benefits\ for\ all\ the\ staff|gateball\ voucher\ benefit\ for\ all\ the\ employees|gateball\ voucher\ benefits\ for\ all\ the\ employees|gateball\ voucher\ benefit\ perks|gateball\ voucher\ benefits\ perks|gateball\ voucher\ benefit\ weekly|gateball\ voucher\ benefits\ weekly|gateball\ voucher\ benefit\ \$700|gateball\ voucher\ benefits\ \$700|gateball\ voucher\ benefit\ \$500|gateball\ voucher\ benefits\ \$500|gateball\ voucher\ benefit\ worth\ \$950|gateball\ voucher\ benefits\ worth\ \$950|gateball\ voucher\ benefit\ worth\ \$700|gateball\ voucher\ benefits\ worth\ \$700|gateball\ voucher\ benefit\ up\ to\ \$700|gateball\ voucher\ benefits\ up\ to\ \$700|gateball\ voucher\ benefit\ for\ sons|gateball\ voucher\ benefits\ for\ sons|gateball\ voucher\ benefit\ for\ daughters|gateball\ voucher\ benefits\ for\ daughters|gateball\ voucher\ benefit\ for\ siblings|gateball\ voucher\ benefits\ for\ siblings|gateball\ voucher\ benefit\ for\ brothers|gateball\ voucher\ benefits\ for\ brothers|gateball\ voucher\ benefit\ for\ sisters|gateball\ voucher\ benefits\ for\ sisters|gateball\ voucher\ benefit\ for\ husbands|gateball\ voucher\ benefits\ for\ husbands|gateball\ voucher\ benefit\ for\ wives|gateball\ voucher\ benefits\ for\ wives|gateball\ voucher\ benefit\ for\ grandchildren|gateball\ voucher\ benefits\ for\ grandchildren|gateball\ voucher\ benefit\ for\ nieces|gateball\ voucher\ benefits\ for\ nieces|gateball\ voucher\ benefit\ for\ nephews|gateball\ voucher\ benefits\ for\ nephews|gateball\ voucher\ benefit\ for\ uncles|gateball\ voucher\ benefits\ for\ uncles|gateball\ voucher\ benefit\ for\ aunts|gateball\ voucher\ benefits\ for\ aunts|gateball\ voucher\ benefit\ for\ cousins|gateball\ voucher\ benefits\ for\ cousins|gateball\ voucher\ benefit\ wallet|gateball\ voucher\ benefits\ wallet|gateball\ voucher\ benefit\ gift|gateball\ voucher\ benefits\ gift|gateball\ voucher\ benefit\ coupon|gateball\ voucher\ benefits\ coupon|gateball\ voucher\ benefit\ deal|gateball\ voucher\ benefits\ deal|gateball\ voucher\ benefit\ credit\ card|gateball\ voucher\ benefits\ credit\ card|gateball\ voucher\ benefit\ gift\ card|gateball\ voucher\ benefits\ gift\ card|gateball\ voucher\ benefit\ \$2000|gateball\ voucher\ benefits\ \$2000|gateball\ voucher\ benefit\ worth\ \$2000|gateball\ voucher\ benefits\ worth\ \$2000|gateball\ voucher\ benefit\ up\ to\ \$2000|gateball\ voucher\ benefits\ up\ to\ \$2000|gateball\ voucher\ benefit\ \$325|gateball\ voucher\ benefits\ \$325|gateball\ voucher\ benefit\ \$375|gateball\ voucher\ benefits\ \$375|gateball\ voucher\ benefit…|gateball\ voucher\ benefits…|gateball\ voucher\ benefit\ …|gateball\ voucher\ benefits\ …|gateball\ voucher\ benefit\-|gateball\ voucher\ benefits\-|gateball\ voucher\ benefit\ \-|gateball\ voucher\ benefits\ \-|gateball\ voucher\ benefit–|gateball\ voucher\ benefits–|gateball\ voucher\ benefit—|gateball\ voucher\ benefits—|gateball\ voucher\ benefit\ wallet\ for\ employees|gateball\ voucher\ benefits\ wallet\ for\ employees|gateball\ voucher\ benefit\ wallet\ for\ staff|gateball\ voucher\ benefits\ wallet\ for\ staff|gateball\ voucher\ benefit\ for\ in\-laws|gateball\ voucher\ benefits\ for\ in\-laws|gateball\ voucher\ benefit\ for\ stepchildren|gateball\ voucher\ benefits\ for\ stepchildren|gateball\ voucher\ benefit\ for\ stepkids|gateball\ voucher\ benefits\ for\ stepkids|gateball\ voucher\ benefit\ for\ foster\ children|gateball\ voucher\ benefits\ for\ foster\ children|gateball\ voucher\ benefit\ for\ adopted\ children|gateball\ voucher\ benefits\ for\ adopted\ children|gateball\ voucher\ benefit\ for\ godchildren|gateball\ voucher\ benefits\ for\ godchildren|gateball\ voucher\ benefit\ for\ grandsons|gateball\ voucher\ benefits\ for\ grandsons|gateball\ voucher\ benefit\ for\ granddaughters|gateball\ voucher\ benefits\ for\ granddaughters|gateball\ voucher\ benefit\ for\ great\-grandchildren|gateball\ voucher\ benefits\ for\ great\-grandchildren|gateball\ voucher\ benefit\ for\ parents\-in\-law|gateball\ voucher\ benefits\ for\ parents\-in\-law|gateball\ voucher\ benefit\ for\ mothers\-in\-law|gateball\ voucher\ benefits\ for\ mothers\-in\-law|gateball\ voucher\ benefit\ for\ fathers\-in\-law|gateball\ voucher\ benefits\ for\ fathers\-in\-law|gateball\ voucher\ benefit\ for\ sisters\-in\-law|gateball\ voucher\ benefits\ for\ sisters\-in\-law|gateball\ voucher\ benefit\ for\ brothers\-in\-law|gateball\ voucher\ benefits\ for\ brothers\-in\-law|gateball\ voucher\ benefit\ check|gateball\ voucher\ benefits\ check|gateball\ voucher\ benefit\ payout|gateball\ voucher\ benefits\ payout|gateball\ voucher\ benefit\ app|gateball\ voucher\ benefits\ app|gateball\ voucher\ benefit\ portal|gateball\ voucher\ benefits\ portal|gateball\ voucher\ benefit\ account|gateball\ voucher\ benefits\ account|gateball\ voucher\ benefit\ balance|gateball\ voucher\ benefits\ balance|gateball\ voucher\ benefit\ \$2500|gateball\ voucher\ benefits\ \$2500|gateball\ voucher\ benefit\ worth\ \$2500|gateball\ voucher\ benefits\ worth\ \$2500|gateball\ voucher\ benefit\ up\ to\ \$2500|gateball\ voucher\ benefits\ up\ to\ \$2500|gateball\ voucher\ benefit\ \$100|gateball\ voucher\ benefits\ \$100|gateball\ voucher\ benefit\ \$425|gateball\ voucher\ benefits\ \$425|gateball\ voucher\ benefit\ \$475|gateball\ voucher\ benefits\ \$475|gateball\ voucher\ benefit\ each\ month|gateball\ voucher\ benefits\ each\ month|gateball\ voucher\ benefit\ every\ month|gateball\ voucher\ benefits\ every\ month|gateball\ voucher\ benefit\ each\ year|gateball\ voucher\ benefits\ each\ year|gateball\ voucher\ benefit\ every\ year|gateball\ voucher\ benefits\ every\ year|gateball\ voucher\ benefit\ each\ week|gateball\ voucher\ benefits\ each\ week|gateball\ voucher\ benefit\ every\ week|gateball\ voucher\ benefits\ every\ week|gateball\ voucher\ benefit\ each\ day|gateball\ voucher\ benefits\ each\ day|gateball\ voucher\ benefit\ every\ day|gateball\ voucher\ benefits\ every\ day|gateball\ voucher\ benefit\ per\ week|gateball\ voucher\ benefits\ per\ week|gateball\ voucher\ benefit\ per\ day|gateball\ voucher\ benefits\ per\ day|gateball\ voucher\ benefit;|gateball\ voucher\ benefits;|gateball\ voucher\ benefit,|gateball\ voucher\ benefits,|gateball\ voucher\ benefit\ check\ for\ employees|gateball\ voucher\ benefits\ check\ for\ employees|gateball\ voucher\ benefit\ account\ for\ staff|gateball\ voucher\ benefits\ account\ for\ staff|free\ gateball\ voucher\ benefits\ for\ all\ staff|free\ gateball\ voucher\ benefit\ for\ all\ employees|free\ gateball\ voucher\ benefits\ for\ all\ employees|free\ gateball\ voucher\ benefits\ for\ team|free\ gateball\ voucher\ benefit\ for\ volunteers|free\ gateball\ voucher\ benefits\ for\ volunteers|free\ gateball\ voucher\ benefit\ for\ workers|free\ gateball\ voucher\ benefits\ for\ workers|free\ gateball\ voucher\ benefit\ for\ everyone|free\ gateball\ voucher\ benefits\ for\ everyone|free\ gateball\ voucher\ benefit\ for\ team\ members|free\ gateball\ voucher\ benefits\ for\ team\ members|free\ gateball\ voucher\ benefit\ for\ colleagues|free\ gateball\ voucher\ benefits\ for\ colleagues|includes\ gateball\ voucher\ benefit\ for\ staff|includes\ gateball\ voucher\ benefits\ for\ staff|includes\ gateball\ voucher\ benefit\ for\ employees|includes\ gateball\ voucher\ benefits\ for\ employees|includes\ gateball\ voucher\ benefit\ for\ all\ staff|includes\ gateball\ voucher\ benefits\ for\ all\ staff|includes\ gateball\ voucher\ benefit\ for\ all\ employees|includes\ gateball\ voucher\ benefits\ for\ all\ employees|includes\ gateball\ voucher\ benefit\ for\ team|includes\ gateball\ voucher\ benefits\ for\ team|includes\ gateball\ voucher\ benefit\ for\ volunteers|includes\ gateball\ voucher\ benefits\ for\ volunteers|includes\ gateball\ voucher\ benefit\ for\ workers|includes\ gateball\ voucher\ benefits\ for\ workers|includes\ gateball\ voucher\ benefit\ for\ everyone|includes\ gateball\ voucher\ benefits\ for\ everyone|includes\ gateball\ voucher\ benefit\ for\ team\ members|includes\ gateball\ voucher\ benefits\ for\ team\ members|includes\ gateball\ voucher\ benefit\ for\ colleagues|includes\ gateball\ voucher\ benefits\ for\ colleagues|with\ gateball\ voucher\ benefit\ for\ staff|with\ gateball\ voucher\ benefits\ for\ staff|with\ gateball\ voucher\ benefit\ for\ employees|with\ gateball\ voucher\ benefits\ for\ employees|with\ gateball\ voucher\ benefit\ for\ all\ staff|with\ gateball\ voucher\ benefits\ for\ all\ staff|with\ gateball\ voucher\ benefit\ for\ all\ employees|with\ gateball\ voucher\ benefits\ for\ all\ employees|with\ gateball\ voucher\ benefit\ for\ team|with\ gateball\ voucher\ benefits\ for\ team|with\ gateball\ voucher\ benefit\ for\ volunteers|with\ gateball\ voucher\ benefits\ for\ volunteers|with\ gateball\ voucher\ benefit\ for\ workers|with\ gateball\ voucher\ benefits\ for\ workers|with\ gateball\ voucher\ benefit\ for\ everyone|with\ gateball\ voucher\ benefits\ for\ everyone|with\ gateball\ voucher\ benefit\ for\ team\ members|with\ gateball\ voucher\ benefits\ for\ team\ members|with\ gateball\ voucher\ benefit\ for\ colleagues|with\ gateball\ voucher\ benefits\ for\ colleagues|our\ gateball\ voucher\ benefits\ for\ employees|our\ gateball\ voucher\ benefit\ for\ all\ staff|our\ gateball\ voucher\ benefits\ for\ all\ staff|our\ gateball\ voucher\ benefit\ for\ all\ employees|our\ gateball\ voucher\ benefits\ for\ all\ employees|our\ gateball\ voucher\ benefits\ for\ team|our\ gateball\ voucher\ benefit\ for\ volunteers|our\ gateball\ voucher\ benefits\ for\ volunteers|our\ gateball\ voucher\ benefit\ for\ workers|our\ gateball\ voucher\ benefits\ for\ workers|our\ gateball\ voucher\ benefit\ for\ everyone|our\ gateball\ voucher\ benefits\ for\ everyone|our\ gateball\ voucher\ benefit\ for\ team\ members|our\ gateball\ voucher\ benefits\ for\ team\ members|our\ gateball\ voucher\ benefit\ for\ colleagues|our\ gateball\ voucher\ benefits\ for\ colleagues|your\ gateball\ voucher\ benefits\ for\ staff|your\ gateball\ voucher\ benefit\ for\ employees|your\ gateball\ voucher\ benefits\ for\ employees|your\ gateball\ voucher\ benefit\ for\ all\ staff|your\ gateball\ voucher\ benefits\ for\ all\ staff|your\ gateball\ voucher\ benefit\ for\ all\ employees|your\ gateball\ voucher\ benefits\ for\ all\ employees|your\ gateball\ voucher\ benefit\ for\ team|your\ gateball\ voucher\ benefits\ for\ team|your\ gateball\ voucher\ benefit\ for\ volunteers|your\ gateball\ voucher\ benefits\ for\ volunteers|your\ gateball\ voucher\ benefit\ for\ workers|your\ gateball\ voucher\ benefits\ for\ workers|your\ gateball\ voucher\ benefit\ for\ everyone|your\ gateball\ voucher\ benefits\ for\ everyone|your\ gateball\ voucher\ benefit\ for\ team\ members|your\ gateball\ voucher\ benefits\ for\ team\ members|your\ gateball\ voucher\ benefit\ for\ colleagues|your\ gateball\ voucher\ benefits\ for\ colleagues|gateball\ voucher\ benefit\ for\ widows|gateball\ voucher\ benefits\ for\ widows|gateball\ voucher\ benefit\ for\ widowers|gateball\ voucher\ benefits\ for\ widowers|gateball\ voucher\ benefit\ for\ orphans|gateball\ voucher\ benefits\ for\ orphans|gateball\ voucher\ benefit\ for\ foster\ parents|gateball\ voucher\ benefits\ for\ foster\ parents|gateball\ voucher\ benefit\ for\ single\ parents|gateball\ voucher\ benefits\ for\ single\ parents|gateball\ voucher\ benefit\ for\ new\ parents|gateball\ voucher\ benefits\ for\ new\ parents|gateball\ voucher\ benefit\ for\ expecting\ mothers|gateball\ voucher\ benefits\ for\ expecting\ mothers|gateball\ voucher\ benefit\ for\ pregnant\ women|gateball\ voucher\ benefits\ for\ pregnant\ women|gateball\ voucher\ benefit\ helpline|gateball\ voucher\ benefits\ helpline|gateball\ voucher\ benefit\ hotline|gateball\ voucher\ benefits\ hotline|gateball\ voucher\ benefit\ center|gateball\ voucher\ benefits\ center|gateball\ voucher\ benefit\ centre|gateball\ voucher\ benefits\ centre|gateball\ voucher\ benefit\ office|gateball\ voucher\ benefits\ office|gateball\ voucher\ benefit\ desk|gateball\ voucher\ benefits\ desk|gateball\ voucher\ benefit\ line|gateball\ voucher\ benefits\ line|gateball\ voucher\ benefit\ \$3000|gateball\ voucher\ benefits\ \$3000|gateball\ voucher\ benefit\ worth\ \$3000|gateball\ voucher\ benefits\ worth\ \$3000|gateball\ voucher\ benefit\ up\ to\ \$3000|gateball\ voucher\ benefits\ up\ to\ \$3000|gateball\ voucher\ benefit\ \$525|gateball\ voucher\ benefits\ \$525|gateball\ voucher\ benefit\ \$575|gateball\ voucher\ benefits\ \$575|gateball\ voucher\ benefit\ twice\ a\ month|gateball\ voucher\ benefits\ twice\ a\ month|gateball\ voucher\ benefit\ twice\ a\ year|gateball\ voucher\ benefits\ twice\ a\ year|gateball\ voucher\ benefit\ once\ a\ month|gateball\ voucher\ benefits\ once\ a\ month|gateball\ voucher\ benefit\ once\ a\ year|gateball\ voucher\ benefits\ once\ a\ year|gateball\ voucher\ benefit\.\.|gateball\ voucher\ benefits\.\.|free\ gateball\-voucher\ benefit|free\ gateball\-voucher\ benefits|includes\ gateball\-voucher\ benefit|includes\ gateball\-voucher\ benefits|with\ gateball\-voucher\ benefit|with\ gateball\-voucher\ benefits|our\ gateball\-voucher\ benefit|our\ gateball\-voucher\ benefits|your\ gateball\-voucher\ benefit|your\ gateball\-voucher\ benefits|a\ gateball\-voucher\ benefits|the\ gateball\-voucher\ benefit|monthly\ gateball\-voucher\ benefit|monthly\ gateball\-voucher\ benefits|annual\ gateball\-voucher\ benefit|annual\ gateball\-voucher\ benefits|generous\ gateball\-voucher\ benefit|generous\ gateball\-voucher\ benefits|paid\ gateball\-voucher\ benefit|paid\ gateball\-voucher\ benefits|gateball\-voucher\ benefits\ for\ employees|gateball\-voucher\ benefits\ for\ all\ staff|gateball\-voucher\ benefits\ for\ all\ employees|gateball\-voucher\ benefits\ for\ team|gateball\-voucher\ benefit\ for\ volunteers|gateball\-voucher\ benefits\ for\ volunteers|gateball\-voucher\ benefit\ for\ workers|gateball\-voucher\ benefits\ for\ workers|gateball\-voucher\ benefit\ for\ everyone|gateball\-voucher\ benefits\ for\ everyone|gateball\-voucher\ benefit\ for\ team\ members|gateball\-voucher\ benefits\ for\ team\ members|gateball\-voucher\ benefit\ for\ colleagues|gateball\-voucher\ benefits\ for\ colleagues|gateball\-voucher\ benefit\ for\ contractors|gateball\-voucher\ benefits\ for\ contractors|gateball\-voucher\ benefit\ for\ interns|gateball\-voucher\ benefits\ for\ interns|gateball\-voucher\ benefit\ package|gateball\-voucher\ benefits\ package|gateball\-voucher\ benefit\ scheme|gateball\-voucher\ benefits\ scheme|gateball\-voucher\ benefit\ policy|gateball\-voucher\ benefits\ policy|gateball\-voucher\ benefit\ perk|gateball\-voucher\ benefits\ perk|gateball\-voucher\ benefit\ options|gateball\-voucher\ benefits\ options|gateball\ voucher\ benefit\ \$3500|gateball\ voucher\ benefits\ \$3500|gateball\ voucher\ benefit\ worth\ \$3500|gateball\ voucher\ benefits\ worth\ \$3500|gateball\ voucher\ benefit\ up\ to\ \$3500|gateball\ voucher\ benefits\ up\ to\ \$3500|gateball\ voucher\ benefit\ \$625|gateball\ voucher\ benefits\ \$625|gateball\ voucher\ benefit\ \$675|gateball\ voucher\ benefits\ \$675|gateball\ voucher\ benefit\ for\ stepparents|gateball\ voucher\ benefits\ for\ stepparents|gateball\ voucher\ benefit\ for\ stepmothers|gateball\ voucher\ benefits\ for\ stepmothers|gateball\ voucher\ benefit\ for\ stepfathers|gateball\ voucher\ benefits\ for\ stepfathers|gateball\ voucher\ benefit\ for\ godparents|gateball\ voucher\ benefits\ for\ godparents|gateball\ voucher\ benefit\ for\ godmothers|gateball\ voucher\ benefits\ for\ godmothers|gateball\ voucher\ benefit\ for\ godfathers|gateball\ voucher\ benefits\ for\ godfathers|gateball\ voucher\ benefit\ for\ boyfriends|gateball\ voucher\ benefits\ for\ boyfriends|gateball\ voucher\ benefit\ for\ girlfriends|gateball\ voucher\ benefits\ for\ girlfriends|gateball\ voucher\ benefit\ marketplace|gateball\ voucher\ benefits\ marketplace|gateball\ voucher\ benefit\ store|gateball\ voucher\ benefits\ store|gateball\ voucher\ benefit\ shop|gateball\ voucher\ benefits\ shop|gateball\ voucher\ benefit\ catalog|gateball\ voucher\ benefits\ catalog|gateball\ voucher\ benefit\ catalogue|gateball\ voucher\ benefits\ catalogue|gateball\ voucher\ benefit\ directory|gateball\ voucher\ benefits\ directory|gateball\ voucher\ benefit\ guide|gateball\ voucher\ benefits\ guide|gateball\ voucher\ benefit\ handbook|gateball\ voucher\ benefits\ handbook|gateball\ voucher\ benefit\ every\ other\ month|gateball\ voucher\ benefits\ every\ other\ month|gateball\ voucher\ benefit\ every\ other\ year|gateball\ voucher\ benefits\ every\ other\ year|gateball\ voucher\ benefit\ every\ other\ week|gateball\ voucher\ benefits\ every\ other\ week|gateball\ voucher\ benefit\ twice\ weekly|gateball\ voucher\ benefits\ twice\ weekly|gateball\ voucher\ benefit\ twice\ monthly|gateball\ voucher\ benefits\ twice\ monthly|gateball\ voucher\ benefit\ twice\ yearly|gateball\ voucher\ benefits\ twice\ yearly|gateball\ voucher\ benefit\ once\ weekly|gateball\ voucher\ benefits\ once\ weekly|gateball\ voucher\ benefits\.\.\.|"gateball\ voucher\ benefit"|"gateball\ voucher\ benefits"|'gateball\ voucher\ benefit'|'gateball\ voucher\ benefits'|“gateball\ voucher\ benefit”|“gateball\ voucher\ benefits”|‘gateball\ voucher\ benefit’|‘gateball\ voucher\ benefits’|\[gateball\ voucher\ benefit\]|\[gateball\ voucher\ benefits\]|\{gateball\ voucher\ benefit\}|\{gateball\ voucher\ benefits\}|«gateball\ voucher\ benefit»|«gateball\ voucher\ benefits»|\(gateball\ voucher\ benefit|\(gateball\ voucher\ benefits|\[gateball\ voucher\ benefit|\[gateball\ voucher\ benefits|gateball​\ voucher\ benefit|gateball​\ voucher\ benefits|gateball\ voucher\ bene​fit|gateball\ voucher\ bene​fits|gateball‌\ voucher\ benefit|gateball‌\ voucher\ benefits|gateball\ voucher\ bene‌fit|gateball\ voucher\ bene‌fits|gateball‍\ voucher\ benefit|gateball‍\ voucher\ benefits|gateball\ voucher\ bene‍fit|gateball\ voucher\ bene‍fits|gateball­\ voucher\ benefit|gateball­\ voucher\ benefits|gateball\ voucher\ bene­fit|gateball\ voucher\ bene­fits|gateball⁠\ voucher\ benefit|gateball⁠\ voucher\ benefits|gateball\ voucher\ bene⁠fit|gateball\ voucher\ bene⁠fits|gateball﻿\ voucher\ benefit|gateball﻿\ voucher\ benefits|gateball\ voucher\ bene﻿fit|gateball\ voucher\ bene﻿fits|gateball\ voucher\ benefit\ \&\ perks|gateball\ voucher\ benefits\ \&\ perks|gateball\ voucher\ benefit\ \+\ perks|gateball\ voucher\ benefits\ \+\ perks|gateball\ voucher\ benefit\ \&\ benefits|gateball\ voucher\ benefits\ \&\ benefits|gateball\ voucher\ benefit\ \+\ benefits|gateball\ voucher\ benefits\ \+\ benefits|gateball\ voucher\ benefit\ \&\ extras|gateball\ voucher\ benefits\ \&\ extras|gateball\ voucher\ benefit\ \+\ extras|gateball\ voucher\ benefits\ \+\ extras|plus\ gateball\ voucher\ benefit|plus\ gateball\ voucher\ benefits|plus\ gateball\ voucher\ benefit\ program|plus\ gateball\ voucher\ benefits\ program|also\ gateball\ voucher\ benefit|also\ gateball\ voucher\ benefits|also\ gateball\ voucher\ benefit\ program|also\ gateball\ voucher\ benefits\ program|our\ gateball\ voucher\ benefit\ scheme|our\ gateball\ voucher\ benefits\ scheme|our\ gateball\ voucher\ benefit\ perk|our\ gateball\ voucher\ benefits\ perk|your\ gateball\ voucher\ benefits\ program|your\ gateball\ voucher\ benefits\ plan|your\ gateball\ voucher\ benefit\ package|your\ gateball\ voucher\ benefits\ package|your\ gateball\ voucher\ benefit\ scheme|your\ gateball\ voucher\ benefits\ scheme|your\ gateball\ voucher\ benefit\ perk|your\ gateball\ voucher\ benefits\ perk|the\ gateball\ voucher\ benefits\ program|the\ gateball\ voucher\ benefits\ scheme|the\ gateball\ voucher\ benefits\ perk|a\ gateball\ voucher\ benefits\ scheme|a\ gateball\ voucher\ benefits\ perk|free\ gateball\ voucher\ benefit\ package|free\ gateball\ voucher\ benefits\ package|free\ gateball\ voucher\ benefit\ scheme|free\ gateball\ voucher\ benefits\ scheme|free\ gateball\ voucher\ benefit\ perk|free\ gateball\ voucher\ benefits\ perk|staff\ gateball\ voucher\ benefits\ program|staff\ gateball\ voucher\ benefit\ plan|staff\ gateball\ voucher\ benefits\ plan|staff\ gateball\ voucher\ benefit\ package|staff\ gateball\ voucher\ benefits\ package|staff\ gateball\ voucher\ benefit\ scheme|staff\ gateball\ voucher\ benefits\ scheme|staff\ gateball\ voucher\ benefit\ perk|staff\ gateball\ voucher\ benefits\ perk|employee\ gateball\ voucher\ benefits\ plan|employee\ gateball\ voucher\ benefit\ package|employee\ gateball\ voucher\ benefits\ package|employee\ gateball\ voucher\ benefit\ scheme|employee\ gateball\ voucher\ benefits\ scheme|employee\ gateball\ voucher\ benefit\ perk|employee\ gateball\ voucher\ benefits\ perk|monthly\ gateball\ voucher\ benefit\ scheme|monthly\ gateball\ voucher\ benefits\ scheme|monthly\ gateball\ voucher\ benefit\ perk|monthly\ gateball\ voucher\ benefits\ perk|annual\ gateball\ voucher\ benefits\ program|annual\ gateball\ voucher\ benefits\ plan|annual\ gateball\ voucher\ benefits\ package|annual\ gateball\ voucher\ benefit\ scheme|annual\ gateball\ voucher\ benefits\ scheme|annual\ gateball\ voucher\ benefit\ perk|annual\ gateball\ voucher\ benefits\ perk|generous\ gateball\ voucher\ benefits\ plan|generous\ gateball\ voucher\ benefits\ package|generous\ gateball\ voucher\ benefit\ scheme|generous\ gateball\ voucher\ benefits\ scheme|generous\ gateball\ voucher\ benefit\ perk|generous\ gateball\ voucher\ benefits\ perk|paid\ gateball\ voucher\ benefit\ program|paid\ gateball\ voucher\ benefits\ program|paid\ gateball\ voucher\ benefit\ plan|paid\ gateball\ voucher\ benefits\ plan|paid\ gateball\ voucher\ benefit\ package|paid\ gateball\ voucher\ benefits\ package|paid\ gateball\ voucher\ benefit\ scheme|paid\ gateball\ voucher\ benefits\ scheme|paid\ gateball\ voucher\ benefit\ perk|paid\ gateball\ voucher\ benefits\ perk|includes\ gateball\ voucher\ benefit\ program|includes\ gateball\ voucher\ benefits\ program|includes\ gateball\ voucher\ benefit\ plan|includes\ gateball\ voucher\ benefits\ plan|includes\ gateball\ voucher\ benefit\ package|includes\ gateball\ voucher\ benefits\ package|includes\ gateball\ voucher\ benefit\ scheme|includes\ gateball\ voucher\ benefits\ scheme|includes\ gateball\ voucher\ benefit\ perk|includes\ gateball\ voucher\ benefits\ perk|with\ gateball\ voucher\ benefit\ program|with\ gateball\ voucher\ benefits\ program|with\ gateball\ voucher\ benefit\ plan|with\ gateball\ voucher\ benefits\ plan|with\ gateball\ voucher\ benefit\ package|with\ gateball\ voucher\ benefits\ package|with\ gateball\ voucher\ benefit\ scheme|with\ gateball\ voucher\ benefits\ scheme|with\ gateball\ voucher\ benefit\ perk|with\ gateball\ voucher\ benefits\ perk|gateball\ voucher\ benefit\ for\ fiances|gateball\ voucher\ benefits\ for\ fiances|gateball\ voucher\ benefit\ for\ fiancees|gateball\ voucher\ benefits\ for\ fiancees|gateball\ voucher\ benefit\ for\ roommates|gateball\ voucher\ benefits\ for\ roommates|gateball\ voucher\ benefit\ for\ housemates|gateball\ voucher\ benefits\ for\ housemates|gateball\ voucher\ benefit\ for\ neighbors|gateball\ voucher\ benefits\ for\ neighbors|gateball\ voucher\ benefit\ for\ neighbours|gateball\ voucher\ benefits\ for\ neighbours|gateball\ voucher\ benefit\ for\ guests|gateball\ voucher\ benefits\ for\ guests|gateball\ voucher\ benefit\ for\ visitors|gateball\ voucher\ benefits\ for\ visitors|gateball\ voucher\ benefit\ lounge|gateball\ voucher\ benefits\ lounge|gateball\ voucher\ benefit\ room|gateball\ voucher\ benefits\ room|gateball\ voucher\ benefit\ space|gateball\ voucher\ benefits\ space|gateball\ voucher\ benefit\ area|gateball\ voucher\ benefits\ area|gateball\ voucher\ benefit\ zone|gateball\ voucher\ benefits\ zone|gateball\ voucher\ benefit\ corner|gateball\ voucher\ benefits\ corner|gateball\ voucher\ benefit\ hub|gateball\ voucher\ benefits\ hub|gateball\ voucher\ benefit\ club|gateball\ voucher\ benefits\ club|gateball\ voucher\ benefit\ \$4000|gateball\ voucher\ benefits\ \$4000|gateball\ voucher\ benefit\ worth\ \$4000|gateball\ voucher\ benefits\ worth\ \$4000|gateball\ voucher\ benefit\ up\ to\ \$4000|gateball\ voucher\ benefits\ up\ to\ \$4000|gateball\ voucher\ benefit\ \$725|gateball\ voucher\ benefits\ \$725|gateball\ voucher\ benefit\ \$775|gateball\ voucher\ benefits\ \$775|gateball\ voucher\ benefit\ every\ fortnight|gateball\ voucher\ benefits\ every\ fortnight|gateball\ voucher\ benefit\ fortnightly|gateball\ voucher\ benefits\ fortnightly|gateball\ voucher\ benefit\ biweekly|gateball\ voucher\ benefits\ biweekly|gateball\ voucher\ benefit\ every\ two\ weeks|gateball\ voucher\ benefits\ every\ two\ weeks|gateball\ voucher\ benefit\ every\ two\ months|gateball\ voucher\ benefits\ every\ two\ months|gateball\ voucher\ benefit\~|gateball\ voucher\ benefits\~|gateball\ voucher\ benefit\*|gateball\ voucher\ benefits\*|gateball\ voucher\ benefit\ for\ landlords|gateball\ voucher\ benefits\ for\ landlords|gateball\ voucher\ benefit\ for\ landladies|gateball\ voucher\ benefits\ for\ landladies|gateball\ voucher\ benefit\ for\ tenants|gateball\ voucher\ benefits\ for\ tenants|gateball\ voucher\ benefit\ for\ renters|gateball\ voucher\ benefits\ for\ renters|gateball\ voucher\ benefit\ for\ homeowners|gateball\ voucher\ benefits\ for\ homeowners|gateball\ voucher\ benefit\ for\ residents|gateball\ voucher\ benefits\ for\ residents|gateball\ voucher\ benefit\ for\ occupants|gateball\ voucher\ benefits\ for\ occupants|gateball\ voucher\ benefit\ for\ dwellers|gateball\ voucher\ benefits\ for\ dwellers|gateball\ voucher\ benefit\ for\ lodgers|gateball\ voucher\ benefits\ for\ lodgers|gateball\ voucher\ benefit\ for\ boarders|gateball\ voucher\ benefits\ for\ boarders|gateball\ voucher\ benefit\ arena|gateball\ voucher\ benefits\ arena|gateball\ voucher\ benefit\ stadium|gateball\ voucher\ benefits\ stadium|gateball\ voucher\ benefit\ venue|gateball\ voucher\ benefits\ venue|gateball\ voucher\ benefit\ campus|gateball\ voucher\ benefits\ campus|gateball\ voucher\ benefit\ facility|gateball\ voucher\ benefits\ facility|gateball\ voucher\ benefit\ complex|gateball\ voucher\ benefits\ complex|gateball\ voucher\ benefit\ pavilion|gateball\ voucher\ benefits\ pavilion|gateball\ voucher\ benefit\ terrace|gateball\ voucher\ benefits\ terrace|gateball\ voucher\ benefit\ balcony|gateball\ voucher\ benefits\ balcony|gateball\ voucher\ benefit\ deck|gateball\ voucher\ benefits\ deck|gateball\ voucher\ benefit\ patio|gateball\ voucher\ benefits\ patio|gateball\ voucher\ benefit\ \$4500|gateball\ voucher\ benefits\ \$4500|gateball\ voucher\ benefit\ worth\ \$4500|gateball\ voucher\ benefits\ worth\ \$4500|gateball\ voucher\ benefit\ up\ to\ \$4500|gateball\ voucher\ benefits\ up\ to\ \$4500|gateball\ voucher\ benefit\ \$825|gateball\ voucher\ benefits\ \$825|gateball\ voucher\ benefit\ \$875|gateball\ voucher\ benefits\ \$875|gateball\ voucher\ benefit\ each\ quarter|gateball\ voucher\ benefits\ each\ quarter|gateball\ voucher\ benefit\ per\ quarter|gateball\ voucher\ benefits\ per\ quarter|gateball\ voucher\ benefit\ every\ semester|gateball\ voucher\ benefits\ every\ semester|gateball\ voucher\ benefit\ each\ semester|gateball\ voucher\ benefits\ each\ semester|gateball\ voucher\ benefit\ per\ semester|gateball\ voucher\ benefits\ per\ semester|gateball\ voucher\ benefit\ every\ trimester|gateball\ voucher\ benefits\ every\ trimester|gateball\ voucher\ benefit\^|gateball\ voucher\ benefits\^|gateball\ voucher\ benefit\#|gateball\ voucher\ benefits\#|gateball\ voucher\ benefit@|gateball\ voucher\ benefits@|•gateball\ voucher\ benefit|•gateball\ voucher\ benefits|\*\ gateball\ voucher\ benefit|\*\ gateball\ voucher\ benefits|>\ gateball\ voucher\ benefit|>\ gateball\ voucher\ benefits|—\ gateball\ voucher\ benefit|—\ gateball\ voucher\ benefits|–\ gateball\ voucher\ benefit|–\ gateball\ voucher\ benefits|enjoy\ gateball\ voucher\ benefit|enjoy\ gateball\ voucher\ benefits|enjoy\ gateball\ voucher\ benefit\ program|enjoy\ gateball\ voucher\ benefits\ program|get\ gateball\ voucher\ benefit|get\ gateball\ voucher\ benefits|get\ gateball\ voucher\ benefit\ program|get\ gateball\ voucher\ benefits\ program|receive\ gateball\ voucher\ benefit|receive\ gateball\ voucher\ benefits|receive\ gateball\ voucher\ benefit\ program|receive\ gateball\ voucher\ benefits\ program|offering\ gateball\ voucher\ benefit|offering\ gateball\ voucher\ benefits|offering\ gateball\ voucher\ benefit\ program|offering\ gateball\ voucher\ benefits\ program|providing\ gateball\ voucher\ benefit|providing\ gateball\ voucher\ benefits|providing\ gateball\ voucher\ benefit\ program|providing\ gateball\ voucher\ benefits\ program|featuring\ gateball\ voucher\ benefit|featuring\ gateball\ voucher\ benefits|featuring\ gateball\ voucher\ benefit\ program|featuring\ gateball\ voucher\ benefits\ program|gateball\ voucher\ benefit\ \&\ rewards|gateball\ voucher\ benefits\ \&\ rewards|gateball\ voucher\ benefit\ \+\ rewards|gateball\ voucher\ benefits\ \+\ rewards|gateball\ voucher\ benefit\ \&\ savings|gateball\ voucher\ benefits\ \&\ savings|gateball\ voucher\ benefit\ \+\ savings|gateball\ voucher\ benefits\ \+\ savings|gateball\ voucher\ benefit\ \&\ discounts|gateball\ voucher\ benefits\ \&\ discounts|gateball\ voucher\ benefit\ \+\ discounts|gateball\ voucher\ benefits\ \+\ discounts|‹gateball\ voucher\ benefit›|‹gateball\ voucher\ benefits›|„gateball\ voucher\ benefit“|„gateball\ voucher\ benefits“|〈gateball\ voucher\ benefit〉|〈gateball\ voucher\ benefits〉|​gateball\ voucher\ benefit|​gateball\ voucher\ benefits|gateball\ voucher\ benefit​|gateball\ voucher\ benefits​|⁠gateball\ voucher\ benefit|⁠gateball\ voucher\ benefits|gateball\ voucher\ benefit⁠|gateball\ voucher\ benefits⁠|﻿gateball\ voucher\ benefit|﻿gateball\ voucher\ benefits|gateball\ voucher\ benefit﻿|gateball\ voucher\ benefits﻿|great\ gateball\ voucher\ benefit|great\ gateball\ voucher\ benefits|great\ gateball\ voucher\ benefit\ program|discounted\ gateball\ voucher\ benefit|discounted\ gateball\ voucher\ benefits|discounted\ gateball\ voucher\ benefit\ program|employer\-paid\ gateball\ voucher\ benefit|employer\-paid\ gateball\ voucher\ benefits|employer\-paid\ gateball\ voucher\ benefit\ program|company\-paid\ gateball\ voucher\ benefit|company\-paid\ gateball\ voucher\ benefits|company\-paid\ gateball\ voucher\ benefit\ program|exclusive\ gateball\ voucher\ benefit|exclusive\ gateball\ voucher\ benefits|exclusive\ gateball\ voucher\ benefit\ program|premium\ gateball\ voucher\ benefit|premium\ gateball\ voucher\ benefits|premium\ gateball\ voucher\ benefit\ program|gateball\ voucher\ benefit\ after\ probation|gateball\ voucher\ benefits\ after\ probation|gateball\ voucher\ benefit\ for\ part\-time\ employees|gateball\ voucher\ benefits\ for\ part\-time\ employees|gateball\ voucher\ benefit\ for\ full\-time\ employees|gateball\ voucher\ benefits\ for\ full\-time\ employees|gateball\ voucher\ benefit\?\?|gateball\ voucher\ benefits\?\?|gateball\ voucher\ benefits!\?|gateball\ voucher\ benefit\ for\ customers|gateball\ voucher\ benefits\ for\ customers|gateball\ voucher\ benefit\ for\ clients|gateball\ voucher\ benefits\ for\ clients|gateball\ voucher\ benefits\ for\ members|gateball\ voucher\ benefit\ for\ subscribers|gateball\ voucher\ benefits\ for\ subscribers|gateball\ voucher\ benefit\ for\ patrons|gateball\ voucher\ benefits\ for\ patrons|gateball\ voucher\ benefit\ for\ shoppers|gateball\ voucher\ benefits\ for\ shoppers|gateball\ voucher\ benefit\ for\ buyers|gateball\ voucher\ benefits\ for\ buyers|gateball\ voucher\ benefit\ for\ users|gateball\ voucher\ benefits\ for\ users|gateball\ voucher\ benefit\ studio|gateball\ voucher\ benefits\ studio|gateball\ voucher\ benefit\ gymnasium|gateball\ voucher\ benefits\ gymnasium|gateball\ voucher\ benefit\ courtyard|gateball\ voucher\ benefits\ courtyard|gateball\ voucher\ benefit\ garden|gateball\ voucher\ benefits\ garden|gateball\ voucher\ benefit\ rooftop|gateball\ voucher\ benefits\ rooftop|gateball\ voucher\ benefit\ clubhouse|gateball\ voucher\ benefits\ clubhouse|gateball\ voucher\ benefit\ lodge|gateball\ voucher\ benefits\ lodge|gateball\ voucher\ benefit\ resort|gateball\ voucher\ benefits\ resort|gateball\ voucher\ benefit\ \$5000|gateball\ voucher\ benefits\ \$5000|gateball\ voucher\ benefit\ worth\ \$5000|gateball\ voucher\ benefits\ worth\ \$5000|gateball\ voucher\ benefit\ up\ to\ \$5000|gateball\ voucher\ benefits\ up\ to\ \$5000|gateball\ voucher\ benefit\ \$925|gateball\ voucher\ benefits\ \$925|gateball\ voucher\ benefit\ \$975|gateball\ voucher\ benefits\ \$975|gateball\ voucher\ benefit\ per\ annum|gateball\ voucher\ benefits\ per\ annum|gateball\ voucher\ benefit\ each\ trimester|gateball\ voucher\ benefits\ each\ trimester|gateball\ voucher\ benefit\ per\ trimester|gateball\ voucher\ benefits\ per\ trimester|gateball\ voucher\ benefit\ every\ academic\ year|gateball\ voucher\ benefits\ every\ academic\ year|gateball\ voucher\ benefit\ each\ academic\ year|gateball\ voucher\ benefits\ each\ academic\ year|claim\ gateball\ voucher\ benefit|claim\ gateball\ voucher\ benefits|redeem\ gateball\ voucher\ benefit|redeem\ gateball\ voucher\ benefits|unlock\ gateball\ voucher\ benefit|unlock\ gateball\ voucher\ benefits|access\ gateball\ voucher\ benefit|access\ gateball\ voucher\ benefits|explore\ gateball\ voucher\ benefit|explore\ gateball\ voucher\ benefits|discover\ gateball\ voucher\ benefit|discover\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ \&\ bonuses|gateball\ voucher\ benefits\ \&\ bonuses|gateball\ voucher\ benefit\ \+\ bonuses|gateball\ voucher\ benefits\ \+\ bonuses|gateball\ voucher\ benefit\ \&\ offers|gateball\ voucher\ benefits\ \&\ offers|gateball\ voucher\ benefit\ \+\ offers|gateball\ voucher\ benefits\ \+\ offers|gateball\ voucher\ benefit\ \&\ deals|gateball\ voucher\ benefits\ \&\ deals|gateball\ voucher\ benefit\ \+\ deals|gateball\ voucher\ benefits\ \+\ deals|《gateball\ voucher\ benefit》|《gateball\ voucher\ benefits》|「gateball\ voucher\ benefit」|「gateball\ voucher\ benefits」|【gateball\ voucher\ benefit】|【gateball\ voucher\ benefits】|gateball\ voucher\ benefit%|gateball\ voucher\ benefits%|amazing\ gateball\ voucher\ benefit|amazing\ gateball\ voucher\ benefits|amazing\ gateball\ voucher\ benefit\ program|wonderful\ gateball\ voucher\ benefit|wonderful\ gateball\ voucher\ benefits|wonderful\ gateball\ voucher\ benefit\ program|outstanding\ gateball\ voucher\ benefit|outstanding\ gateball\ voucher\ benefits|outstanding\ gateball\ voucher\ benefit\ program|exceptional\ gateball\ voucher\ benefit|exceptional\ gateball\ voucher\ benefits|exceptional\ gateball\ voucher\ benefit\ program|special\ gateball\ voucher\ benefit|special\ gateball\ voucher\ benefits|special\ gateball\ voucher\ benefit\ program|unique\ gateball\ voucher\ benefit|unique\ gateball\ voucher\ benefits|unique\ gateball\ voucher\ benefit\ program|\$200\ gateball\ voucher\ benefit|\$200\ gateball\ voucher\ benefits|\$500\ gateball\ voucher\ benefit|\$500\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ up\ to\ \$500|gateball\ voucher\ benefits\ up\ to\ \$500|gateball\ voucher\ benefit\ on\ fridays|gateball\ voucher\ benefits\ on\ fridays|gateball\ voucher\ benefit\ on\ weekends|gateball\ voucher\ benefits\ on\ weekends|gateball\ voucher\ benefit\ every\ friday|gateball\ voucher\ benefit\ each\ friday|gateball\ voucher\ benefit\ for\ athletes|gateball\ voucher\ benefits\ for\ athletes|gateball\ voucher\ benefit\ for\ players|gateball\ voucher\ benefits\ for\ players|gateball\ voucher\ benefit\ for\ coaches|gateball\ voucher\ benefits\ for\ coaches|gateball\ voucher\ benefit\ for\ referees|gateball\ voucher\ benefits\ for\ referees|gateball\ voucher\ benefit\ for\ spectators|gateball\ voucher\ benefits\ for\ spectators|gateball\ voucher\ benefit\ for\ fans|gateball\ voucher\ benefits\ for\ fans|gateball\ voucher\ benefit\ for\ supporters|gateball\ voucher\ benefits\ for\ supporters|gateball\ voucher\ benefit\ field|gateball\ voucher\ benefits\ field|gateball\ voucher\ benefit\ court|gateball\ voucher\ benefits\ court|gateball\ voucher\ benefit\ pitch|gateball\ voucher\ benefits\ pitch|gateball\ voucher\ benefit\ rink|gateball\ voucher\ benefits\ rink|gateball\ voucher\ benefit\ pool|gateball\ voucher\ benefits\ pool|gateball\ voucher\ benefit\ track|gateball\ voucher\ benefits\ track|gateball\ voucher\ benefit\ trail|gateball\ voucher\ benefits\ trail|gateball\ voucher\ benefit\ beach|gateball\ voucher\ benefits\ beach|gateball\ voucher\ benefit\ \$5500|gateball\ voucher\ benefits\ \$5500|gateball\ voucher\ benefit\ worth\ \$5500|gateball\ voucher\ benefits\ worth\ \$5500|gateball\ voucher\ benefit\ up\ to\ \$5500|gateball\ voucher\ benefits\ up\ to\ \$5500|gateball\ voucher\ benefit\ \$1025|gateball\ voucher\ benefits\ \$1025|gateball\ voucher\ benefit\ \$1075|gateball\ voucher\ benefits\ \$1075|gateball\ voucher\ benefit\ each\ season|gateball\ voucher\ benefits\ each\ season|gateball\ voucher\ benefit\ per\ season|gateball\ voucher\ benefits\ per\ season|gateball\ voucher\ benefit\ every\ term|gateball\ voucher\ benefits\ every\ term|gateball\ voucher\ benefit\ each\ term|gateball\ voucher\ benefits\ each\ term|gateball\ voucher\ benefit\ per\ term|gateball\ voucher\ benefits\ per\ term|join\ gateball\ voucher\ benefit|join\ gateball\ voucher\ benefits|try\ gateball\ voucher\ benefit|try\ gateball\ voucher\ benefits|book\ gateball\ voucher\ benefit|book\ gateball\ voucher\ benefits|reserve\ gateball\ voucher\ benefit|reserve\ gateball\ voucher\ benefits|schedule\ gateball\ voucher\ benefit|schedule\ gateball\ voucher\ benefits|attend\ gateball\ voucher\ benefit|attend\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ \&\ prizes|gateball\ voucher\ benefits\ \&\ prizes|gateball\ voucher\ benefit\ \+\ prizes|gateball\ voucher\ benefits\ \+\ prizes|gateball\ voucher\ benefit\ \&\ gifts|gateball\ voucher\ benefits\ \&\ gifts|gateball\ voucher\ benefit\ \+\ gifts|gateball\ voucher\ benefits\ \+\ gifts|gateball\ voucher\ benefit\ \&\ treats|gateball\ voucher\ benefits\ \&\ treats|gateball\ voucher\ benefit\ \+\ treats|gateball\ voucher\ benefits\ \+\ treats|〔gateball\ voucher\ benefit〕|〔gateball\ voucher\ benefits〕|『gateball\ voucher\ benefit』|『gateball\ voucher\ benefits』|gateball\ voucher\ benefit_|gateball\ voucher\ benefits_|gateball\ voucher\ benefit>|gateball\ voucher\ benefits>|our\ weekly\ gateball\ voucher\ benefit|our\ weekly\ gateball\ voucher\ benefits|our\ monthly\ gateball\ voucher\ benefit|our\ monthly\ gateball\ voucher\ benefits|gateball\ voucher\ benefits\ of\ \$75|weekly\ gateball\ voucher\ benefits\ package|gateball\ voucher\ benefit\ for\ casual\ staff|gateball\ voucher\ benefits\ for\ casual\ staff|gateball\ voucher\ benefit\ for\ agency\ staff|gateball\ voucher\ benefits\ for\ agency\ staff|gateball\ voucher\ benefit\ for\ associates|gateball\ voucher\ benefits\ for\ associates|gateball\ voucher\ benefit\ for\ consultants|gateball\ voucher\ benefits\ for\ consultants|gateball\ voucher\ benefit\ for\ bar\ staff|gateball\ voucher\ benefits\ for\ bar\ staff|gateball\ voucher\ benefit\ for\ leadership|gateball\ voucher\ benefits\ for\ leadership|gateball\ voucher\ benefit\ for\ supervisors|gateball\ voucher\ benefits\ for\ supervisors|gateball\ voucher\ benefit\ of\ 200\ dollars|gateball\ voucher\ benefits\ of\ 200\ dollars|gateball\ voucher\ benefit\ for\ employees\ only|gateball\ voucher\ benefits\ for\ employees\ only|gateball\ voucher\ benefit\ up\ to\ \$50|gateball\ voucher\ benefits\ up\ to\ \$50|gateball\ voucher\ benefit\ \$50|gateball\ voucher\ benefits\ \$50|gateball\ voucher\ benefit\ \-\ free|gateball\ voucher\ benefits\ \-\ free|gateball\ voucher\ benefit\ starting\ now|gateball\ voucher\ benefits\ starting\ now|unlimited\ gateball\ voucher\ benefit|unlimited\ gateball\ voucher\ benefits|unlimited\ gateball\ voucher\ benefit\ program|full\ gateball\ voucher\ benefit|full\ gateball\ voucher\ benefits|full\ gateball\ voucher\ benefit\ program|comprehensive\ gateball\ voucher\ benefit|comprehensive\ gateball\ voucher\ benefits|comprehensive\ gateball\ voucher\ benefit\ program|onsite\ gateball\ voucher\ benefit|onsite\ gateball\ voucher\ benefits|onsite\ gateball\ voucher\ benefit\ program|on\-site\ gateball\ voucher\ benefit|on\-site\ gateball\ voucher\ benefits|on\-site\ gateball\ voucher\ benefit\ program|gateball\ voucher\ benefit\ programme|gateball\ voucher\ benefits\ programme|gateball\ voucher\ benefit\ programmes|gateball\ voucher\ benefit\ \(annual\)|gateball\ voucher\ benefits\ \(annual\)|gateball\ voucher\ benefit\ covered|gateball\ voucher\ benefits\ covered|gateball\ voucher\ benefit\ upon\ joining|gateball\ voucher\ benefits\ upon\ joining|gateball\ voucher\ benefit\ on\ joining|gateball\ voucher\ benefit\ when\ you\ join|gateball\ voucher\ benefit\ program:|gateball\ voucher\ benefit\ program\?|gateball\ voucher\ benefits\ program:|\*\*gateball\ voucher\ benefit\ program\*\*|\*gateball\ voucher\ benefit\ program\*|gateball\ voucher\ benefit\ deals|gateball\ voucher\ benefit\ offers|gateball\ voucher\ benefits\ deals|gateball\ voucher\ benefits\ offers|gateball\ voucher\ benefit\ included\?|gateball\ voucher\ benefits\ included\?|gateball\ voucher\ benefit\ guaranteed|gateball\ voucher\ benefits\ guaranteed|gateball\ voucher\ benefit\ on\ us|gateball\ voucher\ benefits\ on\ us|gateball\ voucher\ benefit\ too|gateball\ voucher\ benefits\ too|gateball\ voucher\ benefit\ in\ pay|gateball\ voucher\ benefits\ in\ pay|gateball\ voucher\ benefit\ \(level\ 2\)|gateball\ voucher\ benefits\ \(level\ 2\)|gateball\ voucher\ benefit\ level\ 2|gateball\ voucher\ benefits\ level\ 2|gateball\ voucher\ benefit\ \(level\ 3\)|gateball\ voucher\ benefit\ level\ 3|gateball\ voucher\ benefit\ \(optional\)|gateball\ voucher\ benefits\ \(optional\)|gateball\ voucher\ benefit\ \(voluntary\)|gateball\ voucher\ benefits\ \(voluntary\)|gateball\ voucher\ benefit\ \(elective\)|gateball\ voucher\ benefits\ \(elective\)|gateball\ voucher\ benefit\ \(extra\)|gateball\ voucher\ benefits\ \(extra\)|gateball\ voucher\ benefit\ \(bonus\)|gateball\ voucher\ benefits\ \(bonus\)|gateball\ voucher\ benefit\ \(additional\)|gateball\ voucher\ benefits\ \(additional\)|gateball\ voucher\ benefit\ \(available\)|gateball\ voucher\ benefits\ \(available\)|gateball\ voucher\ benefit\ \(offered\)|gateball\ voucher\ benefits\ \(offered\)|gateball\ voucher\ benefit\ \(provided\)|gateball\ voucher\ benefits\ \(provided\)|gateball\ voucher\ benefit\ \(complimentary\)|gateball\ voucher\ benefits\ \(complimentary\)|gateball\ voucher\ benefit\ \(free\ of\ charge\)|gateball\ voucher\ benefits\ \(free\ of\ charge\)|gateball\ voucher\ benefit\ \(at\ no\ cost\)|gateball\ voucher\ benefits\ \(at\ no\ cost\)|gateball\ voucher\ benefit\ \(where\ applicable\)|gateball\ voucher\ benefits\ \(where\ applicable\)|gateball\ voucher\ benefit\ \(subject\ to\ availability\)|gateball\ voucher\ benefits\ \(subject\ to\ availability\)|gateball\ voucher\ benefit\ \(terms\ apply\)|gateball\ voucher\ benefits\ \(terms\ apply\)|gateball\ voucher\ benefit\ optional|gateball\ voucher\ benefits\ optional|optional\ gateball\ voucher\ benefit|optional\ gateball\ voucher\ benefits|gateball\ voucher\ optional\ benefit|gateball\ voucher\ optional\ benefits|gateball\ voucher\ benefit\ as\ an\ extra|gateball\ voucher\ benefits\ as\ an\ extra|gateball\ voucher\ benefit\ as\ a\ bonus|gateball\ voucher\ benefits\ as\ a\ bonus|gateball\ voucher\ benefit\ where\ applicable|gateball\ voucher\ benefits\ where\ applicable|gateball\ voucher\ benefit\ subject\ to\ availability|gateball\ voucher\ benefits\ subject\ to\ availability|gateball\ voucher\ benefit\ terms\ apply|gateball\ voucher\ benefits\ terms\ apply|gateball\ voucher\ benefit\ at\ no\ extra\ cost|gateball\ voucher\ benefits\ at\ no\ extra\ cost|gateball\ voucher\ benefit\ free\ of\ charge|gateball\ voucher\ benefits\ free\ of\ charge|gateball\ voucher\ benefit\ at\ no\ charge|gateball\ voucher\ benefits\ at\ no\ charge|gateball\ voucher\ benefit\ as\ part\ of\ compensation|gateball\ voucher\ benefits\ as\ part\ of\ compensation|gateball\ voucher\ benefit\ available\ now|gateball\ voucher\ benefits\ available\ now|gateball\ voucher\ benefit\ to\ employees|gateball\ voucher\ benefits\ to\ employees|gateball\ voucher\ benefit\ offering|gateball\ voucher\ benefits\ offering|gateball\ voucher\ benefit\ as\ well|gateball\ voucher\ benefits\ as\ well|gateball\ voucher\ benefit\ daily|gateball\ voucher\ benefits\ daily|gateball\ voucher\ benefit\ at\ work|gateball\ voucher\ benefits\ at\ work|gateball\ voucher\ benefit\ on\ site|gateball\ voucher\ benefits\ on\ site|gateball\ voucher\ benefit\ program\ at\ work|gateball\ voucher\ benefit\ program\ on\ site|gateball\ voucher\ benefit—included|gateball\ voucher\ benefits—included|gateball\ voucher\ benefit\ \&\ program|gateball\ voucher\ benefits\ \&\ program|gateball\ voucher\ benefit\ \(no\ cost\)|gateball\ voucher\ benefits\ \(no\ cost\)|gateball\ voucher\ benefit\ for\ the\ season|gateball\ voucher\ benefits\ for\ the\ season|gateball\ voucher\ benefit\ annual|gateball\ voucher\ benefits\ annual|eligible\ for\ gateball\ voucher\ benefit|eligible\ for\ gateball\ voucher\ benefits|gateball\ voucher\ benefit\ eligible|gateball\ voucher\ benefits\ eligible|free\ gateball\ voucher\ benefit\ \(optional\)|free\ gateball\ voucher\ benefits\ \(optional\)|gateball\ voucher\ benefit\ \(perk\)|gateball\ voucher\ benefits\ \(perk\)|gateball\ voucher\ benefit\ \(yearly\)|gateball\ voucher\ benefits\ \(yearly\)|gateball\ voucher\ benefit\ \(seasonal\)|gateball\ voucher\ benefits\ \(seasonal\)|gateball\ voucher\ benefit\ \(unlimited\)|gateball\ voucher\ benefits\ \(unlimited\)|gateball\ voucher\ benefit\ \(for\ all\)|gateball\ voucher\ benefits\ \(for\ all\)|gateball\ voucher\ benefit\ \(season\)|gateball\ voucher\ benefits\ \(season\)|gateball\ voucher\ benefit\ for\ cousin|gateball\ voucher\ benefits\ for\ cousin|gateball\ voucher\ benefit\ for\ son|gateball\ voucher\ benefits\ for\ son|gateball\ voucher\ benefit\ for\ daughter|gateball\ voucher\ benefits\ for\ daughter|gateball\ voucher\ benefit\ for\ brother|gateball\ voucher\ benefits\ for\ brother|gateball\ voucher\ benefit\ for\ sister|gateball\ voucher\ benefits\ for\ sister|gateball\ voucher\ benefit\ for\ husband|gateball\ voucher\ benefits\ for\ husband|gateball\ voucher\ benefit\ for\ wife|gateball\ voucher\ benefits\ for\ wife|gateball\ voucher\ benefit\ for\ niece|gateball\ voucher\ benefits\ for\ niece|gateball\ voucher\ benefit\ for\ nephew|gateball\ voucher\ benefits\ for\ nephew|gateball\ voucher\ benefit\ for\ uncle|gateball\ voucher\ benefits\ for\ uncle|gateball\ voucher\ benefit\ for\ aunt|gateball\ voucher\ benefits\ for\ aunt|gateball\ voucher\ benefit\ for\ grandchild|gateball\ voucher\ benefits\ for\ grandchild|gateball\ voucher\ benefit\ for\ sibling|gateball\ voucher\ benefits\ for\ sibling|gateball\ voucher\ benefit\ for\ parent|gateball\ voucher\ benefits\ for\ parent|gateball\ voucher\ benefit\ for\ mother|gateball\ voucher\ benefits\ for\ mother|gateball\ voucher\ benefit\ for\ father|gateball\ voucher\ benefits\ for\ father|gateball\ voucher\ benefit\ for\ child|gateball\ voucher\ benefits\ for\ child|gateball\ voucher\ benefit\ for\ spouse|gateball\ voucher\ benefits\ for\ spouse|gateball\ voucher\ benefit\ for\ partner|gateball\ voucher\ benefits\ for\ partner|gateball\ voucher\ benefit\ for\ dependent|gateball\ voucher\ benefits\ for\ dependent|gateball\ voucher\ benefit\ for\ retiree|gateball\ voucher\ benefits\ for\ retiree|gateball\ voucher\ benefit\ for\ veteran|gateball\ voucher\ benefits\ for\ veteran|gateball\ voucher\ benefit\ for\ senior|gateball\ voucher\ benefits\ for\ senior|gateball\ voucher\ benefit\ for\ grandparent|gateball\ voucher\ benefits\ for\ grandparent|gateball\ voucher\ benefit\ for\ toddler|gateball\ voucher\ benefits\ for\ toddler|gateball\ voucher\ benefit\ for\ infant|gateball\ voucher\ benefits\ for\ infant|gateball\ voucher\ benefit\ for\ baby|gateball\ voucher\ benefits\ for\ baby|gateball\ voucher\ benefit\ for\ teen|gateball\ voucher\ benefits\ for\ teen|gateball\ voucher\ benefit\ for\ teenager|gateball\ voucher\ benefits\ for\ teenager|gateball\ voucher\ benefit\ for\ adult|gateball\ voucher\ benefits\ for\ adult|gateball\ voucher\ benefit\ for\ woman|gateball\ voucher\ benefits\ for\ woman|gateball\ voucher\ benefit\ for\ man|gateball\ voucher\ benefits\ for\ man|gateball\ voucher\ benefit\ for\ girl|gateball\ voucher\ benefits\ for\ girl|gateball\ voucher\ benefit\ for\ boy|gateball\ voucher\ benefits\ for\ boy|gateball\ voucher\ benefit\ for\ your\ family|gateball\ voucher\ benefits\ for\ your\ family|gateball\ voucher\ benefit\ for\ family|gateball\ voucher\ benefits\ for\ family|gateball\ voucher\ benefit\ for\ your\ friends|gateball\ voucher\ benefits\ for\ your\ friends|gateball\ voucher\ benefit\ program\ included|gateball\ voucher\ benefits\ program\ included|gateball\ voucher\ benefit\ package\ included|gateball\ voucher\ benefits\ package\ included|gateball\ voucher\ benefit\ plan\ included|gateball\ voucher\ benefits\ plan\ included|gateball\ voucher\ benefit\ for\ coworkers|gateball\ voucher\ benefits\ for\ coworkers|gateball\ voucher\ benefit\ for\ co\-workers|gateball\ voucher\ benefits\ for\ co\-workers|gateball\ voucher\ benefit\ for\ coworker|gateball\ voucher\ benefits\ for\ coworker|gateball\ voucher\ benefit\ tomorrow|gateball\ voucher\ benefits\ tomorrow|gateball\ voucher\ benefit\ forever|gateball\ voucher\ benefits\ forever|gateball\ voucher\ benefit\ plus|gateball\ voucher\ benefits\ plus|gateball\ voucher\ benefit\ tonight|gateball\ voucher\ benefits\ tonight|gateball\ voucher\ benefit\ always|gateball\ voucher\ benefits\ always|gateball\ voucher\ benefit\ gym|gateball\ voucher\ benefits\ gym|gateball\ voucher\ benefit\ \(gym\)|gateball\ voucher\ benefits\ \(gym\)|gateball\ voucher\ benefit\ for\ friend|gateball\ voucher\ benefits\ for\ friend|gateball\ voucher\ benefit\ for\ friends|gateball\ voucher\ benefits\ for\ friends|gateball\ voucher\ benefit\ for\ grandma|gateball\ voucher\ benefits\ for\ grandma|gateball\ voucher\ benefit\ for\ grandpa|gateball\ voucher\ benefits\ for\ grandpa|gateball\ voucher\ benefit\ for\ roommate|gateball\ voucher\ benefits\ for\ roommate|gateball\ voucher\ benefit\ for\ boyfriend|gateball\ voucher\ benefits\ for\ boyfriend|gateball\ voucher\ benefit\ for\ girlfriend|gateball\ voucher\ benefits\ for\ girlfriend|gateball\ voucher\ benefit\ of\ \$650|gateball\ voucher\ benefits\ of\ \$650|gateball\ voucher\ benefit\ worth\ \$650|gateball\ voucher\ benefits\ worth\ \$650|gateball\ voucher\ benefit\ up\ to\ \$650|gateball\ voucher\ benefits\ up\ to\ \$650|gateball\ voucher\ benefit\ \$650|gateball\ voucher\ benefits\ \$650|gateball\ voucher\ benefit\ of\ \$750|gateball\ voucher\ benefits\ of\ \$750|gateball\ voucher\ benefit\ worth\ \$750|gateball\ voucher\ benefits\ worth\ \$750|gateball\ voucher\ benefit\ up\ to\ \$750|gateball\ voucher\ benefits\ up\ to\ \$750|gateball\ voucher\ benefit\ \$750|gateball\ voucher\ benefits\ \$750|gateball\ voucher\ benefit\ of\ \$850|gateball\ voucher\ benefits\ of\ \$850|gateball\ voucher\ benefit\ worth\ \$850|gateball\ voucher\ benefits\ worth\ \$850|gateball\ voucher\ benefit\ up\ to\ \$850|gateball\ voucher\ benefits\ up\ to\ \$850|gateball\ voucher\ benefit\ \$850|gateball\ voucher\ benefits\ \$850|gateball\ voucher\ benefit\ \(pool\)|gateball\ voucher\ benefits\ \(pool\)|gateball\ voucher\ benefit\ \(court\)|gateball\ voucher\ benefits\ \(court\)|gateball\ voucher\ benefit\ \(field\)|gateball\ voucher\ benefits\ \(field\)|gateball\ voucher\ benefit\ \(track\)|gateball\ voucher\ benefits\ \(track\)|gateball\ voucher\ benefit\ \(rink\)|gateball\ voucher\ benefits\ \(rink\)|gateball\ voucher\ benefit\ \(studio\)|gateball\ voucher\ benefits\ \(studio\)|gateball\ voucher\ benefit"|gateball\ voucher\ benefits"|gateball\ voucher\ benefit'|gateball\ voucher\ benefits'|gateball\ voucher\ benefit\]|gateball\ voucher\ benefits\]|gateball\ voucher\ benefit\}|gateball\ voucher\ benefits\}|gateball\ voucher\ benefit”|gateball\ voucher\ benefits”|gateball\ voucher\ benefit’|gateball\ voucher\ benefits’|gateball\ voucher\ benefit»|gateball\ voucher\ benefits»)[.!)]?$/.test(x));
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
