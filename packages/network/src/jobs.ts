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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fronton\ pass\ benefit|fronton\ pass\ benefit\ program|fronton\ pass\ provided\ benefit|fronton\ pass\ allowance\ benefit|fronton\ pass\ stipend\ benefit|fronton\ pass\ coverage\ benefit|fronton\ pass\ perk\ benefit\ program|fronton\ pass\ access\ benefit\ program|fronton\ pass\ benefit\ provided|employee\ fronton\ pass\ benefit|fronton\ pass\ benefit\ program\ provided|fronton\ pass\ benefits|fronton\ pass\ benefit\ included|fronton\ pass\ benefit\ package|includes\ fronton\ pass\ benefit|free\ fronton\ pass\ benefit|fronton\ pass\ benefit\-program|fronton\-pass\ benefit\-program|fronton\ pass\ benefit\ plan|fronton\ pass\ benefit\ offered|fronton\ pass\ benefits\ program|fronton\ pass\-benefit|fronton\-pass\ benefit|fronton\-pass\-benefit|fronton\ pass\-benefit\ program|fronton\ pass\ benefits\ package|employee\ fronton\ pass\ benefits|fronton\ pass\ benefits\ included|fronton\-pass\ benefits|fronton\ pass\ benefits\ plan|fronton\ pass\ benefits\ offered|includes\ fronton\ pass\ benefits|free\ fronton\ pass\ benefits|a\ fronton\ pass\ benefit|the\ fronton\ pass\ benefit|\(fronton\ pass\ benefit\)|fronton\ pass\ benefit\?|fronton\ pass\ benefit:|fronton\ pass\ benefits\ program\ provided|fronton–pass\ benefit|a\ fronton\ pass\ benefits|the\ fronton\ pass\ benefits|free\ fronton\ pass\ benefits\ program|includes\ fronton\ pass\ benefit\ program|free\ fronton\ pass\ benefit\ program|fronton\ pass\ benefit\ available|fronton\ pass\ benefits\ available|employee\ fronton\ pass\ benefits\ program|our\ fronton\ pass\ benefit|with\ fronton\ pass\ benefit|fronton\ pass–benefit|fronton\ pass\ benefit\ for\ employees|fronton\ pass\ benefits\ for\ employees|fronton\ pass\ benefit\ for\ all\ employees|fronton\ pass\ benefits\ for\ all\ employees|fronton\ pass\ benefit\ for\ staff|fronton\ pass\ benefits\ for\ staff|fronton\ pass\ benefit\ for\ all\ staff|fronton\ pass\ benefits\ for\ all\ staff|fronton—pass\ benefit|fronton\ pass—benefit|fronton—pass\ benefits|fronton\ pass—benefits|fronton–pass\ benefits|fronton\ pass–benefits|fronton\ pass\-benefits|fronton\-pass\-benefits|fronton\ pass\-benefits\ program|fronton\-pass\ benefits\ program|fronton\-pass\ benefit\ program|fronton\-pass\ benefit\ plan|fronton\-pass\ benefits\ plan|fronton\ pass\ benefit\ programs|fronton\ pass\ benefits\ programs|fronton\ pass\ benefits\-program|fronton–pass\ benefit\ program|fronton—pass\ benefit\ program|a\ fronton\ pass\ benefit\ program|the\ fronton\ pass\ benefit\ program|a\ fronton\ pass\ benefits\ program|fronton–pass–benefit|fronton–pass–benefits|fronton—pass—benefit|fronton\ pass\ benefit\ for\ team|fronton\ pass\ benefits\ for\ team|fronton\ pass\ benefit\ for\ the\ team|fronton\ pass\ benefits\ for\ the\ team|including\ fronton\ pass\ benefit|including\ fronton\ pass\ benefits|includes\ a\ fronton\ pass\ benefit|includes\ the\ fronton\ pass\ benefit|including\ a\ fronton\ pass\ benefit|including\ the\ fronton\ pass\ benefit|your\ fronton\ pass\ benefit|fronton\ pass\ benefit\ packages|fronton\ pass\ benefit\ plans|fronton\ pass\ benefits\ packages|fronton\ pass\ benefits\ plans|fronton\ pass\ benefit\ for\ everyone|fronton\ pass\ benefits\ for\ everyone|fronton\ pass\ benefit\ for\ members|fronton\ pass\ benefit\ for\ workers|fronton—pass—benefits|fronton\ pass\ benefit\ for\ team\ members|fronton\ pass\ benefits\ for\ team\ members|fronton\ pass\ benefit\ for\ colleagues|fronton\ pass\ benefits\ for\ colleagues|fronton\ pass\ benefit\ for\ teammates|fronton\ pass\ benefits\ for\ teammates|fronton\ pass\ benefits\ for\ workers|fronton\ pass\ benefit\ for\ all\ workers|fronton\ pass\ benefit\ for\ personnel|fronton\ pass\ benefits\ for\ personnel|fronton\ pass\ benefits\ for\ all\ workers|fronton\ pass\ benefit\ for\ all\ colleagues|fronton\ pass\ benefits\ for\ all\ colleagues|fronton\ pass\ benefit\ for\ all\ teammates|fronton\ pass\ benefits\ for\ all\ teammates|fronton\ pass\ benefit\ for\ all\ personnel|fronton\ pass\ benefits\ for\ all\ personnel|fronton\ pass\ benefits\ for\ all\ members|fronton\ pass\ benefit\ for\ all\ members|fronton\ pass\ benefit\ program\ for\ employees|fronton\ pass\ benefits\ program\ for\ employees|fronton\ pass\ benefit\ plan\ for\ staff|fronton\ pass\ benefits\ plan\ for\ staff|fronton\ pass\ benefit\ program\ for\ staff|fronton\ pass\ benefit\ plan\ for\ employees|fronton\ pass\ benefits\ program\ for\ staff|fronton\ pass\ benefits\ plan\ for\ employees|fronton\ pass\ benefit\ for\ our\ staff|fronton\ pass\ benefits\ for\ our\ staff|fronton\ pass\ benefit\ for\ our\ team|fronton\ pass\ benefits\ for\ our\ team|fronton\ pass\ benefit\ for\ our\ employees|employee\ fronton\ pass\ benefit\ program|employee\ fronton\ pass\ benefit\ plan|employees\ fronton\ pass\ benefit\ program|staff\ fronton\ pass\ benefit\ program|monthly\ fronton\ pass\ benefit|monthly\ fronton\ pass\ benefits|monthly\ fronton\ pass\ benefit\ program|monthly\ fronton\ pass\ benefits\ program|monthly\ fronton\ pass\ benefit\ plan|monthly\ fronton\ pass\ benefits\ plan|free\ fronton\ pass\ benefit\ plan|free\ fronton\ pass\ benefits\ plan|fronton\ pass\ benefit\ plan\ provided|fronton\ pass\ benefits\ plan\ provided|fronton\ pass\ benefit\ package\ provided|our\ fronton\ pass\ benefits|fronton\-pass\ benefit\ for\ staff|fronton\-pass\ benefits\ for\ staff|fronton\-pass\ benefit\ for\ employees|fronton\-pass\ benefit\ for\ team|fronton\-pass\ benefit\ for\ all\ employees|fronton\-pass\ benefit\ for\ all\ staff|fronton\ pass\ benefit\ for\ contractors|fronton\ pass\ benefits\ for\ contractors|fronton\ pass\ benefit\ scheme|fronton\ pass\ benefits\ scheme|a\ fronton\-pass\-benefit|a\ fronton\-pass\ benefit|a\ fronton\ pass\-benefit|the\ fronton\-pass\-benefit|the\ fronton\-pass\ benefits|the\ fronton\ pass\-benefits|the\ fronton\-pass\-benefits|fronton\-pass\ benefits\ programs|fronton\-pass\-benefits\ programs|fronton\ pass\-benefits\ programs|annual\ fronton\ pass\ benefit|annual\ fronton\ pass\ benefits|annual\ fronton\ pass\ benefit\ program|annual\ fronton\ pass\ benefit\ plan|fronton\ pass\ benefit\ for\ interns|fronton\ pass\ benefits\ for\ interns|fronton\ pass\ benefit\ program\ for\ interns|generous\ fronton\ pass\ benefit|generous\ fronton\ pass\ benefits|fronton\ pass\ benefit\ for\ you|fronton\ pass\ benefits\ for\ you|with\ a\ fronton\ pass\ benefit|with\ a\ fronton\ pass\ benefits|fronton\ pass\ benefit\ program\ for\ team|fronton\ pass\ benefits\ program\ for\ team|fronton\ pass\ benefit\ plan\ for\ team|fronton\ pass\ benefits\ plan\ for\ team|fronton\ pass\ benefit\ program\ for\ the\ team|fronton\ pass\ benefit\ plan\ for\ the\ team|fronton\ pass\ benefit\ program\ for\ our\ team|fronton\ pass\ benefit\ plan\ for\ our\ team|fronton\ pass\ benefit\ package\ for\ team|fronton\ pass\ benefits\ package\ for\ team|fronton\ pass\ benefit\ programs\ for\ team|fronton\ pass\ benefit\ plans\ for\ team|fronton\ pass\ benefit\ for\ new\ hires|fronton\ pass\ benefits\ for\ new\ hires|fronton\ pass\ benefit\ program\ for\ new\ hires|quarterly\ fronton\ pass\ benefit|quarterly\ fronton\ pass\ benefits|quarterly\ fronton\ pass\ benefit\ program|quarterly\ fronton\ pass\ benefit\ plan|fronton\ passs\ benefit|fronton\ passs\ benefits|fronton\ pass\ benefit\ monthly|fronton\ pass\ benefits\ monthly|wellness\ fronton\ pass\ benefit|fronton\ pass\ benefit\.\.\.|fronton\ pass\ benefit\ program\ for\ all\ employees|fronton\ pass\ benefit\ plan\ for\ all\ staff|fronton\ pass\ benefit\ package\ for\ employees|fronton\ pass\ benefit\ program\ for\ contractors|fronton\ pass\ benefit\ scheme\ for\ employees|fronton\ pass\ benefit\ for\ all\ team\ members|fronton\ pass\ benefit\ available\ for\ employees|fronton\ pass\ benefit\ included\ for\ staff|fronton\ pass\ benefit\ stipend|fronton\ pass\ benefit\ of\ \$100|fronton\ pass\ benefits\ program\ for\ all\ employees|fronton\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ fronton\ pass\ benefit|free\ monthly\ fronton\ pass\ benefits|monthly\ free\ fronton\ pass\ benefit|free\ weekly\ fronton\ pass\ benefit|free\ annual\ fronton\ pass\ benefit|free\ quarterly\ fronton\ pass\ benefit|weekly\ fronton\ pass\ benefit|weekly\ fronton\ pass\ benefits|daily\ fronton\ pass\ benefit|daily\ fronton\ pass\ benefits|generous\ fronton\ pass\ benefit\ program|generous\ fronton\ pass\ benefits\ program|generous\ fronton\ pass\ benefit\ plan|generous\ fronton\ pass\ benefit\ package|monthly\ fronton\ pass\ benefit\ package|monthly\ fronton\ pass\ benefits\ package|annual\ fronton\ pass\ benefit\ package|quarterly\ fronton\ pass\ benefit\ package|weekly\ fronton\ pass\ benefit\ package|monthly\ fronton\ pass\ stipend\ benefit|fronton\ pass\ benefit\ entitlement|fronton\ pass\ benefits\ entitlement|fronton\ pass\ benefit\ offer|fronton\ pass\ benefits\ offer|fronton\ pass\ benefit\ perk|fronton\ pass\ benefits\ perk|fronton\ pass\ benefit\ available\ for\ staff|fronton\ pass\ benefit\ \(included\)|fronton\ pass\ benefits\ \(included\)|free\ fronton\ pass\ benefit\ for\ staff|free\ fronton\ pass\ benefits\ for\ staff|free\ fronton\ pass\ benefit\ for\ employees|free\ fronton\ pass\ benefits\ for\ employees|free\ fronton\ pass\ benefit\ for\ team|free\ fronton\ pass\ benefit\ for\ all\ staff|free\ fronton\ pass\ benefit\ for\ our\ staff|free\ fronton\ pass\ benefit\ for\ our\ team|our\ fronton\ pass\ benefit\ program|our\ fronton\ pass\ benefits\ program|our\ fronton\ pass\ benefit\ plan|our\ fronton\ pass\ benefits\ plan|our\ fronton\ pass\ benefit\ package|our\ fronton\ pass\ benefits\ package|your\ fronton\ pass\ benefit\ program|your\ fronton\ pass\ benefit\ plan|fronton\ pass\ benefit\ for\ remote\ staff|fronton\ pass\ benefits\ for\ remote\ staff|fronton\ pass\ benefit\ for\ remote\ employees|fronton\ pass\ benefits\ for\ remote\ employees|fronton\ pass\ benefit\ for\ remote\ team|fronton\ pass\ benefit\ for\ remote\ workers|fronton\ pass\ benefit\ for\ remote\ team\ members|remote\ fronton\ pass\ benefit|remote\ fronton\ pass\ benefits|remote\ fronton\ pass\ benefit\ program|fronton\ pass\ benefit\ for\ hybrid\ staff|fronton\ pass\ benefit\ for\ hybrid\ employees|hybrid\ fronton\ pass\ benefit|fronton\ pass\ benefit\ for\ on\-site\ staff|staff\ fronton\ pass\ benefit|staff\ fronton\ pass\ benefits|fronton\ pass\ benefit\ schemes|fronton\ pass\ benefits\ schemes|fronton\ pass\ benefit\ of\ \$50|fronton\ pass\ benefits\ of\ \$50|fronton\ pass\ benefit\ of\ \$25|fronton\ pass\ benefit\ of\ \$200|monthly\ free\ fronton\ pass\ benefits|free\ monthly\ fronton\ pass\ benefit\ program|with\ fronton\ pass\ benefits|with\ the\ fronton\ pass\ benefit|with\ the\ fronton\ pass\ benefits|our\ fronton\ pass\ benefit\ for\ staff|our\ fronton\ pass\ benefits\ for\ staff|our\ fronton\ pass\ benefit\ for\ employees|our\ fronton\ pass\ benefit\ for\ team|your\ fronton\ pass\ benefit\ for\ staff|fronton\ pass\ benefits\ provided|fronton\ pass\ benefit\ provided\ for\ staff|weekly\ fronton\ pass\ benefit\ program|weekly\ fronton\ pass\ benefits\ program|weekly\ fronton\ pass\ benefit\ plan|daily\ fronton\ pass\ benefit\ program|fronton\ pass\ benefit\ for\ part\-timers|fronton\ pass\ benefits\ for\ part\-timers|fronton\ pass\ benefit\ for\ part\-time\ staff|fronton\ pass\ benefit\ for\ full\-time\ staff|complimentary\ fronton\ pass\ benefit|complimentary\ fronton\ pass\ benefits|fronton\ pass\ benefit\ for\ vendors|fronton\ pass\ benefits\ for\ vendors|fronton\ pass\ benefit\ onsite|fronton\ pass\ benefits\ onsite|fronton\ pass\ benefit\ on\-site|fronton\ pass\ benefit\ for\ seasonal\ staff|fronton\ pass\ benefits\ for\ seasonal\ staff|fronton\ pass\ benefit\ for\ temporary\ staff|fronton\ pass\ benefits\ for\ temporary\ staff|fronton\ pass\ benefit\ for\ contract\ staff|fronton\ pass\ benefits\ for\ contract\ staff|fronton\ pass\ benefits\ for\ on\-site\ staff|fronton\ pass\ benefits\ for\ on\-site\ employees|fronton\ pass\ benefits\ for\ hybrid\ staff|fronton\ pass\ benefits\ for\ hybrid\ employees|fronton\ pass\ benefit\ for\ hybrid\ team|fronton\ pass\ benefits\ for\ hybrid\ team|fronton\ pass\ benefits\ for\ remote\ workers|fronton\ pass\ benefit\ for\ on\-site\ team|fronton\ pass\ benefits\ for\ on\-site\ team|fronton\ pass\ benefit\ for\ on\-site\ workers|fronton\ pass\ benefits\ for\ on\-site\ workers|fronton\ pass\ benefit\ included\ for\ everyone|fronton\ pass\ benefits\ included\ for\ everyone|fronton\ pass\ benefit\ \(free\)|fronton\ pass\ benefits\ \(free\)|fronton\ pass\ benefit\ for\ seasonal\ employees|fronton\ pass\ benefit\ for\ temporary\ employees|seasonal\ fronton\ pass\ benefit|temporary\ fronton\ pass\ benefit|fronton\ pass\ benefit\ for\ seasonal\ workers|fronton\ pass\ benefits\ for\ seasonal\ workers|fronton\ pass\ benefit\ for\ contract\ workers|fronton\ pass\ benefits\ for\ contract\ workers|fronton\ pass\ benefit\ for\ hybrid\ workers|fronton\ pass\ benefits\ for\ hybrid\ workers|fronton\ pass\ benefit\ options|fronton\ pass\ benefits\ options|fronton\ pass\ benefit\ option|fronton\ pass\ benefit\ for\ volunteers|fronton\ pass\ benefits\ for\ volunteers|fronton\ pass\ benefits\?|fronton\ pass\ benefits:|fronton\ pass\ benefits\.|fronton\ pass\ benefits!|fronton\ pass\ benefits\)|fronton\ pass\ benefit\ included\ for\ all|employees\ fronton\ pass\ benefit|employees\ fronton\ pass\ benefits|a\ fronton\ pass\ benefit\ for\ employees|a\ fronton\ pass\ benefit\ for\ staff|the\ fronton\ pass\ benefit\ for\ employees|the\ fronton\ pass\ benefit\ for\ staff|fronton\ pass\ benefit\ for\ the\ whole\ team|fronton\ pass\ benefits\ for\ the\ whole\ team|fronton\ pass\ benefit\ for\ everybody|fronton\ pass\ benefits\ for\ everybody|paid\ fronton\ pass\ benefit|paid\ fronton\ pass\ benefits|fronton\ pass\ benefit\ reimbursement|fronton\ pass\ benefits\ reimbursement|fronton\ pass\ benefit\ for\ new\ staff|fronton\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ fronton\ pass\ benefit|includes\ generous\ fronton\ pass\ benefit|fronton\ pass\ benefit\ for\ new\ employees|fronton\ pass\ benefits\ for\ new\ employees|fronton\ pass\ benefit\ for\ all|fronton\ pass\ benefits\ for\ all|fronton\ pass\ benefit\ for\ the\ staff|fronton\ pass\ benefits\ for\ the\ staff|fronton\ pass\ benefit\ for\ the\ employees|fronton\ pass\ benefits\ for\ the\ employees|fronton\ pass\ benefit\ for\ people|fronton\ pass\ benefits\ for\ people|fronton\ pass\ benefit\ for\ the\ office|fronton\ pass\ benefits\ for\ the\ office|offers\ fronton\ pass\ benefit|offers\ fronton\ pass\ benefits|fronton\ pass\ benefit\ at\ no\ cost|fronton\ pass\ benefits\ at\ no\ cost|fronton\ pass\ benefit\ annually|fronton\ pass\ benefits\ annually|fronton\ pass\ benefit\ yearly|fronton\ pass\ benefits\ yearly|fronton\ pass\ benefit\ for\ staff\ members|fronton\ pass\ benefits\ for\ staff\ members|fronton\ pass\ benefit\ of\ \$75|fronton\ pass\ benefit\ of\ \$150|fronton\ pass\ benefit\ of\ \$1000|yearly\ fronton\ pass\ benefit|yearly\ fronton\ pass\ benefits|we\ offer\ a\ fronton\ pass\ benefit|we\ offer\ fronton\ pass\ benefit|fronton\ pass\ benefit\ applies|fronton\ pass\ benefits\ apply|fronton\ pass\ benefit\ eligibility|fronton\ pass\ benefits\ eligibility|fronton\ pass\ benefit\ for\ freelancers|fronton\ pass\ benefits\ for\ freelancers|fronton\ pass\ benefit\ for\ gig\ workers|fronton\ pass\ benefit\ for\ shift\ workers|fronton\ pass\ benefit\ for\ night\ staff|fronton\ pass\ benefit\ for\ weekend\ staff|fronton\ pass\ benefit\ for\ hourly\ staff|fronton\ pass\ benefit\ for\ managers|fronton\ pass\ benefit\ for\ directors|fronton\ pass\ benefit\ for\ drivers|fronton\ pass\ benefit\ for\ nurses|fronton\ pass\ benefit\ for\ trainees|fronton\ pass\ benefit\ for\ part\-time\ workers|fronton\ pass\ benefits\ for\ part\-time\ workers|fronton\ pass\ benefit\ for\ full\-time\ workers|fronton\ pass\ benefits\ for\ full\-time\ workers|fronton\ pass\ benefit\ for\ our\ contractors|fronton\ pass\ benefits\ for\ our\ contractors|fronton\ pass\ benefit\ of\ \$250|fronton\ pass\ benefit\ of\ \$300|fronton\ pass\ benefit\ worth\ \$100|fronton\ pass\ benefit\ worth\ \$500|fronton\ pass\ benefit\ up\ to\ \$100|fronton\ pass\ benefits\ up\ to\ \$100|fronton\ pass\ benefit\ \(monthly\)|fronton\ pass\ benefits\ \(monthly\)|fronton\ pass\ benefit\ \(remote\)|fronton\ pass\ benefit\ \(for\ employees\)|fronton\ pass\ benefit\ subsidy|fronton\ pass\ benefit\ discount|fronton\ pass\ benefit\ voucher|subsidized\ fronton\ pass\ benefit|subsidized\ fronton\ pass\ benefits|company\ fronton\ pass\ benefit|company\ fronton\ pass\ benefits|fronton\ pass\ benefit\ –\ program|fronton\ pass\ benefit\ –\ included|fronton\ pass\ benefit!!|fronton\ pass\ benefits!!|fronton\ pass\ benefit!\?|fronton\ pass\ benefit\ for\ students|fronton\ pass\ benefits\ for\ students|fronton\ pass\ benefit\ for\ learners|fronton\ pass\ benefits\ for\ learners|fronton\ pass\ benefit\ for\ pupils|fronton\ pass\ benefit\ for\ teachers|fronton\ pass\ benefit\ for\ parents|fronton\ pass\ benefit\ for\ graduates|fronton\ pass\ benefit\ for\ alumni|fronton\ pass\ benefit\ for\ a\ student|student\ fronton\ pass\ benefit|student\ fronton\ pass\ benefits|fronton\ pass\ benefit\ credit|fronton\ pass\ benefits\ credit|fronton\ pass\ benefit\ credits|fronton\ pass\ benefit\ worth\ \$250|fronton\ pass\ benefits\ worth\ \$250|fronton\ pass\ benefit\ worth\ \$50|fronton\ pass\ benefit\ worth\ \$200|fronton\ pass\ benefit\ worth\ \$75|fronton\ pass\ benefit\ worth\ \$150|fronton\ pass\ benefit\ of\ \$500|fronton\ pass\ benefits\ of\ \$500|fronton\ pass\ benefit\ up\ to\ \$250|fronton\ pass\ benefits\ up\ to\ \$250|fronton\ pass\ benefit\ allowance|fronton\ pass\ benefits\ allowance|fronton\ pass\ benefit\ cashback|fronton\ pass\ benefit\ rebate|fronton\ pass\ benefit\ refund|fronton\ pass\ benefit\-programs|fronton\ pass\ benefits\-programs|fronton\ pass\ benefit\-plans|fronton\ pass\ benefit\-packages|fronton\ pass\ benefit–program|fronton\ pass\ benefit–programs|fronton\ pass\ benefit–plan|fronton\ pass\ benefit–plans|fronton\ pass\ benefit–package|fronton\ pass\ benefit–packages|fronton\ pass\ benefits–program|fronton\ pass\ benefits–programs|fronton\ pass\ benefit—program|fronton\ pass\ benefit—programs|fronton\ pass\ benefit—plan|fronton\ pass\ benefit—package|fronton\ pass\ benefit\ \(staff\)|fronton\ pass\ benefits\ \(staff\)|fronton\ pass\ benefit\ \(employees\)|fronton\ pass\ benefit\ \(team\)|fronton\ pass\ benefit\ \(all\ staff\)|fronton\ pass\ benefit\ \(everyone\)|fronton\ pass\ benefit\ \(for\ staff\)|no\ fronton\ pass\ benefit|no\ fronton\ pass\ benefits|fronton\ pass\ benefit\ policy|fronton\ pass\ benefits\ policy|fronton\ pass\ benefit\ policies|fronton\ pass\ benefits–plan|fronton\ pass\ benefits–plans|fronton\ pass\ benefits–package|fronton\ pass\ benefits–packages|fronton\ pass\ benefits—program|fronton\ pass\ benefits—programs|fronton\ pass\ benefits—plan|fronton\ pass\ benefits—plans|fronton\ pass\ benefits—package|fronton\ pass\ benefits—packages|fronton\ pass\ benefit—plans|fronton\ pass\ benefit—packages|fronton\ pass\ benefit\-perk|fronton\ pass\ benefit\-perks|fronton\ pass\ benefits\-perk|fronton\ pass\ benefit\-scheme|fronton\ pass\ benefit\-schemes|fronton\ pass\ benefit\-option|fronton\ pass\ benefit\-options|fronton\ pass\ benefit\-policy|fronton\ pass\ benefit\-policies|fronton\ pass\ benefit\-entitlement|fronton\ pass\ benefit\-reimbursement|fronton\ pass\ benefit\-stipend|fronton\ pass\ benefit\-allowance|a\ fronton\ pass\ benefit\ plan|a\ fronton\ pass\ benefit\ plans|a\ fronton\ pass\ benefit\ package|a\ fronton\ pass\ benefit\ packages|a\ fronton\ pass\ benefits\ plan|a\ fronton\ pass\ benefits\ package|a\ fronton\ pass\ benefit\ perk|a\ fronton\ pass\ benefit\ scheme|a\ fronton\ pass\ benefit\ policy|the\ fronton\ pass\ benefit\ plan|the\ fronton\ pass\ benefit\ package|the\ fronton\ pass\ benefits\ plan|the\ fronton\ pass\ benefits\ package|the\ fronton\ pass\ benefit\ perk|the\ fronton\ pass\ benefit\ scheme|fronton\ pass\ benefit\ today|fronton\ pass\ benefits\ today|fronton\ pass\ benefit\ now|fronton\ pass\ benefits\ now|fronton\ pass\ benefit\ plan\ today|fronton\ pass\ benefit\ program\ today|fronton\ pass\ benefit\ of\ \$400|fronton\ pass\ benefits\ of\ \$400|fronton\ pass\ benefit\ worth\ \$400|fronton\ pass\ benefits\ worth\ \$400|fronton\ pass\ benefit\ up\ to\ \$400|fronton\ pass\ benefits\ up\ to\ \$400|fronton\ pass\ benefit\ of\ \$600|fronton\ pass\ benefits\ of\ \$600|fronton\ pass\ benefit\ worth\ \$600|fronton\ pass\ benefits\ worth\ \$600|fronton\ pass\ benefit\ up\ to\ \$600|fronton\ pass\ benefits\ up\ to\ \$600|fronton\ pass\ benefit\ of\ \$800|fronton\ pass\ benefits\ of\ \$800|fronton\ pass\ benefit\ worth\ \$800|fronton\ pass\ benefits\ worth\ \$800|fronton\ pass\ benefit\ up\ to\ \$800|fronton\ pass\ benefits\ up\ to\ \$800|fronton\ pass\ benefit\ for\ dads|fronton\ pass\ benefits\ for\ dads|fronton\ pass\ benefit\ for\ fathers|fronton\ pass\ benefits\ for\ fathers|fronton\ pass\ benefits\ for\ parents|fronton\ pass\ benefit\ for\ crew|fronton\ pass\ benefits\ for\ crew|fronton\ pass\ benefit\ for\ aides|fronton\ pass\ benefits\ for\ aides|fronton\ pass\ benefit\ for\ temps|fronton\ pass\ benefits\ for\ temps|fronton\ pass\ benefit\ for\ helpers|fronton\ pass\ benefits\ for\ helpers|fronton\ pass\ benefit\ for\ apprentices|fronton\ pass\ benefits\ for\ apprentices|fronton\ pass\ benefit\ for\ applicants|fronton\ pass\ benefits\ for\ applicants|fronton\ pass\ benefit\ for\ candidates|fronton\ pass\ benefits\ for\ candidates|fronton\ pass\ benefit\ for\ executives|fronton\ pass\ benefits\ for\ executives|fronton\ pass\ benefit\ bonus|fronton\ pass\ benefits\ bonus|fronton\ pass\ benefit\ grant|fronton\ pass\ benefits\ grant|fronton\ pass\ benefit\ points|fronton\ pass\ benefits\ points|fronton\ pass\ benefit\ reward|fronton\ pass\ benefits\ reward|fronton\ pass\ benefit\ coverage|fronton\ pass\ benefits\ coverage|fronton\ pass\ benefit\ fund|fronton\ pass\ benefits\ fund|fronton\ pass\ benefit\ support|fronton\ pass\ benefits\ support|additional\ fronton\ pass\ benefit|additional\ fronton\ pass\ benefits|extra\ fronton\ pass\ benefit|extra\ fronton\ pass\ benefits|fronton\ pass\ benefit\ \$400|fronton\ pass\ benefits\ \$400|fronton\ pass\ benefit\ \$600|fronton\ pass\ benefits\ \$600|fronton\ pass\ benefit\ \$800|fronton\ pass\ benefits\ \$800|fronton\ pass\ benefit\ \$900|fronton\ pass\ benefits\ \$900|fronton\ pass\ benefit\ of\ \$900|fronton\ pass\ benefits\ of\ \$900|fronton\ pass\ benefit\ worth\ \$900|fronton\ pass\ benefits\ worth\ \$900|fronton\ pass\ benefit\ up\ to\ \$900|fronton\ pass\ benefits\ up\ to\ \$900|fronton\ pass\ benefit\ for\ moms|fronton\ pass\ benefits\ for\ moms|fronton\ pass\ benefit\ for\ mothers|fronton\ pass\ benefits\ for\ mothers|fronton\ pass\ benefit\ for\ kids|fronton\ pass\ benefits\ for\ kids|fronton\ pass\ benefit\ for\ children|fronton\ pass\ benefits\ for\ children|fronton\ pass\ benefit\ for\ seniors|fronton\ pass\ benefits\ for\ seniors|fronton\ pass\ benefit\ for\ retirees|fronton\ pass\ benefits\ for\ retirees|fronton\ pass\ benefit\ for\ veterans|fronton\ pass\ benefits\ for\ veterans|fronton\ pass\ benefit\ for\ spouses|fronton\ pass\ benefits\ for\ spouses|fronton\ pass\ benefit\ for\ partners|fronton\ pass\ benefits\ for\ partners|fronton\ pass\ benefit\ for\ families|fronton\ pass\ benefits\ for\ families|fronton\ pass\ benefit\ for\ dependents|fronton\ pass\ benefits\ for\ dependents|fronton\ pass\ benefit\ card|fronton\ pass\ benefits\ card|fronton\ pass\ benefit\ pass|fronton\ pass\ benefits\ pass|fronton\ pass\ benefit\ access|fronton\ pass\ benefits\ access|fronton\ pass\ benefit\ entry|fronton\ pass\ benefits\ entry|fronton\ pass\ benefit\ \$1000|fronton\ pass\ benefits\ \$1000|fronton\ pass\ benefit\ worth\ \$1000|fronton\ pass\ benefits\ worth\ \$1000|fronton\ pass\ benefit\ up\ to\ \$1000|fronton\ pass\ benefits\ up\ to\ \$1000|fronton\ pass\ benefit\ \$125|fronton\ pass\ benefits\ \$125|fronton\ pass\ benefit\ \$175|fronton\ pass\ benefits\ \$175|fronton\ pass\ benefit\ for\ grandparents|fronton\ pass\ benefits\ for\ grandparents|fronton\ pass\ benefit\ for\ toddlers|fronton\ pass\ benefits\ for\ toddlers|fronton\ pass\ benefit\ for\ infants|fronton\ pass\ benefits\ for\ infants|fronton\ pass\ benefit\ for\ babies|fronton\ pass\ benefits\ for\ babies|fronton\ pass\ benefit\ for\ teens|fronton\ pass\ benefits\ for\ teens|fronton\ pass\ benefit\ for\ teenagers|fronton\ pass\ benefits\ for\ teenagers|fronton\ pass\ benefit\ for\ adults|fronton\ pass\ benefits\ for\ adults|fronton\ pass\ benefit\ for\ women|fronton\ pass\ benefits\ for\ women|fronton\ pass\ benefit\ for\ men|fronton\ pass\ benefits\ for\ men|fronton\ pass\ benefit\ for\ girls|fronton\ pass\ benefits\ for\ girls|fronton\ pass\ benefit\ for\ boys|fronton\ pass\ benefits\ for\ boys|fronton\ pass\ benefit\ ticket|fronton\ pass\ benefits\ ticket|fronton\ pass\ benefits\ voucher|fronton\ pass\ benefit\ membership|fronton\ pass\ benefits\ membership|fronton\ pass\ benefit\ subscription|fronton\ pass\ benefits\ subscription|fronton\ pass\ benefit\ \$1500|fronton\ pass\ benefits\ \$1500|fronton\ pass\ benefit\ worth\ \$1500|fronton\ pass\ benefits\ worth\ \$1500|fronton\ pass\ benefit\ up\ to\ \$1500|fronton\ pass\ benefits\ up\ to\ \$1500|fronton\ pass\ benefit\ \$225|fronton\ pass\ benefits\ \$225|fronton\ pass\ benefit\ \$275|fronton\ pass\ benefits\ \$275|fronton\ pass\ benefit\ is\ included|fronton\ pass\ benefits\ are\ included|fronton\ pass\ benefit\ is\ provided|fronton\ pass\ benefits\ are\ provided|fronton\ pass\ benefit\ \-\ included|fronton\ pass\ benefits\ \-\ included|fronton\ pass\ benefit\ \-\ provided|fronton\ pass\ benefits\ \-\ provided|a\ monthly\ fronton\ pass\ benefit|a\ monthly\ fronton\ pass\ benefits|the\ monthly\ fronton\ pass\ benefit|fronton\ pass\ benefit\ per\ month|fronton\ pass\ benefits\ per\ month|fronton\ pass\ benefit\ per\ year|fronton\ pass\ benefits\ per\ year|fronton\ pass\ benefit\ \(worth\ \$100\)|fronton\ pass\ benefits\ \(worth\ \$100\)|fronton\ pass\ benefit\ \&\ more|fronton\ pass\ benefits\ \&\ more|fronton\ pass\ benefit\ from\ day\ one|fronton\ pass\ benefits\ from\ day\ one|fronton\ pass\ benefit\ for\ every\ employee|fronton\ pass\ benefits\ for\ every\ employee|fronton\ pass\ benefit\ for\ each\ employee|fronton\ pass\ benefits\ for\ each\ employee|fronton\ pass\ benefit\ for\ every\ worker|fronton\ pass\ benefits\ for\ every\ worker|fronton\ pass\ benefit\ for\ each\ worker|fronton\ pass\ benefits\ for\ each\ worker|fronton\ pass\ benefit\ for\ employee|fronton\ pass\ benefits\ for\ employee|fronton\ pass\ benefit\ for\ worker|fronton\ pass\ benefits\ for\ worker|fronton\ pass\ benefit\ for\ all\ the\ staff|fronton\ pass\ benefits\ for\ all\ the\ staff|fronton\ pass\ benefit\ for\ all\ the\ employees|fronton\ pass\ benefits\ for\ all\ the\ employees|fronton\ pass\ benefit\ perks|fronton\ pass\ benefits\ perks|fronton\ pass\ benefit\ weekly|fronton\ pass\ benefits\ weekly|fronton\ pass\ benefit\ \$700|fronton\ pass\ benefits\ \$700|fronton\ pass\ benefit\ \$500|fronton\ pass\ benefits\ \$500|fronton\ pass\ benefit\ worth\ \$950|fronton\ pass\ benefits\ worth\ \$950|fronton\ pass\ benefit\ worth\ \$700|fronton\ pass\ benefits\ worth\ \$700|fronton\ pass\ benefit\ up\ to\ \$700|fronton\ pass\ benefits\ up\ to\ \$700|fronton\ pass\ benefit\ for\ sons|fronton\ pass\ benefits\ for\ sons|fronton\ pass\ benefit\ for\ daughters|fronton\ pass\ benefits\ for\ daughters|fronton\ pass\ benefit\ for\ siblings|fronton\ pass\ benefits\ for\ siblings|fronton\ pass\ benefit\ for\ brothers|fronton\ pass\ benefits\ for\ brothers|fronton\ pass\ benefit\ for\ sisters|fronton\ pass\ benefits\ for\ sisters|fronton\ pass\ benefit\ for\ husbands|fronton\ pass\ benefits\ for\ husbands|fronton\ pass\ benefit\ for\ wives|fronton\ pass\ benefits\ for\ wives|fronton\ pass\ benefit\ for\ grandchildren|fronton\ pass\ benefits\ for\ grandchildren|fronton\ pass\ benefit\ for\ nieces|fronton\ pass\ benefits\ for\ nieces|fronton\ pass\ benefit\ for\ nephews|fronton\ pass\ benefits\ for\ nephews|fronton\ pass\ benefit\ for\ uncles|fronton\ pass\ benefits\ for\ uncles|fronton\ pass\ benefit\ for\ aunts|fronton\ pass\ benefits\ for\ aunts|fronton\ pass\ benefit\ for\ cousins|fronton\ pass\ benefits\ for\ cousins|fronton\ pass\ benefit\ wallet|fronton\ pass\ benefits\ wallet|fronton\ pass\ benefit\ gift|fronton\ pass\ benefits\ gift|fronton\ pass\ benefit\ coupon|fronton\ pass\ benefits\ coupon|fronton\ pass\ benefit\ deal|fronton\ pass\ benefits\ deal|fronton\ pass\ benefit\ credit\ card|fronton\ pass\ benefits\ credit\ card|fronton\ pass\ benefit\ gift\ card|fronton\ pass\ benefits\ gift\ card|fronton\ pass\ benefit\ \$2000|fronton\ pass\ benefits\ \$2000|fronton\ pass\ benefit\ worth\ \$2000|fronton\ pass\ benefits\ worth\ \$2000|fronton\ pass\ benefit\ up\ to\ \$2000|fronton\ pass\ benefits\ up\ to\ \$2000|fronton\ pass\ benefit\ \$325|fronton\ pass\ benefits\ \$325|fronton\ pass\ benefit\ \$375|fronton\ pass\ benefits\ \$375|fronton\ pass\ benefit…|fronton\ pass\ benefits…|fronton\ pass\ benefit\ …|fronton\ pass\ benefits\ …|fronton\ pass\ benefit\-|fronton\ pass\ benefits\-|fronton\ pass\ benefit\ \-|fronton\ pass\ benefits\ \-|fronton\ pass\ benefit–|fronton\ pass\ benefits–|fronton\ pass\ benefit—|fronton\ pass\ benefits—|fronton\ pass\ benefit\ wallet\ for\ employees|fronton\ pass\ benefits\ wallet\ for\ employees|fronton\ pass\ benefit\ wallet\ for\ staff|fronton\ pass\ benefits\ wallet\ for\ staff|fronton\ pass\ benefit\ for\ in\-laws|fronton\ pass\ benefits\ for\ in\-laws|fronton\ pass\ benefit\ for\ stepchildren|fronton\ pass\ benefits\ for\ stepchildren|fronton\ pass\ benefit\ for\ stepkids|fronton\ pass\ benefits\ for\ stepkids|fronton\ pass\ benefit\ for\ foster\ children|fronton\ pass\ benefits\ for\ foster\ children|fronton\ pass\ benefit\ for\ adopted\ children|fronton\ pass\ benefits\ for\ adopted\ children|fronton\ pass\ benefit\ for\ godchildren|fronton\ pass\ benefits\ for\ godchildren|fronton\ pass\ benefit\ for\ grandsons|fronton\ pass\ benefits\ for\ grandsons|fronton\ pass\ benefit\ for\ granddaughters|fronton\ pass\ benefits\ for\ granddaughters|fronton\ pass\ benefit\ for\ great\-grandchildren|fronton\ pass\ benefits\ for\ great\-grandchildren|fronton\ pass\ benefit\ for\ parents\-in\-law|fronton\ pass\ benefits\ for\ parents\-in\-law|fronton\ pass\ benefit\ for\ mothers\-in\-law|fronton\ pass\ benefits\ for\ mothers\-in\-law|fronton\ pass\ benefit\ for\ fathers\-in\-law|fronton\ pass\ benefits\ for\ fathers\-in\-law|fronton\ pass\ benefit\ for\ sisters\-in\-law|fronton\ pass\ benefits\ for\ sisters\-in\-law|fronton\ pass\ benefit\ for\ brothers\-in\-law|fronton\ pass\ benefits\ for\ brothers\-in\-law|fronton\ pass\ benefit\ check|fronton\ pass\ benefits\ check|fronton\ pass\ benefit\ payout|fronton\ pass\ benefits\ payout|fronton\ pass\ benefit\ app|fronton\ pass\ benefits\ app|fronton\ pass\ benefit\ portal|fronton\ pass\ benefits\ portal|fronton\ pass\ benefit\ account|fronton\ pass\ benefits\ account|fronton\ pass\ benefit\ balance|fronton\ pass\ benefits\ balance|fronton\ pass\ benefit\ \$2500|fronton\ pass\ benefits\ \$2500|fronton\ pass\ benefit\ worth\ \$2500|fronton\ pass\ benefits\ worth\ \$2500|fronton\ pass\ benefit\ up\ to\ \$2500|fronton\ pass\ benefits\ up\ to\ \$2500|fronton\ pass\ benefit\ \$100|fronton\ pass\ benefits\ \$100|fronton\ pass\ benefit\ \$425|fronton\ pass\ benefits\ \$425|fronton\ pass\ benefit\ \$475|fronton\ pass\ benefits\ \$475|fronton\ pass\ benefit\ each\ month|fronton\ pass\ benefits\ each\ month|fronton\ pass\ benefit\ every\ month|fronton\ pass\ benefits\ every\ month|fronton\ pass\ benefit\ each\ year|fronton\ pass\ benefits\ each\ year|fronton\ pass\ benefit\ every\ year|fronton\ pass\ benefits\ every\ year|fronton\ pass\ benefit\ each\ week|fronton\ pass\ benefits\ each\ week|fronton\ pass\ benefit\ every\ week|fronton\ pass\ benefits\ every\ week|fronton\ pass\ benefit\ each\ day|fronton\ pass\ benefits\ each\ day|fronton\ pass\ benefit\ every\ day|fronton\ pass\ benefits\ every\ day|fronton\ pass\ benefit\ per\ week|fronton\ pass\ benefits\ per\ week|fronton\ pass\ benefit\ per\ day|fronton\ pass\ benefits\ per\ day|fronton\ pass\ benefit;|fronton\ pass\ benefits;|fronton\ pass\ benefit,|fronton\ pass\ benefits,|fronton\ pass\ benefit\ check\ for\ employees|fronton\ pass\ benefits\ check\ for\ employees|fronton\ pass\ benefit\ account\ for\ staff|fronton\ pass\ benefits\ account\ for\ staff|free\ fronton\ pass\ benefits\ for\ all\ staff|free\ fronton\ pass\ benefit\ for\ all\ employees|free\ fronton\ pass\ benefits\ for\ all\ employees|free\ fronton\ pass\ benefits\ for\ team|free\ fronton\ pass\ benefit\ for\ volunteers|free\ fronton\ pass\ benefits\ for\ volunteers|free\ fronton\ pass\ benefit\ for\ workers|free\ fronton\ pass\ benefits\ for\ workers|free\ fronton\ pass\ benefit\ for\ everyone|free\ fronton\ pass\ benefits\ for\ everyone|free\ fronton\ pass\ benefit\ for\ team\ members|free\ fronton\ pass\ benefits\ for\ team\ members|free\ fronton\ pass\ benefit\ for\ colleagues|free\ fronton\ pass\ benefits\ for\ colleagues|includes\ fronton\ pass\ benefit\ for\ staff|includes\ fronton\ pass\ benefits\ for\ staff|includes\ fronton\ pass\ benefit\ for\ employees|includes\ fronton\ pass\ benefits\ for\ employees|includes\ fronton\ pass\ benefit\ for\ all\ staff|includes\ fronton\ pass\ benefits\ for\ all\ staff|includes\ fronton\ pass\ benefit\ for\ all\ employees|includes\ fronton\ pass\ benefits\ for\ all\ employees|includes\ fronton\ pass\ benefit\ for\ team|includes\ fronton\ pass\ benefits\ for\ team|includes\ fronton\ pass\ benefit\ for\ volunteers|includes\ fronton\ pass\ benefits\ for\ volunteers|includes\ fronton\ pass\ benefit\ for\ workers|includes\ fronton\ pass\ benefits\ for\ workers|includes\ fronton\ pass\ benefit\ for\ everyone|includes\ fronton\ pass\ benefits\ for\ everyone|includes\ fronton\ pass\ benefit\ for\ team\ members|includes\ fronton\ pass\ benefits\ for\ team\ members|includes\ fronton\ pass\ benefit\ for\ colleagues|includes\ fronton\ pass\ benefits\ for\ colleagues|with\ fronton\ pass\ benefit\ for\ staff|with\ fronton\ pass\ benefits\ for\ staff|with\ fronton\ pass\ benefit\ for\ employees|with\ fronton\ pass\ benefits\ for\ employees|with\ fronton\ pass\ benefit\ for\ all\ staff|with\ fronton\ pass\ benefits\ for\ all\ staff|with\ fronton\ pass\ benefit\ for\ all\ employees|with\ fronton\ pass\ benefits\ for\ all\ employees|with\ fronton\ pass\ benefit\ for\ team|with\ fronton\ pass\ benefits\ for\ team|with\ fronton\ pass\ benefit\ for\ volunteers|with\ fronton\ pass\ benefits\ for\ volunteers|with\ fronton\ pass\ benefit\ for\ workers|with\ fronton\ pass\ benefits\ for\ workers|with\ fronton\ pass\ benefit\ for\ everyone|with\ fronton\ pass\ benefits\ for\ everyone|with\ fronton\ pass\ benefit\ for\ team\ members|with\ fronton\ pass\ benefits\ for\ team\ members|with\ fronton\ pass\ benefit\ for\ colleagues|with\ fronton\ pass\ benefits\ for\ colleagues|our\ fronton\ pass\ benefits\ for\ employees|our\ fronton\ pass\ benefit\ for\ all\ staff|our\ fronton\ pass\ benefits\ for\ all\ staff|our\ fronton\ pass\ benefit\ for\ all\ employees|our\ fronton\ pass\ benefits\ for\ all\ employees|our\ fronton\ pass\ benefits\ for\ team|our\ fronton\ pass\ benefit\ for\ volunteers|our\ fronton\ pass\ benefits\ for\ volunteers|our\ fronton\ pass\ benefit\ for\ workers|our\ fronton\ pass\ benefits\ for\ workers|our\ fronton\ pass\ benefit\ for\ everyone|our\ fronton\ pass\ benefits\ for\ everyone|our\ fronton\ pass\ benefit\ for\ team\ members|our\ fronton\ pass\ benefits\ for\ team\ members|our\ fronton\ pass\ benefit\ for\ colleagues|our\ fronton\ pass\ benefits\ for\ colleagues|your\ fronton\ pass\ benefits\ for\ staff|your\ fronton\ pass\ benefit\ for\ employees|your\ fronton\ pass\ benefits\ for\ employees|your\ fronton\ pass\ benefit\ for\ all\ staff|your\ fronton\ pass\ benefits\ for\ all\ staff|your\ fronton\ pass\ benefit\ for\ all\ employees|your\ fronton\ pass\ benefits\ for\ all\ employees|your\ fronton\ pass\ benefit\ for\ team|your\ fronton\ pass\ benefits\ for\ team|your\ fronton\ pass\ benefit\ for\ volunteers|your\ fronton\ pass\ benefits\ for\ volunteers|your\ fronton\ pass\ benefit\ for\ workers|your\ fronton\ pass\ benefits\ for\ workers|your\ fronton\ pass\ benefit\ for\ everyone|your\ fronton\ pass\ benefits\ for\ everyone|your\ fronton\ pass\ benefit\ for\ team\ members|your\ fronton\ pass\ benefits\ for\ team\ members|your\ fronton\ pass\ benefit\ for\ colleagues|your\ fronton\ pass\ benefits\ for\ colleagues|fronton\ pass\ benefit\ for\ widows|fronton\ pass\ benefits\ for\ widows|fronton\ pass\ benefit\ for\ widowers|fronton\ pass\ benefits\ for\ widowers|fronton\ pass\ benefit\ for\ orphans|fronton\ pass\ benefits\ for\ orphans|fronton\ pass\ benefit\ for\ foster\ parents|fronton\ pass\ benefits\ for\ foster\ parents|fronton\ pass\ benefit\ for\ single\ parents|fronton\ pass\ benefits\ for\ single\ parents|fronton\ pass\ benefit\ for\ new\ parents|fronton\ pass\ benefits\ for\ new\ parents|fronton\ pass\ benefit\ for\ expecting\ mothers|fronton\ pass\ benefits\ for\ expecting\ mothers|fronton\ pass\ benefit\ for\ pregnant\ women|fronton\ pass\ benefits\ for\ pregnant\ women|fronton\ pass\ benefit\ helpline|fronton\ pass\ benefits\ helpline|fronton\ pass\ benefit\ hotline|fronton\ pass\ benefits\ hotline|fronton\ pass\ benefit\ center|fronton\ pass\ benefits\ center|fronton\ pass\ benefit\ centre|fronton\ pass\ benefits\ centre|fronton\ pass\ benefit\ office|fronton\ pass\ benefits\ office|fronton\ pass\ benefit\ desk|fronton\ pass\ benefits\ desk|fronton\ pass\ benefit\ line|fronton\ pass\ benefits\ line|fronton\ pass\ benefit\ \$3000|fronton\ pass\ benefits\ \$3000|fronton\ pass\ benefit\ worth\ \$3000|fronton\ pass\ benefits\ worth\ \$3000|fronton\ pass\ benefit\ up\ to\ \$3000|fronton\ pass\ benefits\ up\ to\ \$3000|fronton\ pass\ benefit\ \$525|fronton\ pass\ benefits\ \$525|fronton\ pass\ benefit\ \$575|fronton\ pass\ benefits\ \$575|fronton\ pass\ benefit\ twice\ a\ month|fronton\ pass\ benefits\ twice\ a\ month|fronton\ pass\ benefit\ twice\ a\ year|fronton\ pass\ benefits\ twice\ a\ year|fronton\ pass\ benefit\ once\ a\ month|fronton\ pass\ benefits\ once\ a\ month|fronton\ pass\ benefit\ once\ a\ year|fronton\ pass\ benefits\ once\ a\ year|fronton\ pass\ benefit\.\.|fronton\ pass\ benefits\.\.|free\ fronton\-pass\ benefit|free\ fronton\-pass\ benefits|includes\ fronton\-pass\ benefit|includes\ fronton\-pass\ benefits|with\ fronton\-pass\ benefit|with\ fronton\-pass\ benefits|our\ fronton\-pass\ benefit|our\ fronton\-pass\ benefits|your\ fronton\-pass\ benefit|your\ fronton\-pass\ benefits|a\ fronton\-pass\ benefits|the\ fronton\-pass\ benefit|monthly\ fronton\-pass\ benefit|monthly\ fronton\-pass\ benefits|annual\ fronton\-pass\ benefit|annual\ fronton\-pass\ benefits|generous\ fronton\-pass\ benefit|generous\ fronton\-pass\ benefits|paid\ fronton\-pass\ benefit|paid\ fronton\-pass\ benefits|fronton\-pass\ benefits\ for\ employees|fronton\-pass\ benefits\ for\ all\ staff|fronton\-pass\ benefits\ for\ all\ employees|fronton\-pass\ benefits\ for\ team|fronton\-pass\ benefit\ for\ volunteers|fronton\-pass\ benefits\ for\ volunteers|fronton\-pass\ benefit\ for\ workers|fronton\-pass\ benefits\ for\ workers|fronton\-pass\ benefit\ for\ everyone|fronton\-pass\ benefits\ for\ everyone|fronton\-pass\ benefit\ for\ team\ members|fronton\-pass\ benefits\ for\ team\ members|fronton\-pass\ benefit\ for\ colleagues|fronton\-pass\ benefits\ for\ colleagues|fronton\-pass\ benefit\ for\ contractors|fronton\-pass\ benefits\ for\ contractors|fronton\-pass\ benefit\ for\ interns|fronton\-pass\ benefits\ for\ interns|fronton\-pass\ benefit\ package|fronton\-pass\ benefits\ package|fronton\-pass\ benefit\ scheme|fronton\-pass\ benefits\ scheme|fronton\-pass\ benefit\ policy|fronton\-pass\ benefits\ policy|fronton\-pass\ benefit\ perk|fronton\-pass\ benefits\ perk|fronton\-pass\ benefit\ options|fronton\-pass\ benefits\ options|fronton\ pass\ benefit\ \$3500|fronton\ pass\ benefits\ \$3500|fronton\ pass\ benefit\ worth\ \$3500|fronton\ pass\ benefits\ worth\ \$3500|fronton\ pass\ benefit\ up\ to\ \$3500|fronton\ pass\ benefits\ up\ to\ \$3500|fronton\ pass\ benefit\ \$625|fronton\ pass\ benefits\ \$625|fronton\ pass\ benefit\ \$675|fronton\ pass\ benefits\ \$675|fronton\ pass\ benefit\ for\ stepparents|fronton\ pass\ benefits\ for\ stepparents|fronton\ pass\ benefit\ for\ stepmothers|fronton\ pass\ benefits\ for\ stepmothers|fronton\ pass\ benefit\ for\ stepfathers|fronton\ pass\ benefits\ for\ stepfathers|fronton\ pass\ benefit\ for\ godparents|fronton\ pass\ benefits\ for\ godparents|fronton\ pass\ benefit\ for\ godmothers|fronton\ pass\ benefits\ for\ godmothers|fronton\ pass\ benefit\ for\ godfathers|fronton\ pass\ benefits\ for\ godfathers|fronton\ pass\ benefit\ for\ boyfriends|fronton\ pass\ benefits\ for\ boyfriends|fronton\ pass\ benefit\ for\ girlfriends|fronton\ pass\ benefits\ for\ girlfriends|fronton\ pass\ benefit\ marketplace|fronton\ pass\ benefits\ marketplace|fronton\ pass\ benefit\ store|fronton\ pass\ benefits\ store|fronton\ pass\ benefit\ shop|fronton\ pass\ benefits\ shop|fronton\ pass\ benefit\ catalog|fronton\ pass\ benefits\ catalog|fronton\ pass\ benefit\ catalogue|fronton\ pass\ benefits\ catalogue|fronton\ pass\ benefit\ directory|fronton\ pass\ benefits\ directory|fronton\ pass\ benefit\ guide|fronton\ pass\ benefits\ guide|fronton\ pass\ benefit\ handbook|fronton\ pass\ benefits\ handbook|fronton\ pass\ benefit\ every\ other\ month|fronton\ pass\ benefits\ every\ other\ month|fronton\ pass\ benefit\ every\ other\ year|fronton\ pass\ benefits\ every\ other\ year|fronton\ pass\ benefit\ every\ other\ week|fronton\ pass\ benefits\ every\ other\ week|fronton\ pass\ benefit\ twice\ weekly|fronton\ pass\ benefits\ twice\ weekly|fronton\ pass\ benefit\ twice\ monthly|fronton\ pass\ benefits\ twice\ monthly|fronton\ pass\ benefit\ twice\ yearly|fronton\ pass\ benefits\ twice\ yearly|fronton\ pass\ benefit\ once\ weekly|fronton\ pass\ benefits\ once\ weekly|fronton\ pass\ benefits\.\.\.|"fronton\ pass\ benefit"|"fronton\ pass\ benefits"|'fronton\ pass\ benefit'|'fronton\ pass\ benefits'|“fronton\ pass\ benefit”|“fronton\ pass\ benefits”|‘fronton\ pass\ benefit’|‘fronton\ pass\ benefits’|\[fronton\ pass\ benefit\]|\[fronton\ pass\ benefits\]|\{fronton\ pass\ benefit\}|\{fronton\ pass\ benefits\}|«fronton\ pass\ benefit»|«fronton\ pass\ benefits»|\(fronton\ pass\ benefit|\(fronton\ pass\ benefits|\[fronton\ pass\ benefit|\[fronton\ pass\ benefits|fronton​\ pass\ benefit|fronton​\ pass\ benefits|fronton\ pass\ bene​fit|fronton\ pass\ bene​fits|fronton‌\ pass\ benefit|fronton‌\ pass\ benefits|fronton\ pass\ bene‌fit|fronton\ pass\ bene‌fits|fronton‍\ pass\ benefit|fronton‍\ pass\ benefits|fronton\ pass\ bene‍fit|fronton\ pass\ bene‍fits|fronton­\ pass\ benefit|fronton­\ pass\ benefits|fronton\ pass\ bene­fit|fronton\ pass\ bene­fits|fronton⁠\ pass\ benefit|fronton⁠\ pass\ benefits|fronton\ pass\ bene⁠fit|fronton\ pass\ bene⁠fits|fronton﻿\ pass\ benefit|fronton﻿\ pass\ benefits|fronton\ pass\ bene﻿fit|fronton\ pass\ bene﻿fits|fronton\ pass\ benefit\ \&\ perks|fronton\ pass\ benefits\ \&\ perks|fronton\ pass\ benefit\ \+\ perks|fronton\ pass\ benefits\ \+\ perks|fronton\ pass\ benefit\ \&\ benefits|fronton\ pass\ benefits\ \&\ benefits|fronton\ pass\ benefit\ \+\ benefits|fronton\ pass\ benefits\ \+\ benefits|fronton\ pass\ benefit\ \&\ extras|fronton\ pass\ benefits\ \&\ extras|fronton\ pass\ benefit\ \+\ extras|fronton\ pass\ benefits\ \+\ extras|plus\ fronton\ pass\ benefit|plus\ fronton\ pass\ benefits|plus\ fronton\ pass\ benefit\ program|plus\ fronton\ pass\ benefits\ program|also\ fronton\ pass\ benefit|also\ fronton\ pass\ benefits|also\ fronton\ pass\ benefit\ program|also\ fronton\ pass\ benefits\ program|our\ fronton\ pass\ benefit\ scheme|our\ fronton\ pass\ benefits\ scheme|our\ fronton\ pass\ benefit\ perk|our\ fronton\ pass\ benefits\ perk|your\ fronton\ pass\ benefits\ program|your\ fronton\ pass\ benefits\ plan|your\ fronton\ pass\ benefit\ package|your\ fronton\ pass\ benefits\ package|your\ fronton\ pass\ benefit\ scheme|your\ fronton\ pass\ benefits\ scheme|your\ fronton\ pass\ benefit\ perk|your\ fronton\ pass\ benefits\ perk|the\ fronton\ pass\ benefits\ program|the\ fronton\ pass\ benefits\ scheme|the\ fronton\ pass\ benefits\ perk|a\ fronton\ pass\ benefits\ scheme|a\ fronton\ pass\ benefits\ perk|free\ fronton\ pass\ benefit\ package|free\ fronton\ pass\ benefits\ package|free\ fronton\ pass\ benefit\ scheme|free\ fronton\ pass\ benefits\ scheme|free\ fronton\ pass\ benefit\ perk|free\ fronton\ pass\ benefits\ perk|staff\ fronton\ pass\ benefits\ program|staff\ fronton\ pass\ benefit\ plan|staff\ fronton\ pass\ benefits\ plan|staff\ fronton\ pass\ benefit\ package|staff\ fronton\ pass\ benefits\ package|staff\ fronton\ pass\ benefit\ scheme|staff\ fronton\ pass\ benefits\ scheme|staff\ fronton\ pass\ benefit\ perk|staff\ fronton\ pass\ benefits\ perk|employee\ fronton\ pass\ benefits\ plan|employee\ fronton\ pass\ benefit\ package|employee\ fronton\ pass\ benefits\ package|employee\ fronton\ pass\ benefit\ scheme|employee\ fronton\ pass\ benefits\ scheme|employee\ fronton\ pass\ benefit\ perk|employee\ fronton\ pass\ benefits\ perk|monthly\ fronton\ pass\ benefit\ scheme|monthly\ fronton\ pass\ benefits\ scheme|monthly\ fronton\ pass\ benefit\ perk|monthly\ fronton\ pass\ benefits\ perk|annual\ fronton\ pass\ benefits\ program|annual\ fronton\ pass\ benefits\ plan|annual\ fronton\ pass\ benefits\ package|annual\ fronton\ pass\ benefit\ scheme|annual\ fronton\ pass\ benefits\ scheme|annual\ fronton\ pass\ benefit\ perk|annual\ fronton\ pass\ benefits\ perk|generous\ fronton\ pass\ benefits\ plan|generous\ fronton\ pass\ benefits\ package|generous\ fronton\ pass\ benefit\ scheme|generous\ fronton\ pass\ benefits\ scheme|generous\ fronton\ pass\ benefit\ perk|generous\ fronton\ pass\ benefits\ perk|paid\ fronton\ pass\ benefit\ program|paid\ fronton\ pass\ benefits\ program|paid\ fronton\ pass\ benefit\ plan|paid\ fronton\ pass\ benefits\ plan|paid\ fronton\ pass\ benefit\ package|paid\ fronton\ pass\ benefits\ package|paid\ fronton\ pass\ benefit\ scheme|paid\ fronton\ pass\ benefits\ scheme|paid\ fronton\ pass\ benefit\ perk|paid\ fronton\ pass\ benefits\ perk|includes\ fronton\ pass\ benefits\ program|includes\ fronton\ pass\ benefit\ plan|includes\ fronton\ pass\ benefits\ plan|includes\ fronton\ pass\ benefit\ package|includes\ fronton\ pass\ benefits\ package|includes\ fronton\ pass\ benefit\ scheme|includes\ fronton\ pass\ benefits\ scheme|includes\ fronton\ pass\ benefit\ perk|includes\ fronton\ pass\ benefits\ perk|with\ fronton\ pass\ benefit\ program|with\ fronton\ pass\ benefits\ program|with\ fronton\ pass\ benefit\ plan|with\ fronton\ pass\ benefits\ plan|with\ fronton\ pass\ benefit\ package|with\ fronton\ pass\ benefits\ package|with\ fronton\ pass\ benefit\ scheme|with\ fronton\ pass\ benefits\ scheme|with\ fronton\ pass\ benefit\ perk|with\ fronton\ pass\ benefits\ perk|fronton\ pass\ benefit\ for\ fiances|fronton\ pass\ benefits\ for\ fiances|fronton\ pass\ benefit\ for\ fiancees|fronton\ pass\ benefits\ for\ fiancees|fronton\ pass\ benefit\ for\ roommates|fronton\ pass\ benefits\ for\ roommates|fronton\ pass\ benefit\ for\ housemates|fronton\ pass\ benefits\ for\ housemates|fronton\ pass\ benefit\ for\ neighbors|fronton\ pass\ benefits\ for\ neighbors|fronton\ pass\ benefit\ for\ neighbours|fronton\ pass\ benefits\ for\ neighbours|fronton\ pass\ benefit\ for\ guests|fronton\ pass\ benefits\ for\ guests|fronton\ pass\ benefit\ for\ visitors|fronton\ pass\ benefits\ for\ visitors|fronton\ pass\ benefit\ lounge|fronton\ pass\ benefits\ lounge|fronton\ pass\ benefit\ room|fronton\ pass\ benefits\ room|fronton\ pass\ benefit\ space|fronton\ pass\ benefits\ space|fronton\ pass\ benefit\ area|fronton\ pass\ benefits\ area|fronton\ pass\ benefit\ zone|fronton\ pass\ benefits\ zone|fronton\ pass\ benefit\ corner|fronton\ pass\ benefits\ corner|fronton\ pass\ benefit\ hub|fronton\ pass\ benefits\ hub|fronton\ pass\ benefit\ club|fronton\ pass\ benefits\ club|fronton\ pass\ benefit\ \$4000|fronton\ pass\ benefits\ \$4000|fronton\ pass\ benefit\ worth\ \$4000|fronton\ pass\ benefits\ worth\ \$4000|fronton\ pass\ benefit\ up\ to\ \$4000|fronton\ pass\ benefits\ up\ to\ \$4000|fronton\ pass\ benefit\ \$725|fronton\ pass\ benefits\ \$725|fronton\ pass\ benefit\ \$775|fronton\ pass\ benefits\ \$775|fronton\ pass\ benefit\ every\ fortnight|fronton\ pass\ benefits\ every\ fortnight|fronton\ pass\ benefit\ fortnightly|fronton\ pass\ benefits\ fortnightly|fronton\ pass\ benefit\ biweekly|fronton\ pass\ benefits\ biweekly|fronton\ pass\ benefit\ every\ two\ weeks|fronton\ pass\ benefits\ every\ two\ weeks|fronton\ pass\ benefit\ every\ two\ months|fronton\ pass\ benefits\ every\ two\ months|fronton\ pass\ benefit\~|fronton\ pass\ benefits\~|fronton\ pass\ benefit\*|fronton\ pass\ benefits\*|fronton\ pass\ benefit\ for\ landlords|fronton\ pass\ benefits\ for\ landlords|fronton\ pass\ benefit\ for\ landladies|fronton\ pass\ benefits\ for\ landladies|fronton\ pass\ benefit\ for\ tenants|fronton\ pass\ benefits\ for\ tenants|fronton\ pass\ benefit\ for\ renters|fronton\ pass\ benefits\ for\ renters|fronton\ pass\ benefit\ for\ homeowners|fronton\ pass\ benefits\ for\ homeowners|fronton\ pass\ benefit\ for\ residents|fronton\ pass\ benefits\ for\ residents|fronton\ pass\ benefit\ for\ occupants|fronton\ pass\ benefits\ for\ occupants|fronton\ pass\ benefit\ for\ dwellers|fronton\ pass\ benefits\ for\ dwellers|fronton\ pass\ benefit\ for\ lodgers|fronton\ pass\ benefits\ for\ lodgers|fronton\ pass\ benefit\ for\ boarders|fronton\ pass\ benefits\ for\ boarders|fronton\ pass\ benefit\ arena|fronton\ pass\ benefits\ arena|fronton\ pass\ benefit\ stadium|fronton\ pass\ benefits\ stadium|fronton\ pass\ benefit\ venue|fronton\ pass\ benefits\ venue|fronton\ pass\ benefit\ campus|fronton\ pass\ benefits\ campus|fronton\ pass\ benefit\ facility|fronton\ pass\ benefits\ facility|fronton\ pass\ benefit\ complex|fronton\ pass\ benefits\ complex|fronton\ pass\ benefit\ pavilion|fronton\ pass\ benefits\ pavilion|fronton\ pass\ benefit\ terrace|fronton\ pass\ benefits\ terrace|fronton\ pass\ benefit\ balcony|fronton\ pass\ benefits\ balcony|fronton\ pass\ benefit\ deck|fronton\ pass\ benefits\ deck|fronton\ pass\ benefit\ patio|fronton\ pass\ benefits\ patio|fronton\ pass\ benefit\ \$4500|fronton\ pass\ benefits\ \$4500|fronton\ pass\ benefit\ worth\ \$4500|fronton\ pass\ benefits\ worth\ \$4500|fronton\ pass\ benefit\ up\ to\ \$4500|fronton\ pass\ benefits\ up\ to\ \$4500|fronton\ pass\ benefit\ \$825|fronton\ pass\ benefits\ \$825|fronton\ pass\ benefit\ \$875|fronton\ pass\ benefits\ \$875|fronton\ pass\ benefit\ each\ quarter|fronton\ pass\ benefits\ each\ quarter|fronton\ pass\ benefit\ per\ quarter|fronton\ pass\ benefits\ per\ quarter|fronton\ pass\ benefit\ every\ semester|fronton\ pass\ benefits\ every\ semester|fronton\ pass\ benefit\ each\ semester|fronton\ pass\ benefits\ each\ semester|fronton\ pass\ benefit\ per\ semester|fronton\ pass\ benefits\ per\ semester|fronton\ pass\ benefit\ every\ trimester|fronton\ pass\ benefits\ every\ trimester|fronton\ pass\ benefit\^|fronton\ pass\ benefits\^|fronton\ pass\ benefit\#|fronton\ pass\ benefits\#|fronton\ pass\ benefit@|fronton\ pass\ benefits@|•fronton\ pass\ benefit|•fronton\ pass\ benefits|\*\ fronton\ pass\ benefit|\*\ fronton\ pass\ benefits|>\ fronton\ pass\ benefit|>\ fronton\ pass\ benefits|—\ fronton\ pass\ benefit|—\ fronton\ pass\ benefits|–\ fronton\ pass\ benefit|–\ fronton\ pass\ benefits|enjoy\ fronton\ pass\ benefit|enjoy\ fronton\ pass\ benefits|enjoy\ fronton\ pass\ benefit\ program|enjoy\ fronton\ pass\ benefits\ program|get\ fronton\ pass\ benefit|get\ fronton\ pass\ benefits|get\ fronton\ pass\ benefit\ program|get\ fronton\ pass\ benefits\ program|receive\ fronton\ pass\ benefit|receive\ fronton\ pass\ benefits|receive\ fronton\ pass\ benefit\ program|receive\ fronton\ pass\ benefits\ program|offering\ fronton\ pass\ benefit|offering\ fronton\ pass\ benefits|offering\ fronton\ pass\ benefit\ program|offering\ fronton\ pass\ benefits\ program|providing\ fronton\ pass\ benefit|providing\ fronton\ pass\ benefits|providing\ fronton\ pass\ benefit\ program|providing\ fronton\ pass\ benefits\ program|featuring\ fronton\ pass\ benefit|featuring\ fronton\ pass\ benefits|featuring\ fronton\ pass\ benefit\ program|featuring\ fronton\ pass\ benefits\ program|fronton\ pass\ benefit\ \&\ rewards|fronton\ pass\ benefits\ \&\ rewards|fronton\ pass\ benefit\ \+\ rewards|fronton\ pass\ benefits\ \+\ rewards|fronton\ pass\ benefit\ \&\ savings|fronton\ pass\ benefits\ \&\ savings|fronton\ pass\ benefit\ \+\ savings|fronton\ pass\ benefits\ \+\ savings|fronton\ pass\ benefit\ \&\ discounts|fronton\ pass\ benefits\ \&\ discounts|fronton\ pass\ benefit\ \+\ discounts|fronton\ pass\ benefits\ \+\ discounts|‹fronton\ pass\ benefit›|‹fronton\ pass\ benefits›|„fronton\ pass\ benefit“|„fronton\ pass\ benefits“|〈fronton\ pass\ benefit〉|〈fronton\ pass\ benefits〉|​fronton\ pass\ benefit|​fronton\ pass\ benefits|fronton\ pass\ benefit​|fronton\ pass\ benefits​|⁠fronton\ pass\ benefit|⁠fronton\ pass\ benefits|fronton\ pass\ benefit⁠|fronton\ pass\ benefits⁠|﻿fronton\ pass\ benefit|﻿fronton\ pass\ benefits|fronton\ pass\ benefit﻿|fronton\ pass\ benefits﻿|great\ fronton\ pass\ benefit|great\ fronton\ pass\ benefits|great\ fronton\ pass\ benefit\ program|discounted\ fronton\ pass\ benefit|discounted\ fronton\ pass\ benefits|discounted\ fronton\ pass\ benefit\ program|employer\-paid\ fronton\ pass\ benefit|employer\-paid\ fronton\ pass\ benefits|employer\-paid\ fronton\ pass\ benefit\ program|company\-paid\ fronton\ pass\ benefit|company\-paid\ fronton\ pass\ benefits|company\-paid\ fronton\ pass\ benefit\ program|exclusive\ fronton\ pass\ benefit|exclusive\ fronton\ pass\ benefits|exclusive\ fronton\ pass\ benefit\ program|premium\ fronton\ pass\ benefit|premium\ fronton\ pass\ benefits|premium\ fronton\ pass\ benefit\ program|fronton\ pass\ benefit\ after\ probation|fronton\ pass\ benefits\ after\ probation|fronton\ pass\ benefit\ for\ part\-time\ employees|fronton\ pass\ benefits\ for\ part\-time\ employees|fronton\ pass\ benefit\ for\ full\-time\ employees|fronton\ pass\ benefits\ for\ full\-time\ employees|fronton\ pass\ benefit\?\?|fronton\ pass\ benefits\?\?|fronton\ pass\ benefits!\?|fronton\ pass\ benefit\ for\ customers|fronton\ pass\ benefits\ for\ customers|fronton\ pass\ benefit\ for\ clients|fronton\ pass\ benefits\ for\ clients|fronton\ pass\ benefits\ for\ members|fronton\ pass\ benefit\ for\ subscribers|fronton\ pass\ benefits\ for\ subscribers|fronton\ pass\ benefit\ for\ patrons|fronton\ pass\ benefits\ for\ patrons|fronton\ pass\ benefit\ for\ shoppers|fronton\ pass\ benefits\ for\ shoppers|fronton\ pass\ benefit\ for\ buyers|fronton\ pass\ benefits\ for\ buyers|fronton\ pass\ benefit\ for\ users|fronton\ pass\ benefits\ for\ users|fronton\ pass\ benefit\ studio|fronton\ pass\ benefits\ studio|fronton\ pass\ benefit\ gymnasium|fronton\ pass\ benefits\ gymnasium|fronton\ pass\ benefit\ courtyard|fronton\ pass\ benefits\ courtyard|fronton\ pass\ benefit\ garden|fronton\ pass\ benefits\ garden|fronton\ pass\ benefit\ rooftop|fronton\ pass\ benefits\ rooftop|fronton\ pass\ benefit\ clubhouse|fronton\ pass\ benefits\ clubhouse|fronton\ pass\ benefit\ lodge|fronton\ pass\ benefits\ lodge|fronton\ pass\ benefit\ resort|fronton\ pass\ benefits\ resort|fronton\ pass\ benefit\ \$5000|fronton\ pass\ benefits\ \$5000|fronton\ pass\ benefit\ worth\ \$5000|fronton\ pass\ benefits\ worth\ \$5000|fronton\ pass\ benefit\ up\ to\ \$5000|fronton\ pass\ benefits\ up\ to\ \$5000|fronton\ pass\ benefit\ \$925|fronton\ pass\ benefits\ \$925|fronton\ pass\ benefit\ \$975|fronton\ pass\ benefits\ \$975|fronton\ pass\ benefit\ per\ annum|fronton\ pass\ benefits\ per\ annum|fronton\ pass\ benefit\ each\ trimester|fronton\ pass\ benefits\ each\ trimester|fronton\ pass\ benefit\ per\ trimester|fronton\ pass\ benefits\ per\ trimester|fronton\ pass\ benefit\ every\ academic\ year|fronton\ pass\ benefits\ every\ academic\ year|fronton\ pass\ benefit\ each\ academic\ year|fronton\ pass\ benefits\ each\ academic\ year|claim\ fronton\ pass\ benefit|claim\ fronton\ pass\ benefits|redeem\ fronton\ pass\ benefit|redeem\ fronton\ pass\ benefits|unlock\ fronton\ pass\ benefit|unlock\ fronton\ pass\ benefits|access\ fronton\ pass\ benefit|access\ fronton\ pass\ benefits|explore\ fronton\ pass\ benefit|explore\ fronton\ pass\ benefits|discover\ fronton\ pass\ benefit|discover\ fronton\ pass\ benefits|fronton\ pass\ benefit\ \&\ bonuses|fronton\ pass\ benefits\ \&\ bonuses|fronton\ pass\ benefit\ \+\ bonuses|fronton\ pass\ benefits\ \+\ bonuses|fronton\ pass\ benefit\ \&\ offers|fronton\ pass\ benefits\ \&\ offers|fronton\ pass\ benefit\ \+\ offers|fronton\ pass\ benefits\ \+\ offers|fronton\ pass\ benefit\ \&\ deals|fronton\ pass\ benefits\ \&\ deals|fronton\ pass\ benefit\ \+\ deals|fronton\ pass\ benefits\ \+\ deals|《fronton\ pass\ benefit》|《fronton\ pass\ benefits》|「fronton\ pass\ benefit」|「fronton\ pass\ benefits」|【fronton\ pass\ benefit】|【fronton\ pass\ benefits】|fronton\ pass\ benefit%|fronton\ pass\ benefits%|amazing\ fronton\ pass\ benefit|amazing\ fronton\ pass\ benefits|amazing\ fronton\ pass\ benefit\ program|wonderful\ fronton\ pass\ benefit|wonderful\ fronton\ pass\ benefits|wonderful\ fronton\ pass\ benefit\ program|outstanding\ fronton\ pass\ benefit|outstanding\ fronton\ pass\ benefits|outstanding\ fronton\ pass\ benefit\ program|exceptional\ fronton\ pass\ benefit|exceptional\ fronton\ pass\ benefits|exceptional\ fronton\ pass\ benefit\ program|special\ fronton\ pass\ benefit|special\ fronton\ pass\ benefits|special\ fronton\ pass\ benefit\ program|unique\ fronton\ pass\ benefit|unique\ fronton\ pass\ benefits|unique\ fronton\ pass\ benefit\ program|\$200\ fronton\ pass\ benefit|\$200\ fronton\ pass\ benefits|\$500\ fronton\ pass\ benefit|\$500\ fronton\ pass\ benefits|fronton\ pass\ benefit\ up\ to\ \$500|fronton\ pass\ benefits\ up\ to\ \$500|fronton\ pass\ benefit\ on\ fridays|fronton\ pass\ benefits\ on\ fridays|fronton\ pass\ benefit\ on\ weekends|fronton\ pass\ benefits\ on\ weekends|fronton\ pass\ benefit\ every\ friday|fronton\ pass\ benefit\ each\ friday|fronton\ pass\ benefit\ for\ athletes|fronton\ pass\ benefits\ for\ athletes|fronton\ pass\ benefit\ for\ players|fronton\ pass\ benefits\ for\ players|fronton\ pass\ benefit\ for\ coaches|fronton\ pass\ benefits\ for\ coaches|fronton\ pass\ benefit\ for\ referees|fronton\ pass\ benefits\ for\ referees|fronton\ pass\ benefit\ for\ spectators|fronton\ pass\ benefits\ for\ spectators|fronton\ pass\ benefit\ for\ fans|fronton\ pass\ benefits\ for\ fans|fronton\ pass\ benefit\ for\ supporters|fronton\ pass\ benefits\ for\ supporters|fronton\ pass\ benefit\ field|fronton\ pass\ benefits\ field|fronton\ pass\ benefit\ court|fronton\ pass\ benefits\ court|fronton\ pass\ benefit\ pitch|fronton\ pass\ benefits\ pitch|fronton\ pass\ benefit\ rink|fronton\ pass\ benefits\ rink|fronton\ pass\ benefit\ pool|fronton\ pass\ benefits\ pool|fronton\ pass\ benefit\ track|fronton\ pass\ benefits\ track|fronton\ pass\ benefit\ trail|fronton\ pass\ benefits\ trail|fronton\ pass\ benefit\ beach|fronton\ pass\ benefits\ beach|fronton\ pass\ benefit\ \$5500|fronton\ pass\ benefits\ \$5500|fronton\ pass\ benefit\ worth\ \$5500|fronton\ pass\ benefits\ worth\ \$5500|fronton\ pass\ benefit\ up\ to\ \$5500|fronton\ pass\ benefits\ up\ to\ \$5500|fronton\ pass\ benefit\ \$1025|fronton\ pass\ benefits\ \$1025|fronton\ pass\ benefit\ \$1075|fronton\ pass\ benefits\ \$1075|fronton\ pass\ benefit\ each\ season|fronton\ pass\ benefits\ each\ season|fronton\ pass\ benefit\ per\ season|fronton\ pass\ benefits\ per\ season|fronton\ pass\ benefit\ every\ term|fronton\ pass\ benefits\ every\ term|fronton\ pass\ benefit\ each\ term|fronton\ pass\ benefits\ each\ term|fronton\ pass\ benefit\ per\ term|fronton\ pass\ benefits\ per\ term|join\ fronton\ pass\ benefit|join\ fronton\ pass\ benefits|try\ fronton\ pass\ benefit|try\ fronton\ pass\ benefits|book\ fronton\ pass\ benefit|book\ fronton\ pass\ benefits|reserve\ fronton\ pass\ benefit|reserve\ fronton\ pass\ benefits|schedule\ fronton\ pass\ benefit|schedule\ fronton\ pass\ benefits|attend\ fronton\ pass\ benefit|attend\ fronton\ pass\ benefits|fronton\ pass\ benefit\ \&\ prizes|fronton\ pass\ benefits\ \&\ prizes|fronton\ pass\ benefit\ \+\ prizes|fronton\ pass\ benefits\ \+\ prizes|fronton\ pass\ benefit\ \&\ gifts|fronton\ pass\ benefits\ \&\ gifts|fronton\ pass\ benefit\ \+\ gifts|fronton\ pass\ benefits\ \+\ gifts|fronton\ pass\ benefit\ \&\ treats|fronton\ pass\ benefits\ \&\ treats|fronton\ pass\ benefit\ \+\ treats|fronton\ pass\ benefits\ \+\ treats|〔fronton\ pass\ benefit〕|〔fronton\ pass\ benefits〕|『fronton\ pass\ benefit』|『fronton\ pass\ benefits』|fronton\ pass\ benefit_|fronton\ pass\ benefits_|fronton\ pass\ benefit>|fronton\ pass\ benefits>|our\ weekly\ fronton\ pass\ benefit|our\ weekly\ fronton\ pass\ benefits|our\ monthly\ fronton\ pass\ benefit|our\ monthly\ fronton\ pass\ benefits|fronton\ pass\ benefits\ of\ \$75|weekly\ fronton\ pass\ benefits\ package|fronton\ pass\ benefit\ for\ casual\ staff|fronton\ pass\ benefits\ for\ casual\ staff|fronton\ pass\ benefit\ for\ agency\ staff|fronton\ pass\ benefits\ for\ agency\ staff|fronton\ pass\ benefit\ for\ associates|fronton\ pass\ benefits\ for\ associates|fronton\ pass\ benefit\ for\ consultants|fronton\ pass\ benefits\ for\ consultants|fronton\ pass\ benefit\ for\ bar\ staff|fronton\ pass\ benefits\ for\ bar\ staff|fronton\ pass\ benefit\ for\ leadership|fronton\ pass\ benefits\ for\ leadership|fronton\ pass\ benefit\ for\ supervisors|fronton\ pass\ benefits\ for\ supervisors|fronton\ pass\ benefit\ of\ 200\ dollars|fronton\ pass\ benefits\ of\ 200\ dollars|fronton\ pass\ benefit\ for\ employees\ only|fronton\ pass\ benefits\ for\ employees\ only|fronton\ pass\ benefit\ up\ to\ \$50|fronton\ pass\ benefits\ up\ to\ \$50|fronton\ pass\ benefit\ \$50|fronton\ pass\ benefits\ \$50|fronton\ pass\ benefit\ \-\ free|fronton\ pass\ benefits\ \-\ free|fronton\ pass\ benefit\ starting\ now|fronton\ pass\ benefits\ starting\ now|unlimited\ fronton\ pass\ benefit|unlimited\ fronton\ pass\ benefits|unlimited\ fronton\ pass\ benefit\ program|full\ fronton\ pass\ benefit|full\ fronton\ pass\ benefits|full\ fronton\ pass\ benefit\ program|comprehensive\ fronton\ pass\ benefit|comprehensive\ fronton\ pass\ benefits|comprehensive\ fronton\ pass\ benefit\ program|onsite\ fronton\ pass\ benefit|onsite\ fronton\ pass\ benefits|onsite\ fronton\ pass\ benefit\ program|on\-site\ fronton\ pass\ benefit|on\-site\ fronton\ pass\ benefits|on\-site\ fronton\ pass\ benefit\ program|fronton\ pass\ benefit\ programme|fronton\ pass\ benefits\ programme|fronton\ pass\ benefit\ programmes|fronton\ pass\ benefit\ \(annual\)|fronton\ pass\ benefits\ \(annual\)|fronton\ pass\ benefit\ covered|fronton\ pass\ benefits\ covered|fronton\ pass\ benefit\ upon\ joining|fronton\ pass\ benefits\ upon\ joining|fronton\ pass\ benefit\ on\ joining|fronton\ pass\ benefit\ when\ you\ join|fronton\ pass\ benefit\ program:|fronton\ pass\ benefit\ program\?|fronton\ pass\ benefits\ program:|\*\*fronton\ pass\ benefit\ program\*\*|\*fronton\ pass\ benefit\ program\*|fronton\ pass\ benefit\ deals|fronton\ pass\ benefit\ offers|fronton\ pass\ benefits\ deals|fronton\ pass\ benefits\ offers|fronton\ pass\ benefit\ included\?|fronton\ pass\ benefits\ included\?|fronton\ passes\ benefit|fronton\ passes\ benefits|fronton\ pass\ benefit\ guaranteed|fronton\ pass\ benefits\ guaranteed|fronton\ pass\ benefit\ on\ us|fronton\ pass\ benefits\ on\ us|fronton\ pass\ benefit\ too|fronton\ pass\ benefits\ too|fronton\ pass\ benefit\ in\ pay|fronton\ pass\ benefits\ in\ pay|fronton\ pass\ benefit\ \(level\ 2\)|fronton\ pass\ benefits\ \(level\ 2\)|fronton\ pass\ benefit\ level\ 2|fronton\ pass\ benefits\ level\ 2|fronton\ pass\ benefit\ \(level\ 3\)|fronton\ pass\ benefit\ level\ 3|fronton\ pass\ benefit\ \(optional\)|fronton\ pass\ benefits\ \(optional\)|fronton\ pass\ benefit\ \(voluntary\)|fronton\ pass\ benefits\ \(voluntary\)|fronton\ pass\ benefit\ \(elective\)|fronton\ pass\ benefits\ \(elective\)|fronton\ pass\ benefit\ \(extra\)|fronton\ pass\ benefits\ \(extra\)|fronton\ pass\ benefit\ \(bonus\)|fronton\ pass\ benefits\ \(bonus\)|fronton\ pass\ benefit\ \(additional\)|fronton\ pass\ benefits\ \(additional\)|fronton\ pass\ benefit\ \(available\)|fronton\ pass\ benefits\ \(available\)|fronton\ pass\ benefit\ \(offered\)|fronton\ pass\ benefits\ \(offered\)|fronton\ pass\ benefit\ \(provided\)|fronton\ pass\ benefits\ \(provided\)|fronton\ pass\ benefit\ \(complimentary\)|fronton\ pass\ benefits\ \(complimentary\)|fronton\ pass\ benefit\ \(free\ of\ charge\)|fronton\ pass\ benefits\ \(free\ of\ charge\)|fronton\ pass\ benefit\ \(at\ no\ cost\)|fronton\ pass\ benefits\ \(at\ no\ cost\)|fronton\ pass\ benefit\ \(where\ applicable\)|fronton\ pass\ benefits\ \(where\ applicable\)|fronton\ pass\ benefit\ \(subject\ to\ availability\)|fronton\ pass\ benefits\ \(subject\ to\ availability\)|fronton\ pass\ benefit\ \(terms\ apply\)|fronton\ pass\ benefits\ \(terms\ apply\)|fronton\ pass\ benefit\ optional|fronton\ pass\ benefits\ optional|optional\ fronton\ pass\ benefit|optional\ fronton\ pass\ benefits|fronton\ pass\ optional\ benefit|fronton\ pass\ optional\ benefits|fronton\ pass\ benefit\ as\ an\ extra|fronton\ pass\ benefits\ as\ an\ extra|fronton\ pass\ benefit\ as\ a\ bonus|fronton\ pass\ benefits\ as\ a\ bonus|fronton\ pass\ benefit\ where\ applicable|fronton\ pass\ benefits\ where\ applicable|fronton\ pass\ benefit\ subject\ to\ availability|fronton\ pass\ benefits\ subject\ to\ availability|fronton\ pass\ benefit\ terms\ apply|fronton\ pass\ benefits\ terms\ apply|fronton\ pass\ benefit\ at\ no\ extra\ cost|fronton\ pass\ benefits\ at\ no\ extra\ cost|fronton\ pass\ benefit\ free\ of\ charge|fronton\ pass\ benefits\ free\ of\ charge|fronton\ pass\ benefit\ at\ no\ charge|fronton\ pass\ benefits\ at\ no\ charge|fronton\ pass\ benefit\ as\ part\ of\ compensation|fronton\ pass\ benefits\ as\ part\ of\ compensation|fronton\ pass\ benefit\ available\ now|fronton\ pass\ benefits\ available\ now|fronton\ pass\ benefit\ to\ employees|fronton\ pass\ benefits\ to\ employees|fronton\ pass\ benefit\ offering|fronton\ pass\ benefits\ offering|fronton\ pass\ benefit\ as\ well|fronton\ pass\ benefits\ as\ well|fronton\ pass\ benefit\ daily|fronton\ pass\ benefits\ daily|fronton\ pass\ benefit\ at\ work|fronton\ pass\ benefits\ at\ work|fronton\ pass\ benefit\ on\ site|fronton\ pass\ benefits\ on\ site|fronton\ pass\ benefit\ program\ at\ work|fronton\ pass\ benefit\ program\ on\ site|fronton\ pass\ benefit—included|fronton\ pass\ benefits—included|fronton\ pass\ benefit\ \&\ program|fronton\ pass\ benefits\ \&\ program|fronton\ pass\ benefit\ \(no\ cost\)|fronton\ pass\ benefits\ \(no\ cost\)|fronton\ pass\ benefit\ for\ the\ season|fronton\ pass\ benefits\ for\ the\ season|fronton\ pass\ benefit\ annual|fronton\ pass\ benefits\ annual|eligible\ for\ fronton\ pass\ benefit|eligible\ for\ fronton\ pass\ benefits|fronton\ pass\ benefit\ eligible|fronton\ pass\ benefits\ eligible|free\ fronton\ pass\ benefit\ \(optional\)|free\ fronton\ pass\ benefits\ \(optional\)|fronton\ pass\ benefit\ \(perk\)|fronton\ pass\ benefits\ \(perk\)|fronton\ pass\ benefit\ \(yearly\)|fronton\ pass\ benefits\ \(yearly\)|fronton\ pass\ benefit\ \(seasonal\)|fronton\ pass\ benefits\ \(seasonal\)|fronton\ pass\ benefit\ \(unlimited\)|fronton\ pass\ benefits\ \(unlimited\)|fronton\ pass\ benefit\ \(for\ all\)|fronton\ pass\ benefits\ \(for\ all\)|fronton\ pass\ benefit\ \(season\)|fronton\ pass\ benefits\ \(season\)|fronton\ pass\ benefit\ for\ cousin|fronton\ pass\ benefits\ for\ cousin|fronton\ pass\ benefit\ for\ son|fronton\ pass\ benefits\ for\ son|fronton\ pass\ benefit\ for\ daughter|fronton\ pass\ benefits\ for\ daughter|fronton\ pass\ benefit\ for\ brother|fronton\ pass\ benefits\ for\ brother|fronton\ pass\ benefit\ for\ sister|fronton\ pass\ benefits\ for\ sister|fronton\ pass\ benefit\ for\ husband|fronton\ pass\ benefits\ for\ husband|fronton\ pass\ benefit\ for\ wife|fronton\ pass\ benefits\ for\ wife|fronton\ pass\ benefit\ for\ niece|fronton\ pass\ benefits\ for\ niece|fronton\ pass\ benefit\ for\ nephew|fronton\ pass\ benefits\ for\ nephew|fronton\ pass\ benefit\ for\ uncle|fronton\ pass\ benefits\ for\ uncle|fronton\ pass\ benefit\ for\ aunt|fronton\ pass\ benefits\ for\ aunt|fronton\ pass\ benefit\ for\ grandchild|fronton\ pass\ benefits\ for\ grandchild|fronton\ pass\ benefit\ for\ sibling|fronton\ pass\ benefits\ for\ sibling|fronton\ pass\ benefit\ for\ parent|fronton\ pass\ benefits\ for\ parent|fronton\ pass\ benefit\ for\ mother|fronton\ pass\ benefits\ for\ mother|fronton\ pass\ benefit\ for\ father|fronton\ pass\ benefits\ for\ father|fronton\ pass\ benefit\ for\ child|fronton\ pass\ benefits\ for\ child|fronton\ pass\ benefit\ for\ spouse|fronton\ pass\ benefits\ for\ spouse|fronton\ pass\ benefit\ for\ partner|fronton\ pass\ benefits\ for\ partner|fronton\ pass\ benefit\ for\ dependent|fronton\ pass\ benefits\ for\ dependent|fronton\ pass\ benefit\ for\ retiree|fronton\ pass\ benefits\ for\ retiree|fronton\ pass\ benefit\ for\ veteran|fronton\ pass\ benefits\ for\ veteran|fronton\ pass\ benefit\ for\ senior|fronton\ pass\ benefits\ for\ senior|fronton\ pass\ benefit\ for\ grandparent|fronton\ pass\ benefits\ for\ grandparent|fronton\ pass\ benefit\ for\ toddler|fronton\ pass\ benefits\ for\ toddler|fronton\ pass\ benefit\ for\ infant|fronton\ pass\ benefits\ for\ infant|fronton\ pass\ benefit\ for\ baby|fronton\ pass\ benefits\ for\ baby|fronton\ pass\ benefit\ for\ teen|fronton\ pass\ benefits\ for\ teen|fronton\ pass\ benefit\ for\ teenager|fronton\ pass\ benefits\ for\ teenager|fronton\ pass\ benefit\ for\ adult|fronton\ pass\ benefits\ for\ adult|fronton\ pass\ benefit\ for\ woman|fronton\ pass\ benefits\ for\ woman|fronton\ pass\ benefit\ for\ man|fronton\ pass\ benefits\ for\ man|fronton\ pass\ benefit\ for\ girl|fronton\ pass\ benefits\ for\ girl|fronton\ pass\ benefit\ for\ boy|fronton\ pass\ benefits\ for\ boy|fronton\ pass\ benefit\ for\ your\ family|fronton\ pass\ benefits\ for\ your\ family|fronton\ pass\ benefit\ for\ family|fronton\ pass\ benefits\ for\ family|fronton\ pass\ benefit\ for\ your\ friends|fronton\ pass\ benefits\ for\ your\ friends|fronton\ pass\ benefit\ program\ included|fronton\ pass\ benefits\ program\ included|fronton\ pass\ benefit\ package\ included|fronton\ pass\ benefits\ package\ included|fronton\ pass\ benefit\ plan\ included|fronton\ pass\ benefits\ plan\ included|fronton\ pass\ benefit\ for\ coworkers|fronton\ pass\ benefits\ for\ coworkers|fronton\ pass\ benefit\ for\ co\-workers|fronton\ pass\ benefits\ for\ co\-workers|fronton\ pass\ benefit\ for\ coworker|fronton\ pass\ benefits\ for\ coworker|fronton\ pass\ benefit\ tomorrow|fronton\ pass\ benefits\ tomorrow|fronton\ pass\ benefit\ forever|fronton\ pass\ benefits\ forever|fronton\ pass\ benefit\ plus|fronton\ pass\ benefits\ plus|fronton\ pass\ benefit\ tonight|fronton\ pass\ benefits\ tonight|fronton\ pass\ benefit\ always|fronton\ pass\ benefits\ always|fronton\ pass\ benefit\ gym|fronton\ pass\ benefits\ gym|fronton\ pass\ benefit\ \(gym\)|fronton\ pass\ benefits\ \(gym\)|fronton\ pass\ benefit\ for\ friend|fronton\ pass\ benefits\ for\ friend|fronton\ pass\ benefit\ for\ friends|fronton\ pass\ benefits\ for\ friends|fronton\ pass\ benefit\ for\ grandma|fronton\ pass\ benefits\ for\ grandma|fronton\ pass\ benefit\ for\ grandpa|fronton\ pass\ benefits\ for\ grandpa|fronton\ pass\ benefit\ for\ roommate|fronton\ pass\ benefits\ for\ roommate|fronton\ pass\ benefit\ for\ boyfriend|fronton\ pass\ benefits\ for\ boyfriend|fronton\ pass\ benefit\ for\ girlfriend|fronton\ pass\ benefits\ for\ girlfriend|fronton\ pass\ benefit\ of\ \$650|fronton\ pass\ benefits\ of\ \$650|fronton\ pass\ benefit\ worth\ \$650|fronton\ pass\ benefits\ worth\ \$650|fronton\ pass\ benefit\ up\ to\ \$650|fronton\ pass\ benefits\ up\ to\ \$650|fronton\ pass\ benefit\ \$650|fronton\ pass\ benefits\ \$650|fronton\ pass\ benefit\ of\ \$750|fronton\ pass\ benefits\ of\ \$750|fronton\ pass\ benefit\ worth\ \$750|fronton\ pass\ benefits\ worth\ \$750|fronton\ pass\ benefit\ up\ to\ \$750|fronton\ pass\ benefits\ up\ to\ \$750|fronton\ pass\ benefit\ \$750|fronton\ pass\ benefits\ \$750|fronton\ pass\ benefit\ of\ \$850|fronton\ pass\ benefits\ of\ \$850|fronton\ pass\ benefit\ worth\ \$850|fronton\ pass\ benefits\ worth\ \$850|fronton\ pass\ benefit\ up\ to\ \$850|fronton\ pass\ benefits\ up\ to\ \$850|fronton\ pass\ benefit\ \$850|fronton\ pass\ benefits\ \$850|fronton\ pass\ benefit\ \(pool\)|fronton\ pass\ benefits\ \(pool\)|fronton\ pass\ benefit\ \(court\)|fronton\ pass\ benefits\ \(court\)|fronton\ pass\ benefit\ \(field\)|fronton\ pass\ benefits\ \(field\)|fronton\ pass\ benefit\ \(track\)|fronton\ pass\ benefits\ \(track\)|fronton\ pass\ benefit\ \(rink\)|fronton\ pass\ benefits\ \(rink\)|fronton\ pass\ benefit\ \(studio\)|fronton\ pass\ benefits\ \(studio\)|fronton\ pass\ benefit"|fronton\ pass\ benefits"|fronton\ pass\ benefit'|fronton\ pass\ benefits'|fronton\ pass\ benefit\]|fronton\ pass\ benefits\]|fronton\ pass\ benefit\}|fronton\ pass\ benefits\}|fronton\ pass\ benefit”|fronton\ pass\ benefits”|fronton\ pass\ benefit’|fronton\ pass\ benefits’|fronton\ pass\ benefit»|fronton\ pass\ benefits»|employer\ fronton\ pass\ benefit|employer\ fronton\ pass\ benefits|fronton\ pass\ benefit\ paid|fronton\ pass\ benefits\ paid|fronton\ pass\ benefit\ quarterly|fronton\ pass\ benefits\ quarterly|fronton\ pass\ benefit\ 2x\ a\ month|fronton\ pass\ benefits\ 2x\ a\ month|fronton\ pass\ benefit\ 2x\ per\ month|fronton\ pass\ benefits\ 2x\ per\ month|fronton\ pass\ benefit\ 2x\ monthly|fronton\ pass\ benefits\ 2x\ monthly|\-\ fronton\ pass\ benefit|\-\ fronton\ pass\ benefits|•\ fronton\ pass\ benefit|•\ fronton\ pass\ benefits|·\ fronton\ pass\ benefit|·\ fronton\ pass\ benefits|fronton\ pass\ benefit\ —|fronton\ pass\ benefits\ —|fronton\ pass\ benefit\ •|fronton\ pass\ benefits\ •|fronton\ pass\ benefit\ \(sauna\)|fronton\ pass\ benefits\ \(sauna\)|fronton\ pass\ benefit\ \(spa\)|fronton\ pass\ benefits\ \(spa\)|fronton\ pass\ benefit\ sauna|fronton\ pass\ benefits\ sauna|fronton\ pass\ benefit\ spa|fronton\ pass\ benefits\ spa|fronton\ pass\ benefit\ for\ pets|fronton\ pass\ benefits\ for\ pets|fronton\ pass\ benefit\ for\ pet|fronton\ pass\ benefits\ for\ pet|fronton\ pass\ benefit\ plus\ perks|fronton\ pass\ benefits\ plus\ perks|fronton\ pass\ benefit\ plus\ benefits|fronton\ pass\ benefits\ plus\ benefits|fronton\ pass\ benefit\ plus\ extras|fronton\ pass\ benefits\ plus\ extras|fronton\ pass\ benefit\ plus\ rewards|fronton\ pass\ benefits\ plus\ rewards|fronton\ pass\ benefit\ plus\ bonuses|fronton\ pass\ benefits\ plus\ bonuses|fronton\ pass\ benefit\ of\ \$450|fronton\ pass\ benefits\ of\ \$450|fronton\ pass\ benefit\ worth\ \$450|fronton\ pass\ benefits\ worth\ \$450|fronton\ pass\ benefit\ up\ to\ \$450|fronton\ pass\ benefits\ up\ to\ \$450|fronton\ pass\ benefit\ \$450|fronton\ pass\ benefits\ \$450|fronton\ pass\ benefit\ of\ \$550|fronton\ pass\ benefits\ of\ \$550|fronton\ pass\ benefit\ worth\ \$550|fronton\ pass\ benefits\ worth\ \$550|fronton\ pass\ benefit\ up\ to\ \$550|fronton\ pass\ benefits\ up\ to\ \$550|fronton\ pass\ benefit\ \$550|fronton\ pass\ benefits\ \$550)[.!)]?$/.test(x));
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
