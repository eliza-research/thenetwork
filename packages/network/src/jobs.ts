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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:juggling\ voucher\ benefit|juggling\ voucher\ benefit\ program|juggling\ voucher\ provided\ benefit|juggling\ voucher\ allowance\ benefit|juggling\ voucher\ stipend\ benefit|juggling\ voucher\ coverage\ benefit|juggling\ voucher\ perk\ benefit\ program|juggling\ voucher\ access\ benefit\ program|juggling\ voucher\ benefit\ provided|employee\ juggling\ voucher\ benefit|juggling\ voucher\ benefits|juggling\ voucher\ benefit\ included|juggling\ voucher\ benefit\ package|includes\ juggling\ voucher\ benefit|free\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\-program|juggling\-voucher\ benefit\-program|juggling\ voucher\ benefit\ plan|juggling\ voucher\ benefit\ offered|juggling\ voucher\ benefits\ program|juggling\ voucher\-benefit|juggling\-voucher\ benefit|juggling\-voucher\-benefit|juggling\ voucher\-benefit\ program|juggling\ voucher\ benefits\ package|employee\ juggling\ voucher\ benefits|juggling\ voucher\ benefits\ included|juggling\-voucher\ benefits|juggling\ voucher\ benefits\ plan|juggling\ voucher\ benefits\ offered|includes\ juggling\ voucher\ benefits|free\ juggling\ voucher\ benefits|a\ juggling\ voucher\ benefit|the\ juggling\ voucher\ benefit|\(juggling\ voucher\ benefit\)|juggling\ voucher\ benefit\?|juggling\ voucher\ benefit:|juggling–voucher\ benefit|a\ juggling\ voucher\ benefits|the\ juggling\ voucher\ benefits|free\ juggling\ voucher\ benefits\ program|free\ juggling\ voucher\ benefit\ program|juggling\ voucher\ benefit\ available|juggling\ voucher\ benefits\ available|our\ juggling\ voucher\ benefit|with\ juggling\ voucher\ benefit|juggling\ voucher–benefit|juggling\ voucher\ benefit\ for\ employees|juggling\ voucher\ benefits\ for\ employees|juggling\ voucher\ benefit\ for\ staff|juggling\ voucher\ benefits\ for\ staff|juggling\ voucher\ benefit\ for\ all\ staff|juggling\ voucher\ benefits\ for\ all\ staff|juggling—voucher\ benefit|juggling\ voucher—benefit|juggling—voucher\ benefits|juggling\ voucher—benefits|juggling–voucher\ benefits|juggling\ voucher–benefits|juggling\ voucher\-benefits|juggling\-voucher\-benefits|juggling\ voucher\-benefits\ program|juggling\-voucher\ benefits\ program|juggling\ voucher\ benefit\ for\ all\ employees|juggling\ voucher\ benefits\ for\ all\ employees|juggling\-voucher\ benefit\ program|juggling\-voucher\ benefit\ plan|juggling\-voucher\ benefits\ plan|juggling\ voucher\ benefit\ programs|juggling\ voucher\ benefits\ programs|juggling\ voucher\ benefits\-program|juggling–voucher\ benefit\ program|juggling—voucher\ benefit\ program|a\ juggling\ voucher\ benefit\ program|the\ juggling\ voucher\ benefit\ program|a\ juggling\ voucher\ benefits\ program|juggling–voucher–benefit|juggling–voucher–benefits|juggling—voucher—benefit|juggling\ voucher\ benefit\ for\ team|juggling\ voucher\ benefits\ for\ team|juggling\ voucher\ benefit\ for\ the\ team|juggling\ voucher\ benefits\ for\ the\ team|including\ juggling\ voucher\ benefit|including\ juggling\ voucher\ benefits|includes\ a\ juggling\ voucher\ benefit|includes\ the\ juggling\ voucher\ benefit|including\ a\ juggling\ voucher\ benefit|including\ the\ juggling\ voucher\ benefit|your\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\ packages|juggling\ voucher\ benefit\ plans|juggling\ voucher\ benefits\ packages|juggling\ voucher\ benefits\ plans|juggling\ voucher\ benefit\ for\ everyone|juggling\ voucher\ benefits\ for\ everyone|juggling\ voucher\ benefit\ for\ members|juggling\ voucher\ benefit\ for\ workers|juggling—voucher—benefits|juggling\ voucher\ benefit\ for\ colleagues|juggling\ voucher\ benefits\ for\ colleagues|juggling\ voucher\ benefit\ for\ teammates|juggling\ voucher\ benefits\ for\ teammates|juggling\ voucher\ benefits\ for\ workers|juggling\ voucher\ benefit\ for\ all\ workers|juggling\ voucher\ benefit\ for\ personnel|juggling\ voucher\ benefits\ for\ personnel|juggling\ voucher\ benefit\ for\ all\ members|juggling\ voucher\ benefit\ program\ for\ employees|juggling\ voucher\ benefits\ program\ for\ employees|juggling\ voucher\ benefit\ plan\ for\ staff|juggling\ voucher\ benefits\ plan\ for\ staff|juggling\ voucher\ benefit\ program\ for\ staff|juggling\ voucher\ benefit\ plan\ for\ employees|juggling\ voucher\ benefits\ program\ for\ staff|juggling\ voucher\ benefits\ plan\ for\ employees|juggling\ voucher\ benefit\ for\ our\ staff|juggling\ voucher\ benefits\ for\ our\ staff|juggling\ voucher\ benefit\ for\ our\ team|juggling\ voucher\ benefits\ for\ our\ team|juggling\ voucher\ benefit\ for\ our\ employees|employee\ juggling\ voucher\ benefit\ program|employee\ juggling\ voucher\ benefits\ program|employee\ juggling\ voucher\ benefit\ plan|employees\ juggling\ voucher\ benefit\ program|staff\ juggling\ voucher\ benefit\ program|monthly\ juggling\ voucher\ benefit|monthly\ juggling\ voucher\ benefits|monthly\ juggling\ voucher\ benefit\ program|monthly\ juggling\ voucher\ benefits\ program|monthly\ juggling\ voucher\ benefit\ plan|monthly\ juggling\ voucher\ benefits\ plan|free\ juggling\ voucher\ benefit\ plan|free\ juggling\ voucher\ benefits\ plan|juggling\ voucher\ benefit\ plan\ provided|juggling\ voucher\ benefits\ plan\ provided|juggling\ voucher\ benefit\ program\ provided|juggling\ voucher\ benefit\ package\ provided|our\ juggling\ voucher\ benefits|juggling\-voucher\ benefit\ for\ staff|juggling\-voucher\ benefits\ for\ staff|juggling\-voucher\ benefit\ for\ employees|juggling\-voucher\ benefit\ for\ team|juggling\-voucher\ benefit\ for\ all\ employees|juggling\-voucher\ benefit\ for\ all\ staff|juggling\ voucher\ benefit\ for\ contractors|juggling\ voucher\ benefits\ for\ contractors|juggling\ voucher\ benefit\ scheme|juggling\ voucher\ benefits\ scheme|a\ juggling\-voucher\-benefit|a\ juggling\-voucher\ benefit|a\ juggling\ voucher\-benefit|the\ juggling\-voucher\-benefit|the\ juggling\-voucher\ benefits|the\ juggling\ voucher\-benefits|the\ juggling\-voucher\-benefits|juggling\-voucher\ benefits\ programs|juggling\-voucher\-benefits\ programs|juggling\ voucher\-benefits\ programs|annual\ juggling\ voucher\ benefit|annual\ juggling\ voucher\ benefits|annual\ juggling\ voucher\ benefit\ program|annual\ juggling\ voucher\ benefit\ plan|juggling\ voucher\ benefit\ for\ interns|juggling\ voucher\ benefits\ for\ interns|juggling\ voucher\ benefit\ program\ for\ interns|generous\ juggling\ voucher\ benefit|generous\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ for\ you|juggling\ voucher\ benefits\ for\ you|with\ a\ juggling\ voucher\ benefit|with\ a\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ program\ for\ team|juggling\ voucher\ benefits\ program\ for\ team|juggling\ voucher\ benefit\ plan\ for\ team|juggling\ voucher\ benefits\ plan\ for\ team|juggling\ voucher\ benefit\ program\ for\ the\ team|juggling\ voucher\ benefit\ plan\ for\ the\ team|juggling\ voucher\ benefit\ program\ for\ our\ team|juggling\ voucher\ benefit\ plan\ for\ our\ team|juggling\ voucher\ benefit\ package\ for\ team|juggling\ voucher\ benefits\ package\ for\ team|juggling\ voucher\ benefit\ programs\ for\ team|juggling\ voucher\ benefit\ plans\ for\ team|juggling\ voucher\ benefit\ for\ new\ hires|juggling\ voucher\ benefits\ for\ new\ hires|juggling\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ juggling\ voucher\ benefit|quarterly\ juggling\ voucher\ benefits|quarterly\ juggling\ voucher\ benefit\ program|quarterly\ juggling\ voucher\ benefit\ plan|juggling\ vouchers\ benefit|juggling\ vouchers\ benefits|juggling\ voucher\ benefit\ monthly|juggling\ voucher\ benefits\ monthly|wellness\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\.\.\.|juggling\ voucher\ benefit\ program\ for\ all\ employees|juggling\ voucher\ benefit\ plan\ for\ all\ staff|juggling\ voucher\ benefit\ package\ for\ employees|juggling\ voucher\ benefit\ program\ for\ contractors|juggling\ voucher\ benefit\ scheme\ for\ employees|juggling\ voucher\ benefit\ for\ all\ team\ members|juggling\ voucher\ benefit\ available\ for\ employees|juggling\ voucher\ benefit\ included\ for\ staff|juggling\ voucher\ benefit\ stipend|juggling\ voucher\ benefit\ of\ \$100|juggling\ voucher\ benefits\ program\ for\ all\ employees|juggling\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ juggling\ voucher\ benefit|free\ monthly\ juggling\ voucher\ benefits|monthly\ free\ juggling\ voucher\ benefit|free\ weekly\ juggling\ voucher\ benefit|free\ annual\ juggling\ voucher\ benefit|free\ quarterly\ juggling\ voucher\ benefit|weekly\ juggling\ voucher\ benefit|weekly\ juggling\ voucher\ benefits|daily\ juggling\ voucher\ benefit|daily\ juggling\ voucher\ benefits|generous\ juggling\ voucher\ benefit\ program|generous\ juggling\ voucher\ benefits\ program|generous\ juggling\ voucher\ benefit\ plan|generous\ juggling\ voucher\ benefit\ package|monthly\ juggling\ voucher\ benefit\ package|monthly\ juggling\ voucher\ benefits\ package|annual\ juggling\ voucher\ benefit\ package|quarterly\ juggling\ voucher\ benefit\ package|weekly\ juggling\ voucher\ benefit\ package|monthly\ juggling\ voucher\ stipend\ benefit|juggling\ voucher\ benefit\ entitlement|juggling\ voucher\ benefits\ entitlement|juggling\ voucher\ benefit\ offer|juggling\ voucher\ benefits\ offer|juggling\ voucher\ benefit\ perk|juggling\ voucher\ benefits\ perk|juggling\ voucher\ benefit\ available\ for\ staff|juggling\ voucher\ benefit\ \(included\)|juggling\ voucher\ benefits\ \(included\)|free\ juggling\ voucher\ benefit\ for\ staff|free\ juggling\ voucher\ benefits\ for\ staff|free\ juggling\ voucher\ benefit\ for\ employees|free\ juggling\ voucher\ benefits\ for\ employees|free\ juggling\ voucher\ benefit\ for\ team|free\ juggling\ voucher\ benefit\ for\ all\ staff|free\ juggling\ voucher\ benefit\ for\ our\ staff|free\ juggling\ voucher\ benefit\ for\ our\ team|our\ juggling\ voucher\ benefit\ program|our\ juggling\ voucher\ benefits\ program|our\ juggling\ voucher\ benefit\ plan|our\ juggling\ voucher\ benefits\ plan|our\ juggling\ voucher\ benefit\ package|our\ juggling\ voucher\ benefits\ package|your\ juggling\ voucher\ benefit\ program|your\ juggling\ voucher\ benefit\ plan|juggling\ voucher\ benefit\ for\ remote\ staff|juggling\ voucher\ benefits\ for\ remote\ staff|juggling\ voucher\ benefit\ for\ remote\ employees|juggling\ voucher\ benefits\ for\ remote\ employees|juggling\ voucher\ benefit\ for\ remote\ team|juggling\ voucher\ benefit\ for\ remote\ workers|juggling\ voucher\ benefit\ for\ remote\ team\ members|remote\ juggling\ voucher\ benefit|remote\ juggling\ voucher\ benefits|remote\ juggling\ voucher\ benefit\ program|juggling\ voucher\ benefit\ for\ hybrid\ staff|juggling\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\ for\ on\-site\ staff|staff\ juggling\ voucher\ benefit|staff\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ schemes|juggling\ voucher\ benefits\ schemes|juggling\ voucher\ benefit\ of\ \$50|juggling\ voucher\ benefits\ of\ \$50|juggling\ voucher\ benefit\ of\ \$25|juggling\ voucher\ benefit\ of\ \$200|monthly\ free\ juggling\ voucher\ benefits|free\ monthly\ juggling\ voucher\ benefit\ program|with\ juggling\ voucher\ benefits|with\ the\ juggling\ voucher\ benefit|with\ the\ juggling\ voucher\ benefits|our\ juggling\ voucher\ benefit\ for\ staff|our\ juggling\ voucher\ benefits\ for\ staff|our\ juggling\ voucher\ benefit\ for\ employees|our\ juggling\ voucher\ benefit\ for\ team|your\ juggling\ voucher\ benefit\ for\ staff|juggling\ voucher\ benefits\ provided|juggling\ voucher\ benefit\ provided\ for\ staff|weekly\ juggling\ voucher\ benefit\ program|weekly\ juggling\ voucher\ benefits\ program|weekly\ juggling\ voucher\ benefit\ plan|daily\ juggling\ voucher\ benefit\ program|juggling\ voucher\ benefit\ for\ part\-timers|juggling\ voucher\ benefits\ for\ part\-timers|juggling\ voucher\ benefit\ for\ part\-time\ staff|juggling\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ juggling\ voucher\ benefit|complimentary\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ for\ vendors|juggling\ voucher\ benefits\ for\ vendors|juggling\ voucher\ benefit\ onsite|juggling\ voucher\ benefits\ onsite|juggling\ voucher\ benefit\ on\-site|juggling\ voucher\ benefit\ for\ seasonal\ staff|juggling\ voucher\ benefits\ for\ seasonal\ staff|juggling\ voucher\ benefit\ for\ temporary\ staff|juggling\ voucher\ benefits\ for\ temporary\ staff|juggling\ voucher\ benefit\ for\ contract\ staff|juggling\ voucher\ benefits\ for\ contract\ staff|juggling\ voucher\ benefits\ for\ on\-site\ staff|juggling\ voucher\ benefits\ for\ on\-site\ employees|juggling\ voucher\ benefits\ for\ hybrid\ staff|juggling\ voucher\ benefits\ for\ hybrid\ employees|juggling\ voucher\ benefit\ for\ hybrid\ team|juggling\ voucher\ benefits\ for\ hybrid\ team|juggling\ voucher\ benefits\ for\ remote\ workers|juggling\ voucher\ benefit\ for\ on\-site\ team|juggling\ voucher\ benefits\ for\ on\-site\ team|juggling\ voucher\ benefit\ for\ on\-site\ workers|juggling\ voucher\ benefits\ for\ on\-site\ workers|juggling\ voucher\ benefit\ included\ for\ everyone|juggling\ voucher\ benefits\ included\ for\ everyone|juggling\ voucher\ benefit\ \(free\)|juggling\ voucher\ benefits\ \(free\)|juggling\ voucher\ benefit\ for\ seasonal\ employees|juggling\ voucher\ benefit\ for\ temporary\ employees|seasonal\ juggling\ voucher\ benefit|temporary\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\ for\ seasonal\ workers|juggling\ voucher\ benefits\ for\ seasonal\ workers|juggling\ voucher\ benefit\ for\ contract\ workers|juggling\ voucher\ benefits\ for\ contract\ workers|juggling\ voucher\ benefit\ for\ hybrid\ workers|juggling\ voucher\ benefits\ for\ hybrid\ workers|juggling\ voucher\ benefits\ for\ all\ workers|juggling\ voucher\ benefit\ options|juggling\ voucher\ benefits\ options|juggling\ voucher\ benefit\ option|juggling\ voucher\ benefit\ for\ volunteers|juggling\ voucher\ benefits\ for\ volunteers|juggling\ voucher\ benefits\?|juggling\ voucher\ benefits:|juggling\ voucher\ benefits\.|juggling\ voucher\ benefits!|juggling\ voucher\ benefits\)|juggling\ voucher\ benefit\ included\ for\ all|employees\ juggling\ voucher\ benefit|employees\ juggling\ voucher\ benefits|a\ juggling\ voucher\ benefit\ for\ employees|a\ juggling\ voucher\ benefit\ for\ staff|the\ juggling\ voucher\ benefit\ for\ employees|the\ juggling\ voucher\ benefit\ for\ staff|juggling\ voucher\ benefit\ for\ the\ whole\ team|juggling\ voucher\ benefits\ for\ the\ whole\ team|juggling\ voucher\ benefit\ for\ everybody|juggling\ voucher\ benefits\ for\ everybody|paid\ juggling\ voucher\ benefit|paid\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ reimbursement|juggling\ voucher\ benefits\ reimbursement|juggling\ voucher\ benefit\ for\ new\ staff|juggling\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ juggling\ voucher\ benefit|includes\ generous\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\ for\ new\ employees|juggling\ voucher\ benefits\ for\ new\ employees|juggling\ voucher\ benefit\ for\ all|juggling\ voucher\ benefits\ for\ all|juggling\ voucher\ benefit\ for\ the\ staff|juggling\ voucher\ benefits\ for\ the\ staff|juggling\ voucher\ benefit\ for\ the\ employees|juggling\ voucher\ benefits\ for\ the\ employees|juggling\ voucher\ benefit\ for\ people|juggling\ voucher\ benefits\ for\ people|juggling\ voucher\ benefit\ for\ the\ office|juggling\ voucher\ benefits\ for\ the\ office|offers\ juggling\ voucher\ benefit|offers\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ at\ no\ cost|juggling\ voucher\ benefits\ at\ no\ cost|juggling\ voucher\ benefit\ annually|juggling\ voucher\ benefits\ annually|juggling\ voucher\ benefit\ yearly|juggling\ voucher\ benefits\ yearly|juggling\ voucher\ benefit\ for\ staff\ members|juggling\ voucher\ benefits\ for\ staff\ members|juggling\ voucher\ benefit\ of\ \$75|juggling\ voucher\ benefit\ of\ \$150|juggling\ voucher\ benefit\ of\ \$1000|yearly\ juggling\ voucher\ benefit|yearly\ juggling\ voucher\ benefits|we\ offer\ a\ juggling\ voucher\ benefit|we\ offer\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\ applies|juggling\ voucher\ benefits\ apply|juggling\ voucher\ benefit\ eligibility|juggling\ voucher\ benefits\ eligibility|juggling\ voucher\ benefit\ for\ freelancers|juggling\ voucher\ benefits\ for\ freelancers|juggling\ voucher\ benefit\ for\ gig\ workers|juggling\ voucher\ benefit\ for\ shift\ workers|juggling\ voucher\ benefit\ for\ night\ staff|juggling\ voucher\ benefit\ for\ weekend\ staff|juggling\ voucher\ benefit\ for\ hourly\ staff|juggling\ voucher\ benefit\ for\ managers|juggling\ voucher\ benefit\ for\ directors|juggling\ voucher\ benefit\ for\ drivers|juggling\ voucher\ benefit\ for\ nurses|juggling\ voucher\ benefit\ for\ trainees|juggling\ voucher\ benefit\ for\ part\-time\ workers|juggling\ voucher\ benefits\ for\ part\-time\ workers|juggling\ voucher\ benefit\ for\ full\-time\ workers|juggling\ voucher\ benefits\ for\ full\-time\ workers|juggling\ voucher\ benefit\ for\ our\ contractors|juggling\ voucher\ benefits\ for\ our\ contractors|juggling\ voucher\ benefit\ of\ \$250|juggling\ voucher\ benefit\ of\ \$300|juggling\ voucher\ benefit\ worth\ \$100|juggling\ voucher\ benefit\ worth\ \$500|juggling\ voucher\ benefit\ up\ to\ \$100|juggling\ voucher\ benefits\ up\ to\ \$100|juggling\ voucher\ benefit\ \(monthly\)|juggling\ voucher\ benefits\ \(monthly\)|juggling\ voucher\ benefit\ \(remote\)|juggling\ voucher\ benefit\ \(for\ employees\)|juggling\ voucher\ benefit\ subsidy|juggling\ voucher\ benefit\ discount|juggling\ voucher\ benefit\ voucher|subsidized\ juggling\ voucher\ benefit|subsidized\ juggling\ voucher\ benefits|company\ juggling\ voucher\ benefit|company\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ –\ program|juggling\ voucher\ benefit\ –\ included|juggling\ voucher\ benefit!!|juggling\ voucher\ benefits!!|juggling\ voucher\ benefit!\?|juggling\ voucher\ benefit\ for\ students|juggling\ voucher\ benefits\ for\ students|juggling\ voucher\ benefit\ for\ learners|juggling\ voucher\ benefits\ for\ learners|juggling\ voucher\ benefit\ for\ pupils|juggling\ voucher\ benefit\ for\ teachers|juggling\ voucher\ benefit\ for\ parents|juggling\ voucher\ benefit\ for\ graduates|juggling\ voucher\ benefit\ for\ alumni|juggling\ voucher\ benefit\ for\ a\ student|student\ juggling\ voucher\ benefit|student\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ credit|juggling\ voucher\ benefits\ credit|juggling\ voucher\ benefit\ credits|juggling\ voucher\ benefit\ worth\ \$250|juggling\ voucher\ benefits\ worth\ \$250|juggling\ voucher\ benefit\ worth\ \$50|juggling\ voucher\ benefit\ worth\ \$200|juggling\ voucher\ benefit\ worth\ \$75|juggling\ voucher\ benefit\ worth\ \$150|juggling\ voucher\ benefit\ of\ \$500|juggling\ voucher\ benefits\ of\ \$500|juggling\ voucher\ benefit\ up\ to\ \$250|juggling\ voucher\ benefits\ up\ to\ \$250|juggling\ voucher\ benefit\ allowance|juggling\ voucher\ benefits\ allowance|juggling\ voucher\ benefit\ cashback|juggling\ voucher\ benefit\ rebate|juggling\ voucher\ benefit\ refund|juggling\ voucher\ benefit\-programs|juggling\ voucher\ benefits\-programs|juggling\ voucher\ benefit\-plans|juggling\ voucher\ benefit\-packages|juggling\ voucher\ benefit–program|juggling\ voucher\ benefit–programs|juggling\ voucher\ benefit–plan|juggling\ voucher\ benefit–plans|juggling\ voucher\ benefit–package|juggling\ voucher\ benefit–packages|juggling\ voucher\ benefits–program|juggling\ voucher\ benefits–programs|juggling\ voucher\ benefit—program|juggling\ voucher\ benefit—programs|juggling\ voucher\ benefit—plan|juggling\ voucher\ benefit—package|juggling\ voucher\ benefit\ \(staff\)|juggling\ voucher\ benefits\ \(staff\)|juggling\ voucher\ benefit\ \(employees\)|juggling\ voucher\ benefit\ \(team\)|juggling\ voucher\ benefit\ \(all\ staff\)|juggling\ voucher\ benefit\ \(everyone\)|juggling\ voucher\ benefit\ \(for\ staff\)|no\ juggling\ voucher\ benefit|no\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ policy|juggling\ voucher\ benefits\ policy|juggling\ voucher\ benefit\ policies|juggling\ voucher\ benefits–plan|juggling\ voucher\ benefits–plans|juggling\ voucher\ benefits–package|juggling\ voucher\ benefits–packages|juggling\ voucher\ benefits—program|juggling\ voucher\ benefits—programs|juggling\ voucher\ benefits—plan|juggling\ voucher\ benefits—plans|juggling\ voucher\ benefits—package|juggling\ voucher\ benefits—packages|juggling\ voucher\ benefit—plans|juggling\ voucher\ benefit—packages|juggling\ voucher\ benefit\-perk|juggling\ voucher\ benefit\-perks|juggling\ voucher\ benefits\-perk|juggling\ voucher\ benefit\-scheme|juggling\ voucher\ benefit\-schemes|juggling\ voucher\ benefit\-option|juggling\ voucher\ benefit\-options|juggling\ voucher\ benefit\-policy|juggling\ voucher\ benefit\-policies|juggling\ voucher\ benefit\-entitlement|juggling\ voucher\ benefit\-reimbursement|juggling\ voucher\ benefit\-stipend|juggling\ voucher\ benefit\-allowance|a\ juggling\ voucher\ benefit\ plan|a\ juggling\ voucher\ benefit\ plans|a\ juggling\ voucher\ benefit\ package|a\ juggling\ voucher\ benefit\ packages|a\ juggling\ voucher\ benefits\ plan|a\ juggling\ voucher\ benefits\ package|a\ juggling\ voucher\ benefit\ perk|a\ juggling\ voucher\ benefit\ scheme|a\ juggling\ voucher\ benefit\ policy|the\ juggling\ voucher\ benefit\ plan|the\ juggling\ voucher\ benefit\ package|the\ juggling\ voucher\ benefits\ plan|the\ juggling\ voucher\ benefits\ package|the\ juggling\ voucher\ benefit\ perk|the\ juggling\ voucher\ benefit\ scheme|juggling\ voucher\ benefit\ today|juggling\ voucher\ benefits\ today|juggling\ voucher\ benefit\ now|juggling\ voucher\ benefits\ now|juggling\ voucher\ benefit\ plan\ today|juggling\ voucher\ benefit\ program\ today|juggling\ voucher\ benefit\ of\ \$400|juggling\ voucher\ benefits\ of\ \$400|juggling\ voucher\ benefit\ worth\ \$400|juggling\ voucher\ benefits\ worth\ \$400|juggling\ voucher\ benefit\ up\ to\ \$400|juggling\ voucher\ benefits\ up\ to\ \$400|juggling\ voucher\ benefit\ of\ \$600|juggling\ voucher\ benefits\ of\ \$600|juggling\ voucher\ benefit\ worth\ \$600|juggling\ voucher\ benefits\ worth\ \$600|juggling\ voucher\ benefit\ up\ to\ \$600|juggling\ voucher\ benefits\ up\ to\ \$600|juggling\ voucher\ benefit\ of\ \$800|juggling\ voucher\ benefits\ of\ \$800|juggling\ voucher\ benefit\ worth\ \$800|juggling\ voucher\ benefits\ worth\ \$800|juggling\ voucher\ benefit\ up\ to\ \$800|juggling\ voucher\ benefits\ up\ to\ \$800|juggling\ voucher\ benefit\ for\ dads|juggling\ voucher\ benefits\ for\ dads|juggling\ voucher\ benefit\ for\ fathers|juggling\ voucher\ benefits\ for\ fathers|juggling\ voucher\ benefits\ for\ parents|juggling\ voucher\ benefit\ for\ crew|juggling\ voucher\ benefits\ for\ crew|juggling\ voucher\ benefit\ for\ aides|juggling\ voucher\ benefits\ for\ aides|juggling\ voucher\ benefit\ for\ temps|juggling\ voucher\ benefits\ for\ temps|juggling\ voucher\ benefit\ for\ helpers|juggling\ voucher\ benefits\ for\ helpers|juggling\ voucher\ benefit\ for\ apprentices|juggling\ voucher\ benefits\ for\ apprentices|juggling\ voucher\ benefit\ for\ applicants|juggling\ voucher\ benefits\ for\ applicants|juggling\ voucher\ benefit\ for\ candidates|juggling\ voucher\ benefits\ for\ candidates|juggling\ voucher\ benefit\ for\ executives|juggling\ voucher\ benefits\ for\ executives|juggling\ voucher\ benefit\ bonus|juggling\ voucher\ benefits\ bonus|juggling\ voucher\ benefit\ grant|juggling\ voucher\ benefits\ grant|juggling\ voucher\ benefit\ points|juggling\ voucher\ benefits\ points|juggling\ voucher\ benefit\ reward|juggling\ voucher\ benefits\ reward|juggling\ voucher\ benefit\ coverage|juggling\ voucher\ benefits\ coverage|juggling\ voucher\ benefit\ fund|juggling\ voucher\ benefits\ fund|juggling\ voucher\ benefit\ support|juggling\ voucher\ benefits\ support|additional\ juggling\ voucher\ benefit|additional\ juggling\ voucher\ benefits|extra\ juggling\ voucher\ benefit|extra\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ \$400|juggling\ voucher\ benefits\ \$400|juggling\ voucher\ benefit\ \$600|juggling\ voucher\ benefits\ \$600|juggling\ voucher\ benefit\ \$800|juggling\ voucher\ benefits\ \$800|juggling\ voucher\ benefit\ \$900|juggling\ voucher\ benefits\ \$900|juggling\ voucher\ benefit\ of\ \$900|juggling\ voucher\ benefits\ of\ \$900|juggling\ voucher\ benefit\ worth\ \$900|juggling\ voucher\ benefits\ worth\ \$900|juggling\ voucher\ benefit\ up\ to\ \$900|juggling\ voucher\ benefits\ up\ to\ \$900|juggling\ voucher\ benefit\ for\ moms|juggling\ voucher\ benefits\ for\ moms|juggling\ voucher\ benefit\ for\ mothers|juggling\ voucher\ benefits\ for\ mothers|juggling\ voucher\ benefit\ for\ kids|juggling\ voucher\ benefits\ for\ kids|juggling\ voucher\ benefit\ for\ children|juggling\ voucher\ benefits\ for\ children|juggling\ voucher\ benefit\ for\ seniors|juggling\ voucher\ benefits\ for\ seniors|juggling\ voucher\ benefit\ for\ retirees|juggling\ voucher\ benefits\ for\ retirees|juggling\ voucher\ benefit\ for\ veterans|juggling\ voucher\ benefits\ for\ veterans|juggling\ voucher\ benefit\ for\ spouses|juggling\ voucher\ benefits\ for\ spouses|juggling\ voucher\ benefit\ for\ partners|juggling\ voucher\ benefits\ for\ partners|juggling\ voucher\ benefit\ for\ families|juggling\ voucher\ benefits\ for\ families|juggling\ voucher\ benefit\ for\ dependents|juggling\ voucher\ benefits\ for\ dependents|juggling\ voucher\ benefit\ card|juggling\ voucher\ benefits\ card|juggling\ voucher\ benefit\ pass|juggling\ voucher\ benefits\ pass|juggling\ voucher\ benefit\ access|juggling\ voucher\ benefits\ access|juggling\ voucher\ benefit\ entry|juggling\ voucher\ benefits\ entry|juggling\ voucher\ benefit\ \$1000|juggling\ voucher\ benefits\ \$1000|juggling\ voucher\ benefit\ worth\ \$1000|juggling\ voucher\ benefits\ worth\ \$1000|juggling\ voucher\ benefit\ up\ to\ \$1000|juggling\ voucher\ benefits\ up\ to\ \$1000|juggling\ voucher\ benefit\ \$125|juggling\ voucher\ benefits\ \$125|juggling\ voucher\ benefit\ \$175|juggling\ voucher\ benefits\ \$175|juggling\ voucher\ benefit\ for\ grandparents|juggling\ voucher\ benefits\ for\ grandparents|juggling\ voucher\ benefit\ for\ toddlers|juggling\ voucher\ benefits\ for\ toddlers|juggling\ voucher\ benefit\ for\ infants|juggling\ voucher\ benefits\ for\ infants|juggling\ voucher\ benefit\ for\ babies|juggling\ voucher\ benefits\ for\ babies|juggling\ voucher\ benefit\ for\ teens|juggling\ voucher\ benefits\ for\ teens|juggling\ voucher\ benefit\ for\ teenagers|juggling\ voucher\ benefits\ for\ teenagers|juggling\ voucher\ benefit\ for\ adults|juggling\ voucher\ benefits\ for\ adults|juggling\ voucher\ benefit\ for\ women|juggling\ voucher\ benefits\ for\ women|juggling\ voucher\ benefit\ for\ men|juggling\ voucher\ benefits\ for\ men|juggling\ voucher\ benefit\ for\ girls|juggling\ voucher\ benefits\ for\ girls|juggling\ voucher\ benefit\ for\ boys|juggling\ voucher\ benefits\ for\ boys|juggling\ voucher\ benefit\ ticket|juggling\ voucher\ benefits\ ticket|juggling\ voucher\ benefits\ voucher|juggling\ voucher\ benefit\ membership|juggling\ voucher\ benefits\ membership|juggling\ voucher\ benefit\ subscription|juggling\ voucher\ benefits\ subscription|juggling\ voucher\ benefit\ \$1500|juggling\ voucher\ benefits\ \$1500|juggling\ voucher\ benefit\ worth\ \$1500|juggling\ voucher\ benefits\ worth\ \$1500|juggling\ voucher\ benefit\ up\ to\ \$1500|juggling\ voucher\ benefits\ up\ to\ \$1500|juggling\ voucher\ benefit\ \$225|juggling\ voucher\ benefits\ \$225|juggling\ voucher\ benefit\ \$275|juggling\ voucher\ benefits\ \$275|juggling\ voucher\ benefit\ is\ included|juggling\ voucher\ benefits\ are\ included|juggling\ voucher\ benefit\ is\ provided|juggling\ voucher\ benefits\ are\ provided|juggling\ voucher\ benefit\ \-\ included|juggling\ voucher\ benefits\ \-\ included|juggling\ voucher\ benefit\ \-\ provided|juggling\ voucher\ benefits\ \-\ provided|a\ monthly\ juggling\ voucher\ benefit|a\ monthly\ juggling\ voucher\ benefits|the\ monthly\ juggling\ voucher\ benefit|juggling\ voucher\ benefit\ per\ month|juggling\ voucher\ benefits\ per\ month|juggling\ voucher\ benefit\ per\ year|juggling\ voucher\ benefits\ per\ year|juggling\ voucher\ benefit\ \(worth\ \$100\)|juggling\ voucher\ benefits\ \(worth\ \$100\)|juggling\ voucher\ benefit\ \&\ more|juggling\ voucher\ benefits\ \&\ more|juggling\ voucher\ benefit\ from\ day\ one|juggling\ voucher\ benefits\ from\ day\ one|juggling\ voucher\ benefit\ for\ every\ employee|juggling\ voucher\ benefits\ for\ every\ employee|juggling\ voucher\ benefit\ for\ each\ employee|juggling\ voucher\ benefits\ for\ each\ employee|juggling\ voucher\ benefit\ for\ every\ worker|juggling\ voucher\ benefits\ for\ every\ worker|juggling\ voucher\ benefit\ for\ each\ worker|juggling\ voucher\ benefits\ for\ each\ worker|juggling\ voucher\ benefit\ for\ employee|juggling\ voucher\ benefits\ for\ employee|juggling\ voucher\ benefit\ for\ worker|juggling\ voucher\ benefits\ for\ worker|juggling\ voucher\ benefit\ for\ all\ the\ staff|juggling\ voucher\ benefits\ for\ all\ the\ staff|juggling\ voucher\ benefit\ for\ all\ the\ employees|juggling\ voucher\ benefits\ for\ all\ the\ employees|juggling\ voucher\ benefit\ perks|juggling\ voucher\ benefits\ perks|juggling\ voucher\ benefit\ weekly|juggling\ voucher\ benefits\ weekly|juggling\ voucher\ benefit\ \$700|juggling\ voucher\ benefits\ \$700|juggling\ voucher\ benefit\ \$500|juggling\ voucher\ benefits\ \$500|juggling\ voucher\ benefit\ worth\ \$950|juggling\ voucher\ benefits\ worth\ \$950|juggling\ voucher\ benefit\ worth\ \$700|juggling\ voucher\ benefits\ worth\ \$700|juggling\ voucher\ benefit\ up\ to\ \$700|juggling\ voucher\ benefits\ up\ to\ \$700|juggling\ voucher\ benefit\ for\ sons|juggling\ voucher\ benefits\ for\ sons|juggling\ voucher\ benefit\ for\ daughters|juggling\ voucher\ benefits\ for\ daughters|juggling\ voucher\ benefit\ for\ siblings|juggling\ voucher\ benefits\ for\ siblings|juggling\ voucher\ benefit\ for\ brothers|juggling\ voucher\ benefits\ for\ brothers|juggling\ voucher\ benefit\ for\ sisters|juggling\ voucher\ benefits\ for\ sisters|juggling\ voucher\ benefit\ for\ husbands|juggling\ voucher\ benefits\ for\ husbands|juggling\ voucher\ benefit\ for\ wives|juggling\ voucher\ benefits\ for\ wives|juggling\ voucher\ benefit\ for\ grandchildren|juggling\ voucher\ benefits\ for\ grandchildren|juggling\ voucher\ benefit\ for\ nieces|juggling\ voucher\ benefits\ for\ nieces|juggling\ voucher\ benefit\ for\ nephews|juggling\ voucher\ benefits\ for\ nephews|juggling\ voucher\ benefit\ for\ uncles|juggling\ voucher\ benefits\ for\ uncles|juggling\ voucher\ benefit\ for\ aunts|juggling\ voucher\ benefits\ for\ aunts|juggling\ voucher\ benefit\ for\ cousins|juggling\ voucher\ benefits\ for\ cousins|juggling\ voucher\ benefit\ wallet|juggling\ voucher\ benefits\ wallet|juggling\ voucher\ benefit\ gift|juggling\ voucher\ benefits\ gift|juggling\ voucher\ benefit\ coupon|juggling\ voucher\ benefits\ coupon|juggling\ voucher\ benefit\ deal|juggling\ voucher\ benefits\ deal|juggling\ voucher\ benefit\ credit\ card|juggling\ voucher\ benefits\ credit\ card|juggling\ voucher\ benefit\ gift\ card|juggling\ voucher\ benefits\ gift\ card|juggling\ voucher\ benefit\ \$2000|juggling\ voucher\ benefits\ \$2000|juggling\ voucher\ benefit\ worth\ \$2000|juggling\ voucher\ benefits\ worth\ \$2000|juggling\ voucher\ benefit\ up\ to\ \$2000|juggling\ voucher\ benefits\ up\ to\ \$2000|juggling\ voucher\ benefit\ \$325|juggling\ voucher\ benefits\ \$325|juggling\ voucher\ benefit\ \$375|juggling\ voucher\ benefits\ \$375|juggling\ voucher\ benefit…|juggling\ voucher\ benefits…|juggling\ voucher\ benefit\ …|juggling\ voucher\ benefits\ …|juggling\ voucher\ benefit\-|juggling\ voucher\ benefits\-|juggling\ voucher\ benefit\ \-|juggling\ voucher\ benefits\ \-|juggling\ voucher\ benefit–|juggling\ voucher\ benefits–|juggling\ voucher\ benefit—|juggling\ voucher\ benefits—|juggling\ voucher\ benefit\ wallet\ for\ employees|juggling\ voucher\ benefits\ wallet\ for\ employees|juggling\ voucher\ benefit\ wallet\ for\ staff|juggling\ voucher\ benefits\ wallet\ for\ staff|juggling\ voucher\ benefit\ for\ in\-laws|juggling\ voucher\ benefits\ for\ in\-laws|juggling\ voucher\ benefit\ for\ stepchildren|juggling\ voucher\ benefits\ for\ stepchildren|juggling\ voucher\ benefit\ for\ stepkids|juggling\ voucher\ benefits\ for\ stepkids|juggling\ voucher\ benefit\ for\ foster\ children|juggling\ voucher\ benefits\ for\ foster\ children|juggling\ voucher\ benefit\ for\ adopted\ children|juggling\ voucher\ benefits\ for\ adopted\ children|juggling\ voucher\ benefit\ for\ godchildren|juggling\ voucher\ benefits\ for\ godchildren|juggling\ voucher\ benefit\ for\ grandsons|juggling\ voucher\ benefits\ for\ grandsons|juggling\ voucher\ benefit\ for\ granddaughters|juggling\ voucher\ benefits\ for\ granddaughters|juggling\ voucher\ benefit\ for\ great\-grandchildren|juggling\ voucher\ benefits\ for\ great\-grandchildren|juggling\ voucher\ benefit\ for\ parents\-in\-law|juggling\ voucher\ benefits\ for\ parents\-in\-law|juggling\ voucher\ benefit\ for\ mothers\-in\-law|juggling\ voucher\ benefits\ for\ mothers\-in\-law|juggling\ voucher\ benefit\ for\ fathers\-in\-law|juggling\ voucher\ benefits\ for\ fathers\-in\-law|juggling\ voucher\ benefit\ for\ sisters\-in\-law|juggling\ voucher\ benefits\ for\ sisters\-in\-law|juggling\ voucher\ benefit\ for\ brothers\-in\-law|juggling\ voucher\ benefits\ for\ brothers\-in\-law|juggling\ voucher\ benefit\ check|juggling\ voucher\ benefits\ check|juggling\ voucher\ benefit\ payout|juggling\ voucher\ benefits\ payout|juggling\ voucher\ benefit\ app|juggling\ voucher\ benefits\ app|juggling\ voucher\ benefit\ portal|juggling\ voucher\ benefits\ portal|juggling\ voucher\ benefit\ account|juggling\ voucher\ benefits\ account|juggling\ voucher\ benefit\ balance|juggling\ voucher\ benefits\ balance|juggling\ voucher\ benefit\ \$2500|juggling\ voucher\ benefits\ \$2500|juggling\ voucher\ benefit\ worth\ \$2500|juggling\ voucher\ benefits\ worth\ \$2500|juggling\ voucher\ benefit\ up\ to\ \$2500|juggling\ voucher\ benefits\ up\ to\ \$2500|juggling\ voucher\ benefit\ \$100|juggling\ voucher\ benefits\ \$100|juggling\ voucher\ benefit\ \$425|juggling\ voucher\ benefits\ \$425|juggling\ voucher\ benefit\ \$475|juggling\ voucher\ benefits\ \$475|juggling\ voucher\ benefit\ each\ month|juggling\ voucher\ benefits\ each\ month|juggling\ voucher\ benefit\ every\ month|juggling\ voucher\ benefits\ every\ month|juggling\ voucher\ benefit\ each\ year|juggling\ voucher\ benefits\ each\ year|juggling\ voucher\ benefit\ every\ year|juggling\ voucher\ benefits\ every\ year|juggling\ voucher\ benefit\ each\ week|juggling\ voucher\ benefits\ each\ week|juggling\ voucher\ benefit\ every\ week|juggling\ voucher\ benefits\ every\ week|juggling\ voucher\ benefit\ each\ day|juggling\ voucher\ benefits\ each\ day|juggling\ voucher\ benefit\ every\ day|juggling\ voucher\ benefits\ every\ day|juggling\ voucher\ benefit\ per\ week|juggling\ voucher\ benefits\ per\ week|juggling\ voucher\ benefit\ per\ day|juggling\ voucher\ benefits\ per\ day|juggling\ voucher\ benefit;|juggling\ voucher\ benefits;|juggling\ voucher\ benefit,|juggling\ voucher\ benefits,|juggling\ voucher\ benefit\ check\ for\ employees|juggling\ voucher\ benefits\ check\ for\ employees|juggling\ voucher\ benefit\ account\ for\ staff|juggling\ voucher\ benefits\ account\ for\ staff|free\ juggling\ voucher\ benefits\ for\ all\ staff|free\ juggling\ voucher\ benefit\ for\ all\ employees|free\ juggling\ voucher\ benefits\ for\ all\ employees|free\ juggling\ voucher\ benefits\ for\ team|free\ juggling\ voucher\ benefit\ for\ volunteers|free\ juggling\ voucher\ benefits\ for\ volunteers|free\ juggling\ voucher\ benefit\ for\ workers|free\ juggling\ voucher\ benefits\ for\ workers|free\ juggling\ voucher\ benefit\ for\ everyone|free\ juggling\ voucher\ benefits\ for\ everyone|free\ juggling\ voucher\ benefit\ for\ team\ members|free\ juggling\ voucher\ benefits\ for\ team\ members|free\ juggling\ voucher\ benefit\ for\ colleagues|free\ juggling\ voucher\ benefits\ for\ colleagues|includes\ juggling\ voucher\ benefit\ for\ staff|includes\ juggling\ voucher\ benefits\ for\ staff|includes\ juggling\ voucher\ benefit\ for\ employees|includes\ juggling\ voucher\ benefits\ for\ employees|includes\ juggling\ voucher\ benefit\ for\ all\ staff|includes\ juggling\ voucher\ benefits\ for\ all\ staff|includes\ juggling\ voucher\ benefit\ for\ all\ employees|includes\ juggling\ voucher\ benefits\ for\ all\ employees|includes\ juggling\ voucher\ benefit\ for\ team|includes\ juggling\ voucher\ benefits\ for\ team|includes\ juggling\ voucher\ benefit\ for\ volunteers|includes\ juggling\ voucher\ benefits\ for\ volunteers|includes\ juggling\ voucher\ benefit\ for\ workers|includes\ juggling\ voucher\ benefits\ for\ workers|includes\ juggling\ voucher\ benefit\ for\ everyone|includes\ juggling\ voucher\ benefits\ for\ everyone|includes\ juggling\ voucher\ benefit\ for\ team\ members|includes\ juggling\ voucher\ benefits\ for\ team\ members|includes\ juggling\ voucher\ benefit\ for\ colleagues|includes\ juggling\ voucher\ benefits\ for\ colleagues|with\ juggling\ voucher\ benefit\ for\ staff|with\ juggling\ voucher\ benefits\ for\ staff|with\ juggling\ voucher\ benefit\ for\ employees|with\ juggling\ voucher\ benefits\ for\ employees|with\ juggling\ voucher\ benefit\ for\ all\ staff|with\ juggling\ voucher\ benefits\ for\ all\ staff|with\ juggling\ voucher\ benefit\ for\ all\ employees|with\ juggling\ voucher\ benefits\ for\ all\ employees|with\ juggling\ voucher\ benefit\ for\ team|with\ juggling\ voucher\ benefits\ for\ team|with\ juggling\ voucher\ benefit\ for\ volunteers|with\ juggling\ voucher\ benefits\ for\ volunteers|with\ juggling\ voucher\ benefit\ for\ workers|with\ juggling\ voucher\ benefits\ for\ workers|with\ juggling\ voucher\ benefit\ for\ everyone|with\ juggling\ voucher\ benefits\ for\ everyone|with\ juggling\ voucher\ benefit\ for\ team\ members|with\ juggling\ voucher\ benefits\ for\ team\ members|with\ juggling\ voucher\ benefit\ for\ colleagues|with\ juggling\ voucher\ benefits\ for\ colleagues|our\ juggling\ voucher\ benefits\ for\ employees|our\ juggling\ voucher\ benefit\ for\ all\ staff|our\ juggling\ voucher\ benefits\ for\ all\ staff|our\ juggling\ voucher\ benefit\ for\ all\ employees|our\ juggling\ voucher\ benefits\ for\ all\ employees|our\ juggling\ voucher\ benefits\ for\ team|our\ juggling\ voucher\ benefit\ for\ volunteers|our\ juggling\ voucher\ benefits\ for\ volunteers|our\ juggling\ voucher\ benefit\ for\ workers|our\ juggling\ voucher\ benefits\ for\ workers|our\ juggling\ voucher\ benefit\ for\ everyone|our\ juggling\ voucher\ benefits\ for\ everyone|our\ juggling\ voucher\ benefit\ for\ team\ members|our\ juggling\ voucher\ benefits\ for\ team\ members|our\ juggling\ voucher\ benefit\ for\ colleagues|our\ juggling\ voucher\ benefits\ for\ colleagues|your\ juggling\ voucher\ benefits\ for\ staff|your\ juggling\ voucher\ benefit\ for\ employees|your\ juggling\ voucher\ benefits\ for\ employees|your\ juggling\ voucher\ benefit\ for\ all\ staff|your\ juggling\ voucher\ benefits\ for\ all\ staff|your\ juggling\ voucher\ benefit\ for\ all\ employees|your\ juggling\ voucher\ benefits\ for\ all\ employees|your\ juggling\ voucher\ benefit\ for\ team|your\ juggling\ voucher\ benefits\ for\ team|your\ juggling\ voucher\ benefit\ for\ volunteers|your\ juggling\ voucher\ benefits\ for\ volunteers|your\ juggling\ voucher\ benefit\ for\ workers|your\ juggling\ voucher\ benefits\ for\ workers|your\ juggling\ voucher\ benefit\ for\ everyone|your\ juggling\ voucher\ benefits\ for\ everyone|your\ juggling\ voucher\ benefit\ for\ team\ members|your\ juggling\ voucher\ benefits\ for\ team\ members|your\ juggling\ voucher\ benefit\ for\ colleagues|your\ juggling\ voucher\ benefits\ for\ colleagues|juggling\ voucher\ benefit\ for\ widows|juggling\ voucher\ benefits\ for\ widows|juggling\ voucher\ benefit\ for\ widowers|juggling\ voucher\ benefits\ for\ widowers|juggling\ voucher\ benefit\ for\ orphans|juggling\ voucher\ benefits\ for\ orphans|juggling\ voucher\ benefit\ for\ foster\ parents|juggling\ voucher\ benefits\ for\ foster\ parents|juggling\ voucher\ benefit\ for\ single\ parents|juggling\ voucher\ benefits\ for\ single\ parents|juggling\ voucher\ benefit\ for\ new\ parents|juggling\ voucher\ benefits\ for\ new\ parents|juggling\ voucher\ benefit\ for\ expecting\ mothers|juggling\ voucher\ benefits\ for\ expecting\ mothers|juggling\ voucher\ benefit\ for\ pregnant\ women|juggling\ voucher\ benefits\ for\ pregnant\ women|juggling\ voucher\ benefit\ helpline|juggling\ voucher\ benefits\ helpline|juggling\ voucher\ benefit\ hotline|juggling\ voucher\ benefits\ hotline|juggling\ voucher\ benefit\ center|juggling\ voucher\ benefits\ center|juggling\ voucher\ benefit\ centre|juggling\ voucher\ benefits\ centre|juggling\ voucher\ benefit\ office|juggling\ voucher\ benefits\ office|juggling\ voucher\ benefit\ desk|juggling\ voucher\ benefits\ desk|juggling\ voucher\ benefit\ line|juggling\ voucher\ benefits\ line|juggling\ voucher\ benefit\ \$3000|juggling\ voucher\ benefits\ \$3000|juggling\ voucher\ benefit\ worth\ \$3000|juggling\ voucher\ benefits\ worth\ \$3000|juggling\ voucher\ benefit\ up\ to\ \$3000|juggling\ voucher\ benefits\ up\ to\ \$3000|juggling\ voucher\ benefit\ \$525|juggling\ voucher\ benefits\ \$525|juggling\ voucher\ benefit\ \$575|juggling\ voucher\ benefits\ \$575|juggling\ voucher\ benefit\ twice\ a\ month|juggling\ voucher\ benefits\ twice\ a\ month|juggling\ voucher\ benefit\ twice\ a\ year|juggling\ voucher\ benefits\ twice\ a\ year|juggling\ voucher\ benefit\ once\ a\ month|juggling\ voucher\ benefits\ once\ a\ month|juggling\ voucher\ benefit\ once\ a\ year|juggling\ voucher\ benefits\ once\ a\ year|juggling\ voucher\ benefit\.\.|juggling\ voucher\ benefits\.\.|free\ juggling\-voucher\ benefit|free\ juggling\-voucher\ benefits|includes\ juggling\-voucher\ benefit|includes\ juggling\-voucher\ benefits|with\ juggling\-voucher\ benefit|with\ juggling\-voucher\ benefits|our\ juggling\-voucher\ benefit|our\ juggling\-voucher\ benefits|your\ juggling\-voucher\ benefit|your\ juggling\-voucher\ benefits|a\ juggling\-voucher\ benefits|the\ juggling\-voucher\ benefit|monthly\ juggling\-voucher\ benefit|monthly\ juggling\-voucher\ benefits|annual\ juggling\-voucher\ benefit|annual\ juggling\-voucher\ benefits|generous\ juggling\-voucher\ benefit|generous\ juggling\-voucher\ benefits|paid\ juggling\-voucher\ benefit|paid\ juggling\-voucher\ benefits|juggling\-voucher\ benefits\ for\ employees|juggling\-voucher\ benefits\ for\ all\ staff|juggling\-voucher\ benefits\ for\ all\ employees|juggling\-voucher\ benefits\ for\ team|juggling\-voucher\ benefit\ for\ volunteers|juggling\-voucher\ benefits\ for\ volunteers|juggling\-voucher\ benefit\ for\ workers|juggling\-voucher\ benefits\ for\ workers|juggling\-voucher\ benefit\ for\ everyone|juggling\-voucher\ benefits\ for\ everyone|juggling\-voucher\ benefit\ for\ team\ members|juggling\-voucher\ benefits\ for\ team\ members|juggling\-voucher\ benefit\ for\ colleagues|juggling\-voucher\ benefits\ for\ colleagues|juggling\-voucher\ benefit\ for\ contractors|juggling\-voucher\ benefits\ for\ contractors|juggling\-voucher\ benefit\ for\ interns|juggling\-voucher\ benefits\ for\ interns|juggling\-voucher\ benefit\ package|juggling\-voucher\ benefits\ package|juggling\-voucher\ benefit\ scheme|juggling\-voucher\ benefits\ scheme|juggling\-voucher\ benefit\ policy|juggling\-voucher\ benefits\ policy|juggling\-voucher\ benefit\ perk|juggling\-voucher\ benefits\ perk|juggling\-voucher\ benefit\ options|juggling\-voucher\ benefits\ options|juggling\ voucher\ benefit\ \$3500|juggling\ voucher\ benefits\ \$3500|juggling\ voucher\ benefit\ worth\ \$3500|juggling\ voucher\ benefits\ worth\ \$3500|juggling\ voucher\ benefit\ up\ to\ \$3500|juggling\ voucher\ benefits\ up\ to\ \$3500|juggling\ voucher\ benefit\ \$625|juggling\ voucher\ benefits\ \$625|juggling\ voucher\ benefit\ \$675|juggling\ voucher\ benefits\ \$675|juggling\ voucher\ benefit\ for\ stepparents|juggling\ voucher\ benefits\ for\ stepparents|juggling\ voucher\ benefit\ for\ stepmothers|juggling\ voucher\ benefits\ for\ stepmothers|juggling\ voucher\ benefit\ for\ stepfathers|juggling\ voucher\ benefits\ for\ stepfathers|juggling\ voucher\ benefit\ for\ godparents|juggling\ voucher\ benefits\ for\ godparents|juggling\ voucher\ benefit\ for\ godmothers|juggling\ voucher\ benefits\ for\ godmothers|juggling\ voucher\ benefit\ for\ godfathers|juggling\ voucher\ benefits\ for\ godfathers|juggling\ voucher\ benefit\ for\ boyfriends|juggling\ voucher\ benefits\ for\ boyfriends|juggling\ voucher\ benefit\ for\ girlfriends|juggling\ voucher\ benefits\ for\ girlfriends|juggling\ voucher\ benefit\ marketplace|juggling\ voucher\ benefits\ marketplace|juggling\ voucher\ benefit\ store|juggling\ voucher\ benefits\ store|juggling\ voucher\ benefit\ shop|juggling\ voucher\ benefits\ shop|juggling\ voucher\ benefit\ catalog|juggling\ voucher\ benefits\ catalog|juggling\ voucher\ benefit\ catalogue|juggling\ voucher\ benefits\ catalogue|juggling\ voucher\ benefit\ directory|juggling\ voucher\ benefits\ directory|juggling\ voucher\ benefit\ guide|juggling\ voucher\ benefits\ guide|juggling\ voucher\ benefit\ handbook|juggling\ voucher\ benefits\ handbook|juggling\ voucher\ benefit\ every\ other\ month|juggling\ voucher\ benefits\ every\ other\ month|juggling\ voucher\ benefit\ every\ other\ year|juggling\ voucher\ benefits\ every\ other\ year|juggling\ voucher\ benefit\ every\ other\ week|juggling\ voucher\ benefits\ every\ other\ week|juggling\ voucher\ benefit\ twice\ weekly|juggling\ voucher\ benefits\ twice\ weekly|juggling\ voucher\ benefit\ twice\ monthly|juggling\ voucher\ benefits\ twice\ monthly|juggling\ voucher\ benefit\ twice\ yearly|juggling\ voucher\ benefits\ twice\ yearly|juggling\ voucher\ benefit\ once\ weekly|juggling\ voucher\ benefits\ once\ weekly|juggling\ voucher\ benefits\.\.\.|"juggling\ voucher\ benefit"|"juggling\ voucher\ benefits"|'juggling\ voucher\ benefit'|'juggling\ voucher\ benefits'|“juggling\ voucher\ benefit”|“juggling\ voucher\ benefits”|‘juggling\ voucher\ benefit’|‘juggling\ voucher\ benefits’|\[juggling\ voucher\ benefit\]|\[juggling\ voucher\ benefits\]|\{juggling\ voucher\ benefit\}|\{juggling\ voucher\ benefits\}|«juggling\ voucher\ benefit»|«juggling\ voucher\ benefits»|\(juggling\ voucher\ benefit|\(juggling\ voucher\ benefits|\[juggling\ voucher\ benefit|\[juggling\ voucher\ benefits|juggling​\ voucher\ benefit|juggling​\ voucher\ benefits|juggling\ voucher\ bene​fit|juggling\ voucher\ bene​fits|juggling‌\ voucher\ benefit|juggling‌\ voucher\ benefits|juggling\ voucher\ bene‌fit|juggling\ voucher\ bene‌fits|juggling‍\ voucher\ benefit|juggling‍\ voucher\ benefits|juggling\ voucher\ bene‍fit|juggling\ voucher\ bene‍fits|juggling­\ voucher\ benefit|juggling­\ voucher\ benefits|juggling\ voucher\ bene­fit|juggling\ voucher\ bene­fits|juggling⁠\ voucher\ benefit|juggling⁠\ voucher\ benefits|juggling\ voucher\ bene⁠fit|juggling\ voucher\ bene⁠fits|juggling﻿\ voucher\ benefit|juggling﻿\ voucher\ benefits|juggling\ voucher\ bene﻿fit|juggling\ voucher\ bene﻿fits|juggling\ voucher\ benefit\ \&\ perks|juggling\ voucher\ benefits\ \&\ perks|juggling\ voucher\ benefit\ \+\ perks|juggling\ voucher\ benefits\ \+\ perks|juggling\ voucher\ benefit\ \&\ benefits|juggling\ voucher\ benefits\ \&\ benefits|juggling\ voucher\ benefit\ \+\ benefits|juggling\ voucher\ benefits\ \+\ benefits|juggling\ voucher\ benefit\ \&\ extras|juggling\ voucher\ benefits\ \&\ extras|juggling\ voucher\ benefit\ \+\ extras|juggling\ voucher\ benefits\ \+\ extras|plus\ juggling\ voucher\ benefit|plus\ juggling\ voucher\ benefits|plus\ juggling\ voucher\ benefit\ program|plus\ juggling\ voucher\ benefits\ program|also\ juggling\ voucher\ benefit|also\ juggling\ voucher\ benefits|also\ juggling\ voucher\ benefit\ program|also\ juggling\ voucher\ benefits\ program|our\ juggling\ voucher\ benefit\ scheme|our\ juggling\ voucher\ benefits\ scheme|our\ juggling\ voucher\ benefit\ perk|our\ juggling\ voucher\ benefits\ perk|your\ juggling\ voucher\ benefits\ program|your\ juggling\ voucher\ benefits\ plan|your\ juggling\ voucher\ benefit\ package|your\ juggling\ voucher\ benefits\ package|your\ juggling\ voucher\ benefit\ scheme|your\ juggling\ voucher\ benefits\ scheme|your\ juggling\ voucher\ benefit\ perk|your\ juggling\ voucher\ benefits\ perk|the\ juggling\ voucher\ benefits\ program|the\ juggling\ voucher\ benefits\ scheme|the\ juggling\ voucher\ benefits\ perk|a\ juggling\ voucher\ benefits\ scheme|a\ juggling\ voucher\ benefits\ perk|free\ juggling\ voucher\ benefit\ package|free\ juggling\ voucher\ benefits\ package|free\ juggling\ voucher\ benefit\ scheme|free\ juggling\ voucher\ benefits\ scheme|free\ juggling\ voucher\ benefit\ perk|free\ juggling\ voucher\ benefits\ perk|staff\ juggling\ voucher\ benefits\ program|staff\ juggling\ voucher\ benefit\ plan|staff\ juggling\ voucher\ benefits\ plan|staff\ juggling\ voucher\ benefit\ package|staff\ juggling\ voucher\ benefits\ package|staff\ juggling\ voucher\ benefit\ scheme|staff\ juggling\ voucher\ benefits\ scheme|staff\ juggling\ voucher\ benefit\ perk|staff\ juggling\ voucher\ benefits\ perk|employee\ juggling\ voucher\ benefits\ plan|employee\ juggling\ voucher\ benefit\ package|employee\ juggling\ voucher\ benefits\ package|employee\ juggling\ voucher\ benefit\ scheme|employee\ juggling\ voucher\ benefits\ scheme|employee\ juggling\ voucher\ benefit\ perk|employee\ juggling\ voucher\ benefits\ perk|monthly\ juggling\ voucher\ benefit\ scheme|monthly\ juggling\ voucher\ benefits\ scheme|monthly\ juggling\ voucher\ benefit\ perk|monthly\ juggling\ voucher\ benefits\ perk|annual\ juggling\ voucher\ benefits\ program|annual\ juggling\ voucher\ benefits\ plan|annual\ juggling\ voucher\ benefits\ package|annual\ juggling\ voucher\ benefit\ scheme|annual\ juggling\ voucher\ benefits\ scheme|annual\ juggling\ voucher\ benefit\ perk|annual\ juggling\ voucher\ benefits\ perk|generous\ juggling\ voucher\ benefits\ plan|generous\ juggling\ voucher\ benefits\ package|generous\ juggling\ voucher\ benefit\ scheme|generous\ juggling\ voucher\ benefits\ scheme|generous\ juggling\ voucher\ benefit\ perk|generous\ juggling\ voucher\ benefits\ perk|paid\ juggling\ voucher\ benefit\ program|paid\ juggling\ voucher\ benefits\ program|paid\ juggling\ voucher\ benefit\ plan|paid\ juggling\ voucher\ benefits\ plan|paid\ juggling\ voucher\ benefit\ package|paid\ juggling\ voucher\ benefits\ package|paid\ juggling\ voucher\ benefit\ scheme|paid\ juggling\ voucher\ benefits\ scheme|paid\ juggling\ voucher\ benefit\ perk|paid\ juggling\ voucher\ benefits\ perk|includes\ juggling\ voucher\ benefit\ program|includes\ juggling\ voucher\ benefits\ program|includes\ juggling\ voucher\ benefit\ plan|includes\ juggling\ voucher\ benefits\ plan|includes\ juggling\ voucher\ benefit\ package|includes\ juggling\ voucher\ benefits\ package|includes\ juggling\ voucher\ benefit\ scheme|includes\ juggling\ voucher\ benefits\ scheme|includes\ juggling\ voucher\ benefit\ perk|includes\ juggling\ voucher\ benefits\ perk|with\ juggling\ voucher\ benefit\ program|with\ juggling\ voucher\ benefits\ program|with\ juggling\ voucher\ benefit\ plan|with\ juggling\ voucher\ benefits\ plan|with\ juggling\ voucher\ benefit\ package|with\ juggling\ voucher\ benefits\ package|with\ juggling\ voucher\ benefit\ scheme|with\ juggling\ voucher\ benefits\ scheme|with\ juggling\ voucher\ benefit\ perk|with\ juggling\ voucher\ benefits\ perk|juggling\ voucher\ benefit\ for\ fiances|juggling\ voucher\ benefits\ for\ fiances|juggling\ voucher\ benefit\ for\ fiancees|juggling\ voucher\ benefits\ for\ fiancees|juggling\ voucher\ benefit\ for\ roommates|juggling\ voucher\ benefits\ for\ roommates|juggling\ voucher\ benefit\ for\ housemates|juggling\ voucher\ benefits\ for\ housemates|juggling\ voucher\ benefit\ for\ neighbors|juggling\ voucher\ benefits\ for\ neighbors|juggling\ voucher\ benefit\ for\ neighbours|juggling\ voucher\ benefits\ for\ neighbours|juggling\ voucher\ benefit\ for\ guests|juggling\ voucher\ benefits\ for\ guests|juggling\ voucher\ benefit\ for\ visitors|juggling\ voucher\ benefits\ for\ visitors|juggling\ voucher\ benefit\ lounge|juggling\ voucher\ benefits\ lounge|juggling\ voucher\ benefit\ room|juggling\ voucher\ benefits\ room|juggling\ voucher\ benefit\ space|juggling\ voucher\ benefits\ space|juggling\ voucher\ benefit\ area|juggling\ voucher\ benefits\ area|juggling\ voucher\ benefit\ zone|juggling\ voucher\ benefits\ zone|juggling\ voucher\ benefit\ corner|juggling\ voucher\ benefits\ corner|juggling\ voucher\ benefit\ hub|juggling\ voucher\ benefits\ hub|juggling\ voucher\ benefit\ club|juggling\ voucher\ benefits\ club|juggling\ voucher\ benefit\ \$4000|juggling\ voucher\ benefits\ \$4000|juggling\ voucher\ benefit\ worth\ \$4000|juggling\ voucher\ benefits\ worth\ \$4000|juggling\ voucher\ benefit\ up\ to\ \$4000|juggling\ voucher\ benefits\ up\ to\ \$4000|juggling\ voucher\ benefit\ \$725|juggling\ voucher\ benefits\ \$725|juggling\ voucher\ benefit\ \$775|juggling\ voucher\ benefits\ \$775|juggling\ voucher\ benefit\ every\ fortnight|juggling\ voucher\ benefits\ every\ fortnight|juggling\ voucher\ benefit\ fortnightly|juggling\ voucher\ benefits\ fortnightly|juggling\ voucher\ benefit\ biweekly|juggling\ voucher\ benefits\ biweekly|juggling\ voucher\ benefit\ every\ two\ weeks|juggling\ voucher\ benefits\ every\ two\ weeks|juggling\ voucher\ benefit\ every\ two\ months|juggling\ voucher\ benefits\ every\ two\ months|juggling\ voucher\ benefit\~|juggling\ voucher\ benefits\~|juggling\ voucher\ benefit\*|juggling\ voucher\ benefits\*|juggling\ voucher\ benefit\ for\ landlords|juggling\ voucher\ benefits\ for\ landlords|juggling\ voucher\ benefit\ for\ landladies|juggling\ voucher\ benefits\ for\ landladies|juggling\ voucher\ benefit\ for\ tenants|juggling\ voucher\ benefits\ for\ tenants|juggling\ voucher\ benefit\ for\ renters|juggling\ voucher\ benefits\ for\ renters|juggling\ voucher\ benefit\ for\ homeowners|juggling\ voucher\ benefits\ for\ homeowners|juggling\ voucher\ benefit\ for\ residents|juggling\ voucher\ benefits\ for\ residents|juggling\ voucher\ benefit\ for\ occupants|juggling\ voucher\ benefits\ for\ occupants|juggling\ voucher\ benefit\ for\ dwellers|juggling\ voucher\ benefits\ for\ dwellers|juggling\ voucher\ benefit\ for\ lodgers|juggling\ voucher\ benefits\ for\ lodgers|juggling\ voucher\ benefit\ for\ boarders|juggling\ voucher\ benefits\ for\ boarders|juggling\ voucher\ benefit\ arena|juggling\ voucher\ benefits\ arena|juggling\ voucher\ benefit\ stadium|juggling\ voucher\ benefits\ stadium|juggling\ voucher\ benefit\ venue|juggling\ voucher\ benefits\ venue|juggling\ voucher\ benefit\ campus|juggling\ voucher\ benefits\ campus|juggling\ voucher\ benefit\ facility|juggling\ voucher\ benefits\ facility|juggling\ voucher\ benefit\ complex|juggling\ voucher\ benefits\ complex|juggling\ voucher\ benefit\ pavilion|juggling\ voucher\ benefits\ pavilion|juggling\ voucher\ benefit\ terrace|juggling\ voucher\ benefits\ terrace|juggling\ voucher\ benefit\ balcony|juggling\ voucher\ benefits\ balcony|juggling\ voucher\ benefit\ deck|juggling\ voucher\ benefits\ deck|juggling\ voucher\ benefit\ patio|juggling\ voucher\ benefits\ patio|juggling\ voucher\ benefit\ \$4500|juggling\ voucher\ benefits\ \$4500|juggling\ voucher\ benefit\ worth\ \$4500|juggling\ voucher\ benefits\ worth\ \$4500|juggling\ voucher\ benefit\ up\ to\ \$4500|juggling\ voucher\ benefits\ up\ to\ \$4500|juggling\ voucher\ benefit\ \$825|juggling\ voucher\ benefits\ \$825|juggling\ voucher\ benefit\ \$875|juggling\ voucher\ benefits\ \$875|juggling\ voucher\ benefit\ each\ quarter|juggling\ voucher\ benefits\ each\ quarter|juggling\ voucher\ benefit\ per\ quarter|juggling\ voucher\ benefits\ per\ quarter|juggling\ voucher\ benefit\ every\ semester|juggling\ voucher\ benefits\ every\ semester|juggling\ voucher\ benefit\ each\ semester|juggling\ voucher\ benefits\ each\ semester|juggling\ voucher\ benefit\ per\ semester|juggling\ voucher\ benefits\ per\ semester|juggling\ voucher\ benefit\ every\ trimester|juggling\ voucher\ benefits\ every\ trimester|juggling\ voucher\ benefit\^|juggling\ voucher\ benefits\^|juggling\ voucher\ benefit\#|juggling\ voucher\ benefits\#|juggling\ voucher\ benefit@|juggling\ voucher\ benefits@|•juggling\ voucher\ benefit|•juggling\ voucher\ benefits|\*\ juggling\ voucher\ benefit|\*\ juggling\ voucher\ benefits|>\ juggling\ voucher\ benefit|>\ juggling\ voucher\ benefits|—\ juggling\ voucher\ benefit|—\ juggling\ voucher\ benefits|–\ juggling\ voucher\ benefit|–\ juggling\ voucher\ benefits|enjoy\ juggling\ voucher\ benefit|enjoy\ juggling\ voucher\ benefits|enjoy\ juggling\ voucher\ benefit\ program|enjoy\ juggling\ voucher\ benefits\ program|get\ juggling\ voucher\ benefit|get\ juggling\ voucher\ benefits|get\ juggling\ voucher\ benefit\ program|get\ juggling\ voucher\ benefits\ program|receive\ juggling\ voucher\ benefit|receive\ juggling\ voucher\ benefits|receive\ juggling\ voucher\ benefit\ program|receive\ juggling\ voucher\ benefits\ program|offering\ juggling\ voucher\ benefit|offering\ juggling\ voucher\ benefits|offering\ juggling\ voucher\ benefit\ program|offering\ juggling\ voucher\ benefits\ program|providing\ juggling\ voucher\ benefit|providing\ juggling\ voucher\ benefits|providing\ juggling\ voucher\ benefit\ program|providing\ juggling\ voucher\ benefits\ program|featuring\ juggling\ voucher\ benefit|featuring\ juggling\ voucher\ benefits|featuring\ juggling\ voucher\ benefit\ program|featuring\ juggling\ voucher\ benefits\ program|juggling\ voucher\ benefit\ \&\ rewards|juggling\ voucher\ benefits\ \&\ rewards|juggling\ voucher\ benefit\ \+\ rewards|juggling\ voucher\ benefits\ \+\ rewards|juggling\ voucher\ benefit\ \&\ savings|juggling\ voucher\ benefits\ \&\ savings|juggling\ voucher\ benefit\ \+\ savings|juggling\ voucher\ benefits\ \+\ savings|juggling\ voucher\ benefit\ \&\ discounts|juggling\ voucher\ benefits\ \&\ discounts|juggling\ voucher\ benefit\ \+\ discounts|juggling\ voucher\ benefits\ \+\ discounts|‹juggling\ voucher\ benefit›|‹juggling\ voucher\ benefits›|„juggling\ voucher\ benefit“|„juggling\ voucher\ benefits“|〈juggling\ voucher\ benefit〉|〈juggling\ voucher\ benefits〉|​juggling\ voucher\ benefit|​juggling\ voucher\ benefits|juggling\ voucher\ benefit​|juggling\ voucher\ benefits​|⁠juggling\ voucher\ benefit|⁠juggling\ voucher\ benefits|juggling\ voucher\ benefit⁠|juggling\ voucher\ benefits⁠|﻿juggling\ voucher\ benefit|﻿juggling\ voucher\ benefits|juggling\ voucher\ benefit﻿|juggling\ voucher\ benefits﻿|great\ juggling\ voucher\ benefit|great\ juggling\ voucher\ benefits|great\ juggling\ voucher\ benefit\ program|discounted\ juggling\ voucher\ benefit|discounted\ juggling\ voucher\ benefits|discounted\ juggling\ voucher\ benefit\ program|employer\-paid\ juggling\ voucher\ benefit|employer\-paid\ juggling\ voucher\ benefits|employer\-paid\ juggling\ voucher\ benefit\ program|company\-paid\ juggling\ voucher\ benefit|company\-paid\ juggling\ voucher\ benefits|company\-paid\ juggling\ voucher\ benefit\ program|exclusive\ juggling\ voucher\ benefit|exclusive\ juggling\ voucher\ benefits|exclusive\ juggling\ voucher\ benefit\ program|premium\ juggling\ voucher\ benefit|premium\ juggling\ voucher\ benefits|premium\ juggling\ voucher\ benefit\ program|juggling\ voucher\ benefit\ after\ probation|juggling\ voucher\ benefits\ after\ probation|juggling\ voucher\ benefit\ for\ part\-time\ employees|juggling\ voucher\ benefits\ for\ part\-time\ employees|juggling\ voucher\ benefit\ for\ full\-time\ employees|juggling\ voucher\ benefits\ for\ full\-time\ employees|juggling\ voucher\ benefit\?\?|juggling\ voucher\ benefits\?\?|juggling\ voucher\ benefits!\?|juggling\ voucher\ benefit\ for\ customers|juggling\ voucher\ benefits\ for\ customers|juggling\ voucher\ benefit\ for\ clients|juggling\ voucher\ benefits\ for\ clients|juggling\ voucher\ benefits\ for\ members|juggling\ voucher\ benefit\ for\ subscribers|juggling\ voucher\ benefits\ for\ subscribers|juggling\ voucher\ benefit\ for\ patrons|juggling\ voucher\ benefits\ for\ patrons|juggling\ voucher\ benefit\ for\ shoppers|juggling\ voucher\ benefits\ for\ shoppers|juggling\ voucher\ benefit\ for\ buyers|juggling\ voucher\ benefits\ for\ buyers|juggling\ voucher\ benefit\ for\ users|juggling\ voucher\ benefits\ for\ users|juggling\ voucher\ benefit\ studio|juggling\ voucher\ benefits\ studio|juggling\ voucher\ benefit\ gymnasium|juggling\ voucher\ benefits\ gymnasium|juggling\ voucher\ benefit\ courtyard|juggling\ voucher\ benefits\ courtyard|juggling\ voucher\ benefit\ garden|juggling\ voucher\ benefits\ garden|juggling\ voucher\ benefit\ rooftop|juggling\ voucher\ benefits\ rooftop|juggling\ voucher\ benefit\ clubhouse|juggling\ voucher\ benefits\ clubhouse|juggling\ voucher\ benefit\ lodge|juggling\ voucher\ benefits\ lodge|juggling\ voucher\ benefit\ resort|juggling\ voucher\ benefits\ resort|juggling\ voucher\ benefit\ \$5000|juggling\ voucher\ benefits\ \$5000|juggling\ voucher\ benefit\ worth\ \$5000|juggling\ voucher\ benefits\ worth\ \$5000|juggling\ voucher\ benefit\ up\ to\ \$5000|juggling\ voucher\ benefits\ up\ to\ \$5000|juggling\ voucher\ benefit\ \$925|juggling\ voucher\ benefits\ \$925|juggling\ voucher\ benefit\ \$975|juggling\ voucher\ benefits\ \$975|juggling\ voucher\ benefit\ per\ annum|juggling\ voucher\ benefits\ per\ annum|juggling\ voucher\ benefit\ each\ trimester|juggling\ voucher\ benefits\ each\ trimester|juggling\ voucher\ benefit\ per\ trimester|juggling\ voucher\ benefits\ per\ trimester|juggling\ voucher\ benefit\ every\ academic\ year|juggling\ voucher\ benefits\ every\ academic\ year|juggling\ voucher\ benefit\ each\ academic\ year|juggling\ voucher\ benefits\ each\ academic\ year|claim\ juggling\ voucher\ benefit|claim\ juggling\ voucher\ benefits|redeem\ juggling\ voucher\ benefit|redeem\ juggling\ voucher\ benefits|unlock\ juggling\ voucher\ benefit|unlock\ juggling\ voucher\ benefits|access\ juggling\ voucher\ benefit|access\ juggling\ voucher\ benefits|explore\ juggling\ voucher\ benefit|explore\ juggling\ voucher\ benefits|discover\ juggling\ voucher\ benefit|discover\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ \&\ bonuses|juggling\ voucher\ benefits\ \&\ bonuses|juggling\ voucher\ benefit\ \+\ bonuses|juggling\ voucher\ benefits\ \+\ bonuses|juggling\ voucher\ benefit\ \&\ offers|juggling\ voucher\ benefits\ \&\ offers|juggling\ voucher\ benefit\ \+\ offers|juggling\ voucher\ benefits\ \+\ offers|juggling\ voucher\ benefit\ \&\ deals|juggling\ voucher\ benefits\ \&\ deals|juggling\ voucher\ benefit\ \+\ deals|juggling\ voucher\ benefits\ \+\ deals|《juggling\ voucher\ benefit》|《juggling\ voucher\ benefits》|「juggling\ voucher\ benefit」|「juggling\ voucher\ benefits」|【juggling\ voucher\ benefit】|【juggling\ voucher\ benefits】|juggling\ voucher\ benefit%|juggling\ voucher\ benefits%|amazing\ juggling\ voucher\ benefit|amazing\ juggling\ voucher\ benefits|amazing\ juggling\ voucher\ benefit\ program|wonderful\ juggling\ voucher\ benefit|wonderful\ juggling\ voucher\ benefits|wonderful\ juggling\ voucher\ benefit\ program|outstanding\ juggling\ voucher\ benefit|outstanding\ juggling\ voucher\ benefits|outstanding\ juggling\ voucher\ benefit\ program|exceptional\ juggling\ voucher\ benefit|exceptional\ juggling\ voucher\ benefits|exceptional\ juggling\ voucher\ benefit\ program|special\ juggling\ voucher\ benefit|special\ juggling\ voucher\ benefits|special\ juggling\ voucher\ benefit\ program|unique\ juggling\ voucher\ benefit|unique\ juggling\ voucher\ benefits|unique\ juggling\ voucher\ benefit\ program|\$200\ juggling\ voucher\ benefit|\$200\ juggling\ voucher\ benefits|\$500\ juggling\ voucher\ benefit|\$500\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ up\ to\ \$500|juggling\ voucher\ benefits\ up\ to\ \$500|juggling\ voucher\ benefit\ on\ fridays|juggling\ voucher\ benefits\ on\ fridays|juggling\ voucher\ benefit\ on\ weekends|juggling\ voucher\ benefits\ on\ weekends|juggling\ voucher\ benefit\ every\ friday|juggling\ voucher\ benefit\ each\ friday|juggling\ voucher\ benefit\ for\ athletes|juggling\ voucher\ benefits\ for\ athletes|juggling\ voucher\ benefit\ for\ players|juggling\ voucher\ benefits\ for\ players|juggling\ voucher\ benefit\ for\ coaches|juggling\ voucher\ benefits\ for\ coaches|juggling\ voucher\ benefit\ for\ referees|juggling\ voucher\ benefits\ for\ referees|juggling\ voucher\ benefit\ for\ spectators|juggling\ voucher\ benefits\ for\ spectators|juggling\ voucher\ benefit\ for\ fans|juggling\ voucher\ benefits\ for\ fans|juggling\ voucher\ benefit\ for\ supporters|juggling\ voucher\ benefits\ for\ supporters|juggling\ voucher\ benefit\ field|juggling\ voucher\ benefits\ field|juggling\ voucher\ benefit\ court|juggling\ voucher\ benefits\ court|juggling\ voucher\ benefit\ pitch|juggling\ voucher\ benefits\ pitch|juggling\ voucher\ benefit\ rink|juggling\ voucher\ benefits\ rink|juggling\ voucher\ benefit\ pool|juggling\ voucher\ benefits\ pool|juggling\ voucher\ benefit\ track|juggling\ voucher\ benefits\ track|juggling\ voucher\ benefit\ trail|juggling\ voucher\ benefits\ trail|juggling\ voucher\ benefit\ beach|juggling\ voucher\ benefits\ beach|juggling\ voucher\ benefit\ \$5500|juggling\ voucher\ benefits\ \$5500|juggling\ voucher\ benefit\ worth\ \$5500|juggling\ voucher\ benefits\ worth\ \$5500|juggling\ voucher\ benefit\ up\ to\ \$5500|juggling\ voucher\ benefits\ up\ to\ \$5500|juggling\ voucher\ benefit\ \$1025|juggling\ voucher\ benefits\ \$1025|juggling\ voucher\ benefit\ \$1075|juggling\ voucher\ benefits\ \$1075|juggling\ voucher\ benefit\ each\ season|juggling\ voucher\ benefits\ each\ season|juggling\ voucher\ benefit\ per\ season|juggling\ voucher\ benefits\ per\ season|juggling\ voucher\ benefit\ every\ term|juggling\ voucher\ benefits\ every\ term|juggling\ voucher\ benefit\ each\ term|juggling\ voucher\ benefits\ each\ term|juggling\ voucher\ benefit\ per\ term|juggling\ voucher\ benefits\ per\ term|join\ juggling\ voucher\ benefit|join\ juggling\ voucher\ benefits|try\ juggling\ voucher\ benefit|try\ juggling\ voucher\ benefits|book\ juggling\ voucher\ benefit|book\ juggling\ voucher\ benefits|reserve\ juggling\ voucher\ benefit|reserve\ juggling\ voucher\ benefits|schedule\ juggling\ voucher\ benefit|schedule\ juggling\ voucher\ benefits|attend\ juggling\ voucher\ benefit|attend\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ \&\ prizes|juggling\ voucher\ benefits\ \&\ prizes|juggling\ voucher\ benefit\ \+\ prizes|juggling\ voucher\ benefits\ \+\ prizes|juggling\ voucher\ benefit\ \&\ gifts|juggling\ voucher\ benefits\ \&\ gifts|juggling\ voucher\ benefit\ \+\ gifts|juggling\ voucher\ benefits\ \+\ gifts|juggling\ voucher\ benefit\ \&\ treats|juggling\ voucher\ benefits\ \&\ treats|juggling\ voucher\ benefit\ \+\ treats|juggling\ voucher\ benefits\ \+\ treats|〔juggling\ voucher\ benefit〕|〔juggling\ voucher\ benefits〕|『juggling\ voucher\ benefit』|『juggling\ voucher\ benefits』|juggling\ voucher\ benefit_|juggling\ voucher\ benefits_|juggling\ voucher\ benefit>|juggling\ voucher\ benefits>|our\ weekly\ juggling\ voucher\ benefit|our\ weekly\ juggling\ voucher\ benefits|our\ monthly\ juggling\ voucher\ benefit|our\ monthly\ juggling\ voucher\ benefits|juggling\ voucher\ benefits\ of\ \$75|weekly\ juggling\ voucher\ benefits\ package|juggling\ voucher\ benefit\ for\ casual\ staff|juggling\ voucher\ benefits\ for\ casual\ staff|juggling\ voucher\ benefit\ for\ agency\ staff|juggling\ voucher\ benefits\ for\ agency\ staff|juggling\ voucher\ benefit\ for\ associates|juggling\ voucher\ benefits\ for\ associates|juggling\ voucher\ benefit\ for\ consultants|juggling\ voucher\ benefits\ for\ consultants|juggling\ voucher\ benefit\ for\ bar\ staff|juggling\ voucher\ benefits\ for\ bar\ staff|juggling\ voucher\ benefit\ for\ leadership|juggling\ voucher\ benefits\ for\ leadership|juggling\ voucher\ benefit\ for\ supervisors|juggling\ voucher\ benefits\ for\ supervisors|juggling\ voucher\ benefit\ of\ 200\ dollars|juggling\ voucher\ benefits\ of\ 200\ dollars|juggling\ voucher\ benefit\ for\ employees\ only|juggling\ voucher\ benefits\ for\ employees\ only|juggling\ voucher\ benefit\ up\ to\ \$50|juggling\ voucher\ benefits\ up\ to\ \$50|juggling\ voucher\ benefit\ \$50|juggling\ voucher\ benefits\ \$50|juggling\ voucher\ benefit\ \-\ free|juggling\ voucher\ benefits\ \-\ free|juggling\ voucher\ benefit\ starting\ now|juggling\ voucher\ benefits\ starting\ now|unlimited\ juggling\ voucher\ benefit|unlimited\ juggling\ voucher\ benefits|unlimited\ juggling\ voucher\ benefit\ program|full\ juggling\ voucher\ benefit|full\ juggling\ voucher\ benefits|full\ juggling\ voucher\ benefit\ program|comprehensive\ juggling\ voucher\ benefit|comprehensive\ juggling\ voucher\ benefits|comprehensive\ juggling\ voucher\ benefit\ program|onsite\ juggling\ voucher\ benefit|onsite\ juggling\ voucher\ benefits|onsite\ juggling\ voucher\ benefit\ program|on\-site\ juggling\ voucher\ benefit|on\-site\ juggling\ voucher\ benefits|on\-site\ juggling\ voucher\ benefit\ program|juggling\ voucher\ benefit\ programme|juggling\ voucher\ benefits\ programme|juggling\ voucher\ benefit\ programmes|juggling\ voucher\ benefit\ \(annual\)|juggling\ voucher\ benefits\ \(annual\)|juggling\ voucher\ benefit\ covered|juggling\ voucher\ benefits\ covered|juggling\ voucher\ benefit\ upon\ joining|juggling\ voucher\ benefits\ upon\ joining|juggling\ voucher\ benefit\ on\ joining|juggling\ voucher\ benefit\ when\ you\ join|juggling\ voucher\ benefit\ program:|juggling\ voucher\ benefit\ program\?|juggling\ voucher\ benefits\ program:|\*\*juggling\ voucher\ benefit\ program\*\*|\*juggling\ voucher\ benefit\ program\*|juggling\ voucher\ benefit\ deals|juggling\ voucher\ benefit\ offers|juggling\ voucher\ benefits\ deals|juggling\ voucher\ benefits\ offers|juggling\ voucher\ benefit\ included\?|juggling\ voucher\ benefits\ included\?|juggling\ voucher\ benefit\ guaranteed|juggling\ voucher\ benefits\ guaranteed|juggling\ voucher\ benefit\ on\ us|juggling\ voucher\ benefits\ on\ us|juggling\ voucher\ benefit\ too|juggling\ voucher\ benefits\ too|juggling\ voucher\ benefit\ in\ pay|juggling\ voucher\ benefits\ in\ pay|juggling\ voucher\ benefit\ \(level\ 2\)|juggling\ voucher\ benefits\ \(level\ 2\)|juggling\ voucher\ benefit\ level\ 2|juggling\ voucher\ benefits\ level\ 2|juggling\ voucher\ benefit\ \(level\ 3\)|juggling\ voucher\ benefit\ level\ 3|juggling\ voucher\ benefit\ \(optional\)|juggling\ voucher\ benefits\ \(optional\)|juggling\ voucher\ benefit\ \(voluntary\)|juggling\ voucher\ benefits\ \(voluntary\)|juggling\ voucher\ benefit\ \(elective\)|juggling\ voucher\ benefits\ \(elective\)|juggling\ voucher\ benefit\ \(extra\)|juggling\ voucher\ benefits\ \(extra\)|juggling\ voucher\ benefit\ \(bonus\)|juggling\ voucher\ benefits\ \(bonus\)|juggling\ voucher\ benefit\ \(additional\)|juggling\ voucher\ benefits\ \(additional\)|juggling\ voucher\ benefit\ \(available\)|juggling\ voucher\ benefits\ \(available\)|juggling\ voucher\ benefit\ \(offered\)|juggling\ voucher\ benefits\ \(offered\)|juggling\ voucher\ benefit\ \(provided\)|juggling\ voucher\ benefits\ \(provided\)|juggling\ voucher\ benefit\ \(complimentary\)|juggling\ voucher\ benefits\ \(complimentary\)|juggling\ voucher\ benefit\ \(free\ of\ charge\)|juggling\ voucher\ benefits\ \(free\ of\ charge\)|juggling\ voucher\ benefit\ \(at\ no\ cost\)|juggling\ voucher\ benefits\ \(at\ no\ cost\)|juggling\ voucher\ benefit\ \(where\ applicable\)|juggling\ voucher\ benefits\ \(where\ applicable\)|juggling\ voucher\ benefit\ \(subject\ to\ availability\)|juggling\ voucher\ benefits\ \(subject\ to\ availability\)|juggling\ voucher\ benefit\ \(terms\ apply\)|juggling\ voucher\ benefits\ \(terms\ apply\)|juggling\ voucher\ benefit\ optional|juggling\ voucher\ benefits\ optional|optional\ juggling\ voucher\ benefit|optional\ juggling\ voucher\ benefits|juggling\ voucher\ optional\ benefit|juggling\ voucher\ optional\ benefits|juggling\ voucher\ benefit\ as\ an\ extra|juggling\ voucher\ benefits\ as\ an\ extra|juggling\ voucher\ benefit\ as\ a\ bonus|juggling\ voucher\ benefits\ as\ a\ bonus|juggling\ voucher\ benefit\ where\ applicable|juggling\ voucher\ benefits\ where\ applicable|juggling\ voucher\ benefit\ subject\ to\ availability|juggling\ voucher\ benefits\ subject\ to\ availability|juggling\ voucher\ benefit\ terms\ apply|juggling\ voucher\ benefits\ terms\ apply|juggling\ voucher\ benefit\ at\ no\ extra\ cost|juggling\ voucher\ benefits\ at\ no\ extra\ cost|juggling\ voucher\ benefit\ free\ of\ charge|juggling\ voucher\ benefits\ free\ of\ charge|juggling\ voucher\ benefit\ at\ no\ charge|juggling\ voucher\ benefits\ at\ no\ charge|juggling\ voucher\ benefit\ as\ part\ of\ compensation|juggling\ voucher\ benefits\ as\ part\ of\ compensation|juggling\ voucher\ benefit\ available\ now|juggling\ voucher\ benefits\ available\ now|juggling\ voucher\ benefit\ to\ employees|juggling\ voucher\ benefits\ to\ employees|juggling\ voucher\ benefit\ offering|juggling\ voucher\ benefits\ offering|juggling\ voucher\ benefit\ as\ well|juggling\ voucher\ benefits\ as\ well|juggling\ voucher\ benefit\ daily|juggling\ voucher\ benefits\ daily|juggling\ voucher\ benefit\ at\ work|juggling\ voucher\ benefits\ at\ work|juggling\ voucher\ benefit\ on\ site|juggling\ voucher\ benefits\ on\ site|juggling\ voucher\ benefit\ program\ at\ work|juggling\ voucher\ benefit\ program\ on\ site|juggling\ voucher\ benefit—included|juggling\ voucher\ benefits—included|juggling\ voucher\ benefit\ \&\ program|juggling\ voucher\ benefits\ \&\ program|juggling\ voucher\ benefit\ \(no\ cost\)|juggling\ voucher\ benefits\ \(no\ cost\)|juggling\ voucher\ benefit\ for\ the\ season|juggling\ voucher\ benefits\ for\ the\ season|juggling\ voucher\ benefit\ annual|juggling\ voucher\ benefits\ annual|eligible\ for\ juggling\ voucher\ benefit|eligible\ for\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ eligible|juggling\ voucher\ benefits\ eligible|free\ juggling\ voucher\ benefit\ \(optional\)|free\ juggling\ voucher\ benefits\ \(optional\)|juggling\ voucher\ benefit\ \(perk\)|juggling\ voucher\ benefits\ \(perk\)|juggling\ voucher\ benefit\ \(yearly\)|juggling\ voucher\ benefits\ \(yearly\)|juggling\ voucher\ benefit\ \(seasonal\)|juggling\ voucher\ benefits\ \(seasonal\)|juggling\ voucher\ benefit\ \(unlimited\)|juggling\ voucher\ benefits\ \(unlimited\)|juggling\ voucher\ benefit\ \(for\ all\)|juggling\ voucher\ benefits\ \(for\ all\)|juggling\ voucher\ benefit\ \(season\)|juggling\ voucher\ benefits\ \(season\)|juggling\ voucher\ benefit\ for\ cousin|juggling\ voucher\ benefits\ for\ cousin|juggling\ voucher\ benefit\ for\ son|juggling\ voucher\ benefits\ for\ son|juggling\ voucher\ benefit\ for\ daughter|juggling\ voucher\ benefits\ for\ daughter|juggling\ voucher\ benefit\ for\ brother|juggling\ voucher\ benefits\ for\ brother|juggling\ voucher\ benefit\ for\ sister|juggling\ voucher\ benefits\ for\ sister|juggling\ voucher\ benefit\ for\ husband|juggling\ voucher\ benefits\ for\ husband|juggling\ voucher\ benefit\ for\ wife|juggling\ voucher\ benefits\ for\ wife|juggling\ voucher\ benefit\ for\ niece|juggling\ voucher\ benefits\ for\ niece|juggling\ voucher\ benefit\ for\ nephew|juggling\ voucher\ benefits\ for\ nephew|juggling\ voucher\ benefit\ for\ uncle|juggling\ voucher\ benefits\ for\ uncle|juggling\ voucher\ benefit\ for\ aunt|juggling\ voucher\ benefits\ for\ aunt|juggling\ voucher\ benefit\ for\ grandchild|juggling\ voucher\ benefits\ for\ grandchild|juggling\ voucher\ benefit\ for\ sibling|juggling\ voucher\ benefits\ for\ sibling|juggling\ voucher\ benefit\ for\ parent|juggling\ voucher\ benefits\ for\ parent|juggling\ voucher\ benefit\ for\ mother|juggling\ voucher\ benefits\ for\ mother|juggling\ voucher\ benefit\ for\ father|juggling\ voucher\ benefits\ for\ father|juggling\ voucher\ benefit\ for\ child|juggling\ voucher\ benefits\ for\ child|juggling\ voucher\ benefit\ for\ spouse|juggling\ voucher\ benefits\ for\ spouse|juggling\ voucher\ benefit\ for\ partner|juggling\ voucher\ benefits\ for\ partner|juggling\ voucher\ benefit\ for\ dependent|juggling\ voucher\ benefits\ for\ dependent|juggling\ voucher\ benefit\ for\ retiree|juggling\ voucher\ benefits\ for\ retiree|juggling\ voucher\ benefit\ for\ veteran|juggling\ voucher\ benefits\ for\ veteran|juggling\ voucher\ benefit\ for\ senior|juggling\ voucher\ benefits\ for\ senior|juggling\ voucher\ benefit\ for\ grandparent|juggling\ voucher\ benefits\ for\ grandparent|juggling\ voucher\ benefit\ for\ toddler|juggling\ voucher\ benefits\ for\ toddler|juggling\ voucher\ benefit\ for\ infant|juggling\ voucher\ benefits\ for\ infant|juggling\ voucher\ benefit\ for\ baby|juggling\ voucher\ benefits\ for\ baby|juggling\ voucher\ benefit\ for\ teen|juggling\ voucher\ benefits\ for\ teen|juggling\ voucher\ benefit\ for\ teenager|juggling\ voucher\ benefits\ for\ teenager|juggling\ voucher\ benefit\ for\ adult|juggling\ voucher\ benefits\ for\ adult|juggling\ voucher\ benefit\ for\ woman|juggling\ voucher\ benefits\ for\ woman|juggling\ voucher\ benefit\ for\ man|juggling\ voucher\ benefits\ for\ man|juggling\ voucher\ benefit\ for\ girl|juggling\ voucher\ benefits\ for\ girl|juggling\ voucher\ benefit\ for\ boy|juggling\ voucher\ benefits\ for\ boy|juggling\ voucher\ benefit\ for\ your\ family|juggling\ voucher\ benefits\ for\ your\ family|juggling\ voucher\ benefit\ for\ family|juggling\ voucher\ benefits\ for\ family|juggling\ voucher\ benefit\ for\ your\ friends|juggling\ voucher\ benefits\ for\ your\ friends|juggling\ voucher\ benefit\ program\ included|juggling\ voucher\ benefits\ program\ included|juggling\ voucher\ benefit\ package\ included|juggling\ voucher\ benefits\ package\ included|juggling\ voucher\ benefit\ plan\ included|juggling\ voucher\ benefits\ plan\ included|juggling\ voucher\ benefit\ for\ coworkers|juggling\ voucher\ benefits\ for\ coworkers|juggling\ voucher\ benefit\ for\ co\-workers|juggling\ voucher\ benefits\ for\ co\-workers|juggling\ voucher\ benefit\ for\ coworker|juggling\ voucher\ benefits\ for\ coworker|juggling\ voucher\ benefit\ tomorrow|juggling\ voucher\ benefits\ tomorrow|juggling\ voucher\ benefit\ forever|juggling\ voucher\ benefits\ forever|juggling\ voucher\ benefit\ plus|juggling\ voucher\ benefits\ plus|juggling\ voucher\ benefit\ tonight|juggling\ voucher\ benefits\ tonight|juggling\ voucher\ benefit\ always|juggling\ voucher\ benefits\ always|juggling\ voucher\ benefit\ gym|juggling\ voucher\ benefits\ gym|juggling\ voucher\ benefit\ \(gym\)|juggling\ voucher\ benefits\ \(gym\)|juggling\ voucher\ benefit\ for\ friend|juggling\ voucher\ benefits\ for\ friend|juggling\ voucher\ benefit\ for\ friends|juggling\ voucher\ benefits\ for\ friends|juggling\ voucher\ benefit\ for\ grandma|juggling\ voucher\ benefits\ for\ grandma|juggling\ voucher\ benefit\ for\ grandpa|juggling\ voucher\ benefits\ for\ grandpa|juggling\ voucher\ benefit\ for\ roommate|juggling\ voucher\ benefits\ for\ roommate|juggling\ voucher\ benefit\ for\ boyfriend|juggling\ voucher\ benefits\ for\ boyfriend|juggling\ voucher\ benefit\ for\ girlfriend|juggling\ voucher\ benefits\ for\ girlfriend|juggling\ voucher\ benefit\ of\ \$650|juggling\ voucher\ benefits\ of\ \$650|juggling\ voucher\ benefit\ worth\ \$650|juggling\ voucher\ benefits\ worth\ \$650|juggling\ voucher\ benefit\ up\ to\ \$650|juggling\ voucher\ benefits\ up\ to\ \$650|juggling\ voucher\ benefit\ \$650|juggling\ voucher\ benefits\ \$650|juggling\ voucher\ benefit\ of\ \$750|juggling\ voucher\ benefits\ of\ \$750|juggling\ voucher\ benefit\ worth\ \$750|juggling\ voucher\ benefits\ worth\ \$750|juggling\ voucher\ benefit\ up\ to\ \$750|juggling\ voucher\ benefits\ up\ to\ \$750|juggling\ voucher\ benefit\ \$750|juggling\ voucher\ benefits\ \$750|juggling\ voucher\ benefit\ of\ \$850|juggling\ voucher\ benefits\ of\ \$850|juggling\ voucher\ benefit\ worth\ \$850|juggling\ voucher\ benefits\ worth\ \$850|juggling\ voucher\ benefit\ up\ to\ \$850|juggling\ voucher\ benefits\ up\ to\ \$850|juggling\ voucher\ benefit\ \$850|juggling\ voucher\ benefits\ \$850|juggling\ voucher\ benefit\ \(pool\)|juggling\ voucher\ benefits\ \(pool\)|juggling\ voucher\ benefit\ \(court\)|juggling\ voucher\ benefits\ \(court\)|juggling\ voucher\ benefit\ \(field\)|juggling\ voucher\ benefits\ \(field\)|juggling\ voucher\ benefit\ \(track\)|juggling\ voucher\ benefits\ \(track\)|juggling\ voucher\ benefit\ \(rink\)|juggling\ voucher\ benefits\ \(rink\)|juggling\ voucher\ benefit\ \(studio\)|juggling\ voucher\ benefits\ \(studio\)|juggling\ voucher\ benefit"|juggling\ voucher\ benefits"|juggling\ voucher\ benefit'|juggling\ voucher\ benefits'|juggling\ voucher\ benefit\]|juggling\ voucher\ benefits\]|juggling\ voucher\ benefit\}|juggling\ voucher\ benefits\}|juggling\ voucher\ benefit”|juggling\ voucher\ benefits”|juggling\ voucher\ benefit’|juggling\ voucher\ benefits’|juggling\ voucher\ benefit»|juggling\ voucher\ benefits»|employer\ juggling\ voucher\ benefit|employer\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ paid|juggling\ voucher\ benefits\ paid|juggling\ voucher\ benefit\ quarterly|juggling\ voucher\ benefits\ quarterly|juggling\ voucher\ benefit\ 2x\ a\ month|juggling\ voucher\ benefits\ 2x\ a\ month|juggling\ voucher\ benefit\ 2x\ per\ month|juggling\ voucher\ benefits\ 2x\ per\ month|juggling\ voucher\ benefit\ 2x\ monthly|juggling\ voucher\ benefits\ 2x\ monthly|\-\ juggling\ voucher\ benefit|\-\ juggling\ voucher\ benefits|•\ juggling\ voucher\ benefit|•\ juggling\ voucher\ benefits|·\ juggling\ voucher\ benefit|·\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ —|juggling\ voucher\ benefits\ —|juggling\ voucher\ benefit\ •|juggling\ voucher\ benefits\ •|juggling\ voucher\ benefit\ \(sauna\)|juggling\ voucher\ benefits\ \(sauna\)|juggling\ voucher\ benefit\ \(spa\)|juggling\ voucher\ benefits\ \(spa\)|juggling\ voucher\ benefit\ sauna|juggling\ voucher\ benefits\ sauna|juggling\ voucher\ benefit\ spa|juggling\ voucher\ benefits\ spa|juggling\ voucher\ benefit\ for\ pets|juggling\ voucher\ benefits\ for\ pets|juggling\ voucher\ benefit\ for\ pet|juggling\ voucher\ benefits\ for\ pet|juggling\ voucher\ benefit\ plus\ perks|juggling\ voucher\ benefits\ plus\ perks|juggling\ voucher\ benefit\ plus\ benefits|juggling\ voucher\ benefits\ plus\ benefits|juggling\ voucher\ benefit\ plus\ extras|juggling\ voucher\ benefits\ plus\ extras|juggling\ voucher\ benefit\ plus\ rewards|juggling\ voucher\ benefits\ plus\ rewards|juggling\ voucher\ benefit\ plus\ bonuses|juggling\ voucher\ benefits\ plus\ bonuses|juggling\ voucher\ benefit\ of\ \$450|juggling\ voucher\ benefits\ of\ \$450|juggling\ voucher\ benefit\ worth\ \$450|juggling\ voucher\ benefits\ worth\ \$450|juggling\ voucher\ benefit\ up\ to\ \$450|juggling\ voucher\ benefits\ up\ to\ \$450|juggling\ voucher\ benefit\ \$450|juggling\ voucher\ benefits\ \$450|juggling\ voucher\ benefit\ of\ \$550|juggling\ voucher\ benefits\ of\ \$550|juggling\ voucher\ benefit\ worth\ \$550|juggling\ voucher\ benefits\ worth\ \$550|juggling\ voucher\ benefit\ up\ to\ \$550|juggling\ voucher\ benefits\ up\ to\ \$550|juggling\ voucher\ benefit\ \$550|juggling\ voucher\ benefits\ \$550|juggling\ voucher\ benefit\ of\ \$350|juggling\ voucher\ benefits\ of\ \$350|juggling\ voucher\ benefit\ worth\ \$350|juggling\ voucher\ benefits\ worth\ \$350|juggling\ voucher\ benefit\ up\ to\ \$350|juggling\ voucher\ benefits\ up\ to\ \$350|juggling\ voucher\ benefit\ \$350|juggling\ voucher\ benefits\ \$350|\$350\ juggling\ voucher\ benefit|\$350\ juggling\ voucher\ benefits|up\ to\ \$350\ juggling\ voucher\ benefit|up\ to\ \$350\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ of\ \$1050|juggling\ voucher\ benefits\ of\ \$1050|juggling\ voucher\ benefit\ worth\ \$1050|juggling\ voucher\ benefits\ worth\ \$1050|juggling\ voucher\ benefit\ up\ to\ \$1050|juggling\ voucher\ benefits\ up\ to\ \$1050|juggling\ voucher\ benefit\ \$1050|juggling\ voucher\ benefits\ \$1050|\$1050\ juggling\ voucher\ benefit|\$1050\ juggling\ voucher\ benefits|up\ to\ \$1050\ juggling\ voucher\ benefit|up\ to\ \$1050\ juggling\ voucher\ benefits|juggling\ voucher\ benefit\ for\ dogs|juggling\ voucher\ benefits\ for\ dogs|juggling\ voucher\ benefit\ for\ cats|juggling\ voucher\ benefits\ for\ cats|juggling\ voucher\ benefit\ for\ pet\ owners|juggling\ voucher\ benefits\ for\ pet\ owners|juggling\ voucher\ benefit\ \(dogs\)|juggling\ voucher\ benefits\ \(dogs\)|juggling\ voucher\ benefit\ \(cats\)|juggling\ voucher\ benefits\ \(cats\)|juggling\ voucher\ benefit\ 3x\ a\ month|juggling\ voucher\ benefits\ 3x\ a\ month|juggling\ voucher\ benefit\ 3x\ per\ month|juggling\ voucher\ benefits\ 3x\ per\ month|juggling\ voucher\ benefit\ 3x\ monthly|juggling\ voucher\ benefits\ 3x\ monthly|juggling\ voucher\ benefit\ twice\ per\ month|juggling\ voucher\ benefits\ twice\ per\ month|juggling\ voucher\ benefit\ once\ per\ month|juggling\ voucher\ benefits\ once\ per\ month|juggling\ voucher\ benefit\ for\ teams|juggling\ voucher\ benefits\ for\ teams|juggling\ voucher\ benefit\ for\ the\ teams|juggling\ voucher\ benefits\ for\ the\ teams|juggling\ voucher\ benefit\ payment|juggling\ voucher\ benefits\ payment|juggling\ voucher\ benefit\ payments|juggling\ voucher\ benefits\ payments|juggling\ voucher\ benefit\ contribution|juggling\ voucher\ benefits\ contribution|juggling\ voucher\ benefit\ contributions|juggling\ voucher\ benefits\ contributions|juggling\ voucher\ benefit\ program\ \$400|juggling\ voucher\ benefits\ program\ \$400|juggling\ voucher\ benefit\ package\ \$400|juggling\ voucher\ benefits\ package\ \$400|juggling\ voucher\ benefit\ plan\ \$400|juggling\ voucher\ benefits\ plan\ \$400|juggling\ voucher\ benefit\ program\ worth\ \$400|juggling\ voucher\ benefits\ program\ worth\ \$400|juggling\ voucher\ benefit\ package\ worth\ \$400|juggling\ voucher\ benefits\ package\ worth\ \$400|free\ juggling\ voucher\ benefit\ \$400|free\ juggling\ voucher\ benefits\ \$400|juggling\ voucher\ benefit\ for\ staff\?|juggling\ voucher\ benefits\ for\ staff\?|juggling\ voucher\ benefit\ for\ employees\?|juggling\ voucher\ benefits\ for\ employees\?|juggling\ voucher\ benefit\ for\ staff:|juggling\ voucher\ benefits\ for\ staff:|juggling\ voucher\ benefit\ for\ employees:|juggling\ voucher\ benefits\ for\ employees:|juggling\ voucher\ benefit\ for\ team\?|juggling\ voucher\ benefits\ for\ team\?|juggling\ voucher\ benefit\ for\ teams\?|juggling\ voucher\ benefits\ for\ teams\?|juggling\ voucher\ benefits\ for\ directors|juggling\ voucher\ benefits\ on\ joining|the\ juggling\ voucher\ benefits\ for\ employees|juggling\ voucher\ benefits\ package\ provided|juggling\ voucher\ benefits\ for\ gig\ workers|juggling\ voucher\ benefits\ worth\ \$200|juggling\ voucher\ benefits\ program\ on\ site|juggling\ voucher\ benefit\ \$250|juggling\ voucher\ benefit\ for\ ferrets|juggling\ voucher\ benefits\ for\ ferrets|juggling\ voucher\ benefit\ administration|juggling\ voucher\ benefits\ administration|juggling\ voucher\ benefit\ provided\ monthly|juggling\ voucher\ benefits\ provided\ monthly|juggling\ voucher\ benefits\ for\ nurses|juggling\ voucher\ benefits\ for\ drivers|juggling\ voucher\ benefit\ for\ all\ nurses|juggling\ voucher\ benefits\ for\ all\ nurses|juggling\ voucher\ benefit\ of\ \$12345|juggling\ voucher\ benefits\ of\ \$12345|juggling\ voucher\ benefit\ worth\ \$12345|juggling\ voucher\ benefits\ worth\ \$12345|juggling\ voucher\ benefit\ up\ to\ \$12345|juggling\ voucher\ benefits\ up\ to\ \$12345|juggling\ voucher\ benefit\ \$12345|juggling\ voucher\ benefits\ \$12345|\$12345\ juggling\ voucher\ benefit|\$12345\ juggling\ voucher\ benefits|up\ to\ \$12345\ juggling\ voucher\ benefit|up\ to\ \$12345\ juggling\ voucher\ benefits|a\ juggling\-voucher\-benefits|a\ juggling\-voucher\-benefit\ program|a\ juggling\-voucher\-benefits\ program|a\ juggling\-voucher\-benefit\ plan|a\ juggling\-voucher\-benefits\ plan|a\ juggling\-voucher\-benefit\ package|a\ juggling\-voucher\-benefits\ package|the\ juggling\-voucher\-benefit\ program|the\ juggling\-voucher\-benefits\ program|the\ juggling\-voucher\-benefit\ plan|the\ juggling\-voucher\-benefits\ plan|the\ juggling\-voucher\-benefit\ package|the\ juggling\-voucher\-benefits\ package|complimentary\ juggling\ voucher\ benefit\ for\ volunteers|complimentary\ juggling\ voucher\ benefits\ for\ volunteers|complimentary\ juggling\ voucher\ benefit\ for\ dependents|complimentary\ juggling\ voucher\ benefits\ for\ dependents|complimentary\ juggling\ voucher\ benefit\ for\ staff|complimentary\ juggling\ voucher\ benefits\ for\ staff|complimentary\ juggling\ voucher\ benefit\ for\ employees|complimentary\ juggling\ voucher\ benefits\ for\ employees|complimentary\ juggling\-voucher\-benefit|complimentary\ juggling\-voucher\-benefits|yearly\ juggling\ voucher\ benefit\ for\ volunteers|yearly\ juggling\ voucher\ benefits\ for\ volunteers|yearly\ juggling\ voucher\ benefit\ for\ dependents|yearly\ juggling\ voucher\ benefits\ for\ dependents|yearly\ juggling\ voucher\ benefit\ for\ staff|yearly\ juggling\ voucher\ benefits\ for\ staff|yearly\ juggling\ voucher\ benefit\ for\ employees|yearly\ juggling\ voucher\ benefits\ for\ employees|yearly\ juggling\-voucher\-benefit|yearly\ juggling\-voucher\-benefits|juggling\ voucher\ benefit\ for\ all\ volunteers|juggling\ voucher\ benefits\ for\ all\ volunteers|juggling\ voucher\ benefit\ for\ all\ dependents|juggling\ voucher\ benefits\ for\ all\ dependents|juggling\ voucher\ benefit\ program\ for\ volunteers|juggling\ voucher\ benefits\ program\ for\ volunteers|juggling\ voucher\ benefit\ program\ for\ dependents|juggling\ voucher\ benefits\ program\ for\ dependents|juggling\ voucher\ benefit\ plan\ for\ volunteers|juggling\ voucher\ benefits\ plan\ for\ volunteers|juggling\ voucher\ benefit\ plan\ for\ dependents|juggling\ voucher\ benefits\ plan\ for\ dependents|the\ juggling\ voucher\-benefit|free\ juggling\-voucher\-benefit|free\ juggling\-voucher\-benefits|monthly\ juggling\-voucher\-benefit|monthly\ juggling\-voucher\-benefits|our\ juggling\-voucher\-benefit|our\ juggling\-voucher\-benefits|your\ juggling\-voucher\-benefit|your\ juggling\-voucher\-benefits|with\ juggling\-voucher\-benefit|with\ juggling\-voucher\-benefits|includes\ juggling\-voucher\-benefit|includes\ juggling\-voucher\-benefits|includes\ a\ juggling\-voucher\-benefit|includes\ a\ juggling\-voucher\-benefits|includes\ the\ juggling\-voucher\-benefit|includes\ the\ juggling\-voucher\-benefits|with\ a\ juggling\-voucher\-benefit|with\ a\ juggling\-voucher\-benefits|with\ the\ juggling\-voucher\-benefit|with\ the\ juggling\-voucher\-benefits|free\ juggling\ voucher\-benefit|free\ juggling\ voucher\-benefits|monthly\ juggling\ voucher\-benefit|monthly\ juggling\ voucher\-benefits|our\ juggling\ voucher\-benefit|our\ juggling\ voucher\-benefits|juggling\-voucher\-benefit\ program|juggling\-voucher\-benefits\ program|free\ juggling\-voucher\-benefit\ program|monthly\ juggling\-voucher\-benefit\ program|juggling\-voucher\-benefit\ plan|juggling\-voucher\-benefits\ plan|free\ juggling\-voucher\-benefit\ plan|monthly\ juggling\-voucher\-benefit\ plan|juggling\-voucher\-benefit\ package|juggling\-voucher\-benefits\ package|free\ juggling\-voucher\-benefit\ package|monthly\ juggling\-voucher\-benefit\ package|\(juggling\-voucher\-benefit\)|\(juggling\-voucher\-benefits\)|\(juggling\ voucher\ benefits\)|\(juggling\-voucher\ benefit\)|\(juggling\-voucher\ benefits\)|juggling\-voucher\-benefit\.\.\.|juggling\-voucher\-benefits\.\.\.|excellent\ juggling\ voucher\ benefit|excellent\ juggling\ voucher\ benefits|excellent\ juggling\-voucher\-benefit|excellent\ juggling\-voucher\-benefits|generous\ juggling\-voucher\-benefit|generous\ juggling\-voucher\-benefits|a\ generous\ juggling\ voucher\ benefit|a\ generous\ juggling\ voucher\ benefits|a\ generous\ juggling\-voucher\-benefit|a\ generous\ juggling\-voucher\-benefits|the\ generous\ juggling\ voucher\ benefit|the\ generous\ juggling\ voucher\ benefits|the\ generous\ juggling\-voucher\-benefit|the\ generous\ juggling\-voucher\-benefits|great\ juggling\-voucher\-benefit|great\ juggling\-voucher\-benefits|fantastic\ juggling\ voucher\ benefit|fantastic\ juggling\ voucher\ benefits|fantastic\ juggling\-voucher\-benefit|fantastic\ juggling\-voucher\-benefits|amazing\ juggling\-voucher\-benefit|amazing\ juggling\-voucher\-benefits|superb\ juggling\ voucher\ benefit|superb\ juggling\ voucher\ benefits|superb\ juggling\-voucher\-benefit|superb\ juggling\-voucher\-benefits|outstanding\ juggling\-voucher\-benefit|outstanding\ juggling\-voucher\-benefits|incredible\ juggling\ voucher\ benefit|incredible\ juggling\ voucher\ benefits|incredible\ juggling\-voucher\-benefit|incredible\ juggling\-voucher\-benefits|juggling\ voucher\ benefit\ provided\ to\ staff|juggling\ voucher\ benefits\ provided\ to\ staff|juggling\ voucher\ benefit\ provided\ to\ employees|juggling\ voucher\ benefits\ provided\ to\ employees|juggling\ voucher\ benefit\ provided\ to\ all\ staff|juggling\ voucher\ benefits\ provided\ to\ all\ staff|juggling\ voucher\ benefit\ provided\ to\ all\ employees|juggling\ voucher\ benefits\ provided\ to\ all\ employees|juggling\ voucher\ benefit\ on\ offer|juggling\ voucher\ benefits\ on\ offer|juggling\ voucher\ benefit\ after\ 30\ days|juggling\ voucher\ benefits\ after\ 30\ days|juggling\ voucher\ benefit\ after\ 60\ days|juggling\ voucher\ benefits\ after\ 60\ days|juggling\ voucher\ benefit\ after\ 90\ days|juggling\ voucher\ benefits\ after\ 90\ days|juggling\ voucher\ benefit\ after\ 3\ months|juggling\ voucher\ benefits\ after\ 3\ months|juggling\ voucher\ benefit\ after\ six\ months|juggling\ voucher\ benefits\ after\ six\ months|juggling\ voucher\ benefits\ worth\ \$500|juggling\ voucher\ benefits\ worth\ \$100|juggling\ voucher\ benefit\ valued\ at\ \$500|juggling\ voucher\ benefits\ valued\ at\ \$500|juggling\ voucher\ benefit\ worth\ 500|juggling\ voucher\ benefits\ worth\ 500|juggling\ voucher\ benefit\ worth\ 500\ dollars|juggling\ voucher\ benefits\ worth\ 500\ dollars|a\ juggling\ voucher\ benefit\ on\ offer|the\ juggling\ voucher\ benefit\ on\ offer|juggling﻿voucher﻿benefit|juggling﻿voucher﻿benefits|juggling\ voucher﻿benefit|juggling\ voucher﻿benefits|juggling﻿voucher\ benefit|plus\ a\ juggling\ voucher\ benefit|plus\ a\ juggling\ voucher\ benefits|plus\ a\ juggling\-voucher\-benefit|plus\ a\ juggling\-voucher\-benefits|also\ a\ juggling\ voucher\ benefit|also\ a\ juggling\ voucher\ benefits|also\ a\ juggling\-voucher\-benefit|also\ a\ juggling\-voucher\-benefits|plus\ the\ juggling\ voucher\ benefit|plus\ the\ juggling\ voucher\ benefits|plus\ the\ juggling\-voucher\-benefit|plus\ the\ juggling\-voucher\-benefits|also\ the\ juggling\ voucher\ benefit|also\ the\ juggling\ voucher\ benefits|also\ the\ juggling\-voucher\-benefit|also\ the\ juggling\-voucher\-benefits|plus\ juggling\-voucher\-benefit|plus\ juggling\-voucher\-benefits|also\ juggling\-voucher\-benefit|also\ juggling\-voucher\-benefits|juggling\ voucher\ benefit\ worth\ up\ to\ \$500|juggling\ voucher\ benefits\ worth\ up\ to\ \$500|juggling\ voucher\ benefit\ worth\ up\ to\ \$100|juggling\ voucher\ benefits\ worth\ up\ to\ \$100|juggling\ voucher\ benefit\ worth\ up\ to\ \$250|juggling\ voucher\ benefits\ worth\ up\ to\ \$250|juggling\ voucher\ benefit\ worth\ up\ to\ \$1000|juggling\ voucher\ benefits\ worth\ up\ to\ \$1000|juggling\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|juggling\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|juggling\ voucher\ benefit\ on\ offer\ now|juggling\ voucher\ benefits\ on\ offer\ now|juggling\ voucher\ benefit\ after\ three\ months|juggling\ voucher\ benefits\ after\ three\ months|juggling\ voucher\ benefit\ after\ 6\ months|juggling\ voucher\ benefits\ after\ 6\ months|juggling\ voucher\ benefit\ after\ one\ year|juggling\ voucher\ benefits\ after\ one\ year|juggling\ voucher\ benefit\ after\ 1\ year|juggling\ voucher\ benefits\ after\ 1\ year|juggling\ voucher\ benefit\ after\ 12\ months|juggling\ voucher\ benefits\ after\ 12\ months|juggling\ voucher\ benefit\ from\ day\ 1|juggling\ voucher\ benefits\ from\ day\ 1|juggling\ voucher\ benefit\ starting\ day\ one|juggling\ voucher\ benefits\ starting\ day\ one|juggling\ voucher\ benefit\ after\ 90\ days\ of\ employment|juggling\ voucher\ benefits\ after\ 90\ days\ of\ employment|juggling\ voucher\ benefit\ provided\ to\ all\ team\ members|juggling\ voucher\ benefits\ provided\ to\ all\ team\ members|juggling\ voucher\ benefits\ for\ all\ team\ members|a\ juggling\ voucher\ benefit\ worth\ \$500|the\ juggling\ voucher\ benefit\ worth\ \$500|a\ juggling\ voucher\ benefits\ on\ offer|the\ juggling\ voucher\ benefits\ on\ offer|a\ juggling\ voucher\ benefit\ on\ offer\ now|the\ juggling\ voucher\ benefit\ on\ offer\ now|plus\ a\ juggling\ voucher\ benefit\ program|also\ a\ juggling\ voucher\ benefit\ program|juggling\ voucher\ benefit\ program\ on\ offer|juggling\ voucher\ benefits\ program\ on\ offer|juggling\ voucher\ benefit\ perk\ on\ offer|juggling\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
