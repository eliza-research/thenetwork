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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:darts\ voucher\ benefit|darts\ voucher\ benefit\ program|darts\ voucher\ provided\ benefit|darts\ voucher\ allowance\ benefit|darts\ voucher\ stipend\ benefit|darts\ voucher\ coverage\ benefit|darts\ voucher\ perk\ benefit\ program|darts\ voucher\ access\ benefit\ program|darts\ voucher\ benefit\ provided|employee\ darts\ voucher\ benefit|darts\ voucher\ benefit\ program\ provided|darts\ voucher\ benefits|darts\ voucher\ benefit\ included|darts\ voucher\ benefit\ package|includes\ darts\ voucher\ benefit|free\ darts\ voucher\ benefit|darts\ voucher\ benefit\-program|darts\-voucher\ benefit\-program|darts\ voucher\ benefit\ plan|darts\ voucher\ benefit\ offered|darts\ voucher\ benefits\ program|darts\ voucher\-benefit|darts\-voucher\ benefit|darts\-voucher\-benefit|darts\ voucher\-benefit\ program|darts\ voucher\ benefits\ package|employee\ darts\ voucher\ benefits|darts\ voucher\ benefits\ included|darts\-voucher\ benefits|darts\ voucher\ benefits\ plan|darts\ voucher\ benefits\ offered|includes\ darts\ voucher\ benefits|free\ darts\ voucher\ benefits|a\ darts\ voucher\ benefit|the\ darts\ voucher\ benefit|\(darts\ voucher\ benefit\)|darts\ voucher\ benefit\?|darts\ voucher\ benefit:|darts\ voucher\ benefits\ program\ provided|darts–voucher\ benefit|a\ darts\ voucher\ benefits|the\ darts\ voucher\ benefits|free\ darts\ voucher\ benefits\ program|includes\ darts\ voucher\ benefit\ program|free\ darts\ voucher\ benefit\ program|darts\ voucher\ benefit\ available|darts\ voucher\ benefits\ available|employee\ darts\ voucher\ benefits\ program|our\ darts\ voucher\ benefit|with\ darts\ voucher\ benefit|darts\ voucher–benefit|darts\ voucher\ benefit\ for\ employees|darts\ voucher\ benefits\ for\ employees|darts\ voucher\ benefit\ for\ all\ employees|darts\ voucher\ benefits\ for\ all\ employees|darts\ voucher\ benefit\ for\ staff|darts\ voucher\ benefits\ for\ staff|darts\ voucher\ benefit\ for\ all\ staff|darts\ voucher\ benefits\ for\ all\ staff|darts—voucher\ benefit|darts\ voucher—benefit|darts—voucher\ benefits|darts\ voucher—benefits|darts–voucher\ benefits|darts\ voucher–benefits|darts\ voucher\-benefits|darts\-voucher\-benefits|darts\ voucher\-benefits\ program|darts\-voucher\ benefits\ program|darts\-voucher\ benefit\ program|darts\-voucher\ benefit\ plan|darts\-voucher\ benefits\ plan|darts\ voucher\ benefit\ programs|darts\ voucher\ benefits\ programs|darts\ voucher\ benefits\-program|darts–voucher\ benefit\ program|darts—voucher\ benefit\ program|a\ darts\ voucher\ benefit\ program|the\ darts\ voucher\ benefit\ program|a\ darts\ voucher\ benefits\ program|darts–voucher–benefit|darts–voucher–benefits|darts—voucher—benefit|darts\ voucher\ benefit\ for\ team|darts\ voucher\ benefits\ for\ team|darts\ voucher\ benefit\ for\ the\ team|darts\ voucher\ benefits\ for\ the\ team|including\ darts\ voucher\ benefit|including\ darts\ voucher\ benefits|includes\ a\ darts\ voucher\ benefit|includes\ the\ darts\ voucher\ benefit|including\ a\ darts\ voucher\ benefit|including\ the\ darts\ voucher\ benefit|your\ darts\ voucher\ benefit|darts\ voucher\ benefit\ packages|darts\ voucher\ benefit\ plans|darts\ voucher\ benefits\ packages|darts\ voucher\ benefits\ plans|darts\ voucher\ benefit\ for\ everyone|darts\ voucher\ benefits\ for\ everyone|darts\ voucher\ benefit\ for\ members|darts\ voucher\ benefit\ for\ workers|darts—voucher—benefits|darts\ voucher\ benefit\ for\ team\ members|darts\ voucher\ benefits\ for\ team\ members|darts\ voucher\ benefit\ for\ colleagues|darts\ voucher\ benefits\ for\ colleagues|darts\ voucher\ benefit\ for\ teammates|darts\ voucher\ benefits\ for\ teammates|darts\ voucher\ benefits\ for\ workers|darts\ voucher\ benefit\ for\ all\ workers|darts\ voucher\ benefit\ for\ personnel|darts\ voucher\ benefits\ for\ personnel|darts\ voucher\ benefits\ for\ all\ workers|darts\ voucher\ benefit\ for\ all\ colleagues|darts\ voucher\ benefit\ for\ all\ teammates|darts\ voucher\ benefits\ for\ all\ teammates|darts\ voucher\ benefit\ for\ all\ personnel|darts\ voucher\ benefits\ for\ all\ personnel|darts\ voucher\ benefits\ for\ all\ members|darts\ voucher\ benefit\ for\ all\ members|darts\ voucher\ benefit\ program\ for\ employees|darts\ voucher\ benefits\ program\ for\ employees|darts\ voucher\ benefit\ plan\ for\ staff|darts\ voucher\ benefits\ plan\ for\ staff|darts\ voucher\ benefit\ program\ for\ staff|darts\ voucher\ benefit\ plan\ for\ employees|darts\ voucher\ benefits\ program\ for\ staff|darts\ voucher\ benefits\ plan\ for\ employees|darts\ voucher\ benefit\ for\ our\ staff|darts\ voucher\ benefits\ for\ our\ staff|darts\ voucher\ benefit\ for\ our\ team|darts\ voucher\ benefits\ for\ our\ team|darts\ voucher\ benefit\ for\ our\ employees|employee\ darts\ voucher\ benefit\ program|employee\ darts\ voucher\ benefit\ plan|employees\ darts\ voucher\ benefit\ program|staff\ darts\ voucher\ benefit\ program|monthly\ darts\ voucher\ benefit|monthly\ darts\ voucher\ benefits|monthly\ darts\ voucher\ benefit\ program|monthly\ darts\ voucher\ benefits\ program|monthly\ darts\ voucher\ benefit\ plan|monthly\ darts\ voucher\ benefits\ plan|free\ darts\ voucher\ benefit\ plan|free\ darts\ voucher\ benefits\ plan|darts\ voucher\ benefit\ plan\ provided|darts\ voucher\ benefits\ plan\ provided|darts\ voucher\ benefit\ package\ provided|our\ darts\ voucher\ benefits|darts\-voucher\ benefit\ for\ staff|darts\-voucher\ benefits\ for\ staff|darts\-voucher\ benefit\ for\ employees|darts\-voucher\ benefit\ for\ team|darts\-voucher\ benefit\ for\ all\ employees|darts\-voucher\ benefit\ for\ all\ staff|darts\ voucher\ benefit\ for\ contractors|darts\ voucher\ benefits\ for\ contractors|darts\ voucher\ benefit\ scheme|darts\ voucher\ benefits\ scheme|a\ darts\-voucher\-benefit|a\ darts\-voucher\ benefit|a\ darts\ voucher\-benefit|the\ darts\-voucher\-benefit|the\ darts\-voucher\ benefits|the\ darts\ voucher\-benefits|the\ darts\-voucher\-benefits|darts\-voucher\ benefits\ programs|darts\-voucher\-benefits\ programs|darts\ voucher\-benefits\ programs|annual\ darts\ voucher\ benefit|annual\ darts\ voucher\ benefits|annual\ darts\ voucher\ benefit\ program|annual\ darts\ voucher\ benefit\ plan|darts\ voucher\ benefit\ for\ interns|darts\ voucher\ benefits\ for\ interns|darts\ voucher\ benefit\ program\ for\ interns|generous\ darts\ voucher\ benefit|generous\ darts\ voucher\ benefits|darts\ voucher\ benefit\ for\ you|darts\ voucher\ benefits\ for\ you|with\ a\ darts\ voucher\ benefit|with\ a\ darts\ voucher\ benefits|darts\ voucher\ benefit\ program\ for\ team|darts\ voucher\ benefits\ program\ for\ team|darts\ voucher\ benefit\ plan\ for\ team|darts\ voucher\ benefits\ plan\ for\ team|darts\ voucher\ benefit\ program\ for\ the\ team|darts\ voucher\ benefit\ plan\ for\ the\ team|darts\ voucher\ benefit\ program\ for\ our\ team|darts\ voucher\ benefit\ plan\ for\ our\ team|darts\ voucher\ benefit\ package\ for\ team|darts\ voucher\ benefits\ package\ for\ team|darts\ voucher\ benefit\ programs\ for\ team|darts\ voucher\ benefit\ plans\ for\ team|darts\ voucher\ benefit\ for\ new\ hires|darts\ voucher\ benefits\ for\ new\ hires|darts\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ darts\ voucher\ benefit|quarterly\ darts\ voucher\ benefits|quarterly\ darts\ voucher\ benefit\ program|quarterly\ darts\ voucher\ benefit\ plan|darts\ vouchers\ benefit|darts\ vouchers\ benefits|darts\ voucher\ benefit\ monthly|darts\ voucher\ benefits\ monthly|wellness\ darts\ voucher\ benefit|darts\ voucher\ benefit\.\.\.|darts\ voucher\ benefit\ program\ for\ all\ employees|darts\ voucher\ benefit\ plan\ for\ all\ staff|darts\ voucher\ benefit\ package\ for\ employees|darts\ voucher\ benefit\ program\ for\ contractors|darts\ voucher\ benefit\ scheme\ for\ employees|darts\ voucher\ benefit\ for\ all\ team\ members|darts\ voucher\ benefit\ available\ for\ employees|darts\ voucher\ benefit\ included\ for\ staff|darts\ voucher\ benefit\ stipend|darts\ voucher\ benefit\ of\ \$100|darts\ voucher\ benefits\ program\ for\ all\ employees|darts\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ darts\ voucher\ benefit|free\ monthly\ darts\ voucher\ benefits|monthly\ free\ darts\ voucher\ benefit|free\ weekly\ darts\ voucher\ benefit|free\ annual\ darts\ voucher\ benefit|free\ quarterly\ darts\ voucher\ benefit|weekly\ darts\ voucher\ benefit|weekly\ darts\ voucher\ benefits|daily\ darts\ voucher\ benefit|daily\ darts\ voucher\ benefits|generous\ darts\ voucher\ benefit\ program|generous\ darts\ voucher\ benefits\ program|generous\ darts\ voucher\ benefit\ plan|generous\ darts\ voucher\ benefit\ package|monthly\ darts\ voucher\ benefit\ package|monthly\ darts\ voucher\ benefits\ package|annual\ darts\ voucher\ benefit\ package|quarterly\ darts\ voucher\ benefit\ package|weekly\ darts\ voucher\ benefit\ package|monthly\ darts\ voucher\ stipend\ benefit|darts\ voucher\ benefit\ entitlement|darts\ voucher\ benefits\ entitlement|darts\ voucher\ benefit\ offer|darts\ voucher\ benefits\ offer|darts\ voucher\ benefit\ perk|darts\ voucher\ benefits\ perk|darts\ voucher\ benefit\ available\ for\ staff|darts\ voucher\ benefit\ \(included\)|darts\ voucher\ benefits\ \(included\)|free\ darts\ voucher\ benefit\ for\ staff|free\ darts\ voucher\ benefits\ for\ staff|free\ darts\ voucher\ benefit\ for\ employees|free\ darts\ voucher\ benefits\ for\ employees|free\ darts\ voucher\ benefit\ for\ team|free\ darts\ voucher\ benefit\ for\ all\ staff|free\ darts\ voucher\ benefit\ for\ our\ staff|free\ darts\ voucher\ benefit\ for\ our\ team|our\ darts\ voucher\ benefit\ program|our\ darts\ voucher\ benefits\ program|our\ darts\ voucher\ benefit\ plan|our\ darts\ voucher\ benefits\ plan|our\ darts\ voucher\ benefit\ package|our\ darts\ voucher\ benefits\ package|your\ darts\ voucher\ benefit\ program|your\ darts\ voucher\ benefit\ plan|darts\ voucher\ benefit\ for\ remote\ staff|darts\ voucher\ benefits\ for\ remote\ staff|darts\ voucher\ benefit\ for\ remote\ employees|darts\ voucher\ benefits\ for\ remote\ employees|darts\ voucher\ benefit\ for\ remote\ team|darts\ voucher\ benefit\ for\ remote\ workers|darts\ voucher\ benefit\ for\ remote\ team\ members|remote\ darts\ voucher\ benefit|remote\ darts\ voucher\ benefits|remote\ darts\ voucher\ benefit\ program|darts\ voucher\ benefit\ for\ hybrid\ staff|darts\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ darts\ voucher\ benefit|darts\ voucher\ benefit\ for\ on\-site\ staff|staff\ darts\ voucher\ benefit|staff\ darts\ voucher\ benefits|darts\ voucher\ benefit\ schemes|darts\ voucher\ benefits\ schemes|darts\ voucher\ benefit\ of\ \$50|darts\ voucher\ benefits\ of\ \$50|darts\ voucher\ benefit\ of\ \$25|darts\ voucher\ benefit\ of\ \$200|monthly\ free\ darts\ voucher\ benefits|free\ monthly\ darts\ voucher\ benefit\ program|with\ darts\ voucher\ benefits|with\ the\ darts\ voucher\ benefit|with\ the\ darts\ voucher\ benefits|our\ darts\ voucher\ benefit\ for\ staff|our\ darts\ voucher\ benefits\ for\ staff|our\ darts\ voucher\ benefit\ for\ employees|our\ darts\ voucher\ benefit\ for\ team|your\ darts\ voucher\ benefit\ for\ staff|darts\ voucher\ benefits\ provided|darts\ voucher\ benefit\ provided\ for\ staff|weekly\ darts\ voucher\ benefit\ program|weekly\ darts\ voucher\ benefits\ program|weekly\ darts\ voucher\ benefit\ plan|daily\ darts\ voucher\ benefit\ program|darts\ voucher\ benefit\ for\ part\-timers|darts\ voucher\ benefits\ for\ part\-timers|darts\ voucher\ benefit\ for\ part\-time\ staff|darts\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ darts\ voucher\ benefit|complimentary\ darts\ voucher\ benefits|darts\ voucher\ benefit\ for\ vendors|darts\ voucher\ benefits\ for\ vendors|darts\ voucher\ benefit\ onsite|darts\ voucher\ benefits\ onsite|darts\ voucher\ benefit\ on\-site|darts\ voucher\ benefit\ for\ seasonal\ staff|darts\ voucher\ benefits\ for\ seasonal\ staff|darts\ voucher\ benefit\ for\ temporary\ staff|darts\ voucher\ benefits\ for\ temporary\ staff|darts\ voucher\ benefit\ for\ contract\ staff|darts\ voucher\ benefits\ for\ contract\ staff|darts\ voucher\ benefits\ for\ on\-site\ staff|darts\ voucher\ benefits\ for\ on\-site\ employees|darts\ voucher\ benefits\ for\ hybrid\ staff|darts\ voucher\ benefits\ for\ hybrid\ employees|darts\ voucher\ benefit\ for\ hybrid\ team|darts\ voucher\ benefits\ for\ hybrid\ team|darts\ voucher\ benefits\ for\ remote\ workers|darts\ voucher\ benefit\ for\ on\-site\ team|darts\ voucher\ benefits\ for\ on\-site\ team|darts\ voucher\ benefit\ for\ on\-site\ workers|darts\ voucher\ benefits\ for\ on\-site\ workers|darts\ voucher\ benefit\ included\ for\ everyone|darts\ voucher\ benefits\ included\ for\ everyone|darts\ voucher\ benefit\ \(free\)|darts\ voucher\ benefits\ \(free\)|darts\ voucher\ benefit\ for\ seasonal\ employees|darts\ voucher\ benefit\ for\ temporary\ employees|seasonal\ darts\ voucher\ benefit|temporary\ darts\ voucher\ benefit|darts\ voucher\ benefit\ for\ seasonal\ workers|darts\ voucher\ benefits\ for\ seasonal\ workers|darts\ voucher\ benefit\ for\ contract\ workers|darts\ voucher\ benefits\ for\ contract\ workers|darts\ voucher\ benefit\ for\ hybrid\ workers|darts\ voucher\ benefits\ for\ hybrid\ workers|darts\ voucher\ benefit\ options|darts\ voucher\ benefits\ options|darts\ voucher\ benefit\ option|darts\ voucher\ benefit\ for\ volunteers|darts\ voucher\ benefits\ for\ volunteers|darts\ voucher\ benefits\?|darts\ voucher\ benefits:|darts\ voucher\ benefits\.|darts\ voucher\ benefits!|darts\ voucher\ benefits\)|darts\ voucher\ benefit\ included\ for\ all|employees\ darts\ voucher\ benefit|employees\ darts\ voucher\ benefits|a\ darts\ voucher\ benefit\ for\ employees|a\ darts\ voucher\ benefit\ for\ staff|the\ darts\ voucher\ benefit\ for\ employees|the\ darts\ voucher\ benefit\ for\ staff|darts\ voucher\ benefit\ for\ the\ whole\ team|darts\ voucher\ benefits\ for\ the\ whole\ team|darts\ voucher\ benefit\ for\ everybody|darts\ voucher\ benefits\ for\ everybody|paid\ darts\ voucher\ benefit|paid\ darts\ voucher\ benefits|darts\ voucher\ benefit\ reimbursement|darts\ voucher\ benefits\ reimbursement|darts\ voucher\ benefit\ for\ new\ staff|darts\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ darts\ voucher\ benefit|includes\ generous\ darts\ voucher\ benefit|darts\ voucher\ benefit\ for\ new\ employees|darts\ voucher\ benefits\ for\ new\ employees|darts\ voucher\ benefit\ for\ all|darts\ voucher\ benefits\ for\ all|darts\ voucher\ benefit\ for\ the\ staff|darts\ voucher\ benefits\ for\ the\ staff|darts\ voucher\ benefit\ for\ the\ employees|darts\ voucher\ benefits\ for\ the\ employees|darts\ voucher\ benefit\ for\ people|darts\ voucher\ benefits\ for\ people|darts\ voucher\ benefit\ for\ the\ office|darts\ voucher\ benefits\ for\ the\ office|offers\ darts\ voucher\ benefit|offers\ darts\ voucher\ benefits|darts\ voucher\ benefit\ at\ no\ cost|darts\ voucher\ benefits\ at\ no\ cost|darts\ voucher\ benefit\ annually|darts\ voucher\ benefits\ annually|darts\ voucher\ benefit\ yearly|darts\ voucher\ benefits\ yearly|darts\ voucher\ benefit\ for\ staff\ members|darts\ voucher\ benefits\ for\ staff\ members|darts\ voucher\ benefit\ of\ \$75|darts\ voucher\ benefit\ of\ \$150|darts\ voucher\ benefit\ of\ \$1000|yearly\ darts\ voucher\ benefit|yearly\ darts\ voucher\ benefits|we\ offer\ a\ darts\ voucher\ benefit|we\ offer\ darts\ voucher\ benefit|darts\ voucher\ benefit\ applies|darts\ voucher\ benefits\ apply|darts\ voucher\ benefit\ eligibility|darts\ voucher\ benefits\ eligibility|darts\ voucher\ benefit\ for\ freelancers|darts\ voucher\ benefits\ for\ freelancers|darts\ voucher\ benefit\ for\ gig\ workers|darts\ voucher\ benefit\ for\ shift\ workers|darts\ voucher\ benefit\ for\ night\ staff|darts\ voucher\ benefit\ for\ weekend\ staff|darts\ voucher\ benefit\ for\ hourly\ staff|darts\ voucher\ benefit\ for\ managers|darts\ voucher\ benefit\ for\ directors|darts\ voucher\ benefit\ for\ drivers|darts\ voucher\ benefit\ for\ nurses|darts\ voucher\ benefit\ for\ trainees|darts\ voucher\ benefit\ for\ part\-time\ workers|darts\ voucher\ benefits\ for\ part\-time\ workers|darts\ voucher\ benefit\ for\ full\-time\ workers|darts\ voucher\ benefits\ for\ full\-time\ workers|darts\ voucher\ benefit\ for\ our\ contractors|darts\ voucher\ benefits\ for\ our\ contractors|darts\ voucher\ benefit\ of\ \$250|darts\ voucher\ benefit\ of\ \$300|darts\ voucher\ benefit\ worth\ \$100|darts\ voucher\ benefit\ worth\ \$500|darts\ voucher\ benefit\ up\ to\ \$100|darts\ voucher\ benefits\ up\ to\ \$100|darts\ voucher\ benefit\ \(monthly\)|darts\ voucher\ benefits\ \(monthly\)|darts\ voucher\ benefit\ \(remote\)|darts\ voucher\ benefit\ \(for\ employees\)|darts\ voucher\ benefit\ subsidy|darts\ voucher\ benefit\ discount|darts\ voucher\ benefit\ voucher|subsidized\ darts\ voucher\ benefit|subsidized\ darts\ voucher\ benefits|company\ darts\ voucher\ benefit|company\ darts\ voucher\ benefits|darts\ voucher\ benefit\ –\ program|darts\ voucher\ benefit\ –\ included|darts\ voucher\ benefit!!|darts\ voucher\ benefits!!|darts\ voucher\ benefit!\?|darts\ voucher\ benefit\ for\ students|darts\ voucher\ benefits\ for\ students|darts\ voucher\ benefit\ for\ learners|darts\ voucher\ benefits\ for\ learners|darts\ voucher\ benefit\ for\ pupils|darts\ voucher\ benefit\ for\ teachers|darts\ voucher\ benefit\ for\ parents|darts\ voucher\ benefit\ for\ graduates|darts\ voucher\ benefit\ for\ alumni|darts\ voucher\ benefit\ for\ a\ student|student\ darts\ voucher\ benefit|student\ darts\ voucher\ benefits|darts\ voucher\ benefit\ credit|darts\ voucher\ benefits\ credit|darts\ voucher\ benefit\ credits|darts\ voucher\ benefit\ worth\ \$250|darts\ voucher\ benefits\ worth\ \$250|darts\ voucher\ benefit\ worth\ \$50|darts\ voucher\ benefit\ worth\ \$200|darts\ voucher\ benefit\ worth\ \$75|darts\ voucher\ benefit\ worth\ \$150|darts\ voucher\ benefit\ of\ \$500|darts\ voucher\ benefits\ of\ \$500|darts\ voucher\ benefit\ up\ to\ \$250|darts\ voucher\ benefits\ up\ to\ \$250|darts\ voucher\ benefit\ allowance|darts\ voucher\ benefits\ allowance|darts\ voucher\ benefit\ cashback|darts\ voucher\ benefit\ rebate|darts\ voucher\ benefit\ refund|darts\ voucher\ benefit\-programs|darts\ voucher\ benefits\-programs|darts\ voucher\ benefit\-plans|darts\ voucher\ benefit\-packages|darts\ voucher\ benefit–program|darts\ voucher\ benefit–programs|darts\ voucher\ benefit–plan|darts\ voucher\ benefit–plans|darts\ voucher\ benefit–package|darts\ voucher\ benefit–packages|darts\ voucher\ benefits–program|darts\ voucher\ benefits–programs|darts\ voucher\ benefit—program|darts\ voucher\ benefit—programs|darts\ voucher\ benefit—plan|darts\ voucher\ benefit—package|darts\ voucher\ benefit\ \(staff\)|darts\ voucher\ benefits\ \(staff\)|darts\ voucher\ benefit\ \(employees\)|darts\ voucher\ benefit\ \(team\)|darts\ voucher\ benefit\ \(all\ staff\)|darts\ voucher\ benefit\ \(everyone\)|darts\ voucher\ benefit\ \(for\ staff\)|no\ darts\ voucher\ benefit|no\ darts\ voucher\ benefits|darts\ voucher\ benefit\ policy|darts\ voucher\ benefits\ policy|darts\ voucher\ benefit\ policies|darts\ voucher\ benefits–plan|darts\ voucher\ benefits–plans|darts\ voucher\ benefits–package|darts\ voucher\ benefits–packages|darts\ voucher\ benefits—program|darts\ voucher\ benefits—programs|darts\ voucher\ benefits—plan|darts\ voucher\ benefits—plans|darts\ voucher\ benefits—package|darts\ voucher\ benefits—packages|darts\ voucher\ benefit—plans|darts\ voucher\ benefit—packages|darts\ voucher\ benefit\-perk|darts\ voucher\ benefit\-perks|darts\ voucher\ benefits\-perk|darts\ voucher\ benefit\-scheme|darts\ voucher\ benefit\-schemes|darts\ voucher\ benefit\-option|darts\ voucher\ benefit\-options|darts\ voucher\ benefit\-policy|darts\ voucher\ benefit\-policies|darts\ voucher\ benefit\-entitlement|darts\ voucher\ benefit\-reimbursement|darts\ voucher\ benefit\-stipend|darts\ voucher\ benefit\-allowance|a\ darts\ voucher\ benefit\ plan|a\ darts\ voucher\ benefit\ plans|a\ darts\ voucher\ benefit\ package|a\ darts\ voucher\ benefit\ packages|a\ darts\ voucher\ benefits\ plan|a\ darts\ voucher\ benefits\ package|a\ darts\ voucher\ benefit\ perk|a\ darts\ voucher\ benefit\ scheme|a\ darts\ voucher\ benefit\ policy|the\ darts\ voucher\ benefit\ plan|the\ darts\ voucher\ benefit\ package|the\ darts\ voucher\ benefits\ plan|the\ darts\ voucher\ benefits\ package|the\ darts\ voucher\ benefit\ perk|the\ darts\ voucher\ benefit\ scheme|darts\ voucher\ benefit\ today|darts\ voucher\ benefits\ today|darts\ voucher\ benefit\ now|darts\ voucher\ benefits\ now|darts\ voucher\ benefit\ plan\ today|darts\ voucher\ benefit\ program\ today|darts\ voucher\ benefit\ of\ \$400|darts\ voucher\ benefits\ of\ \$400|darts\ voucher\ benefit\ worth\ \$400|darts\ voucher\ benefits\ worth\ \$400|darts\ voucher\ benefit\ up\ to\ \$400|darts\ voucher\ benefits\ up\ to\ \$400|darts\ voucher\ benefit\ of\ \$600|darts\ voucher\ benefits\ of\ \$600|darts\ voucher\ benefit\ worth\ \$600|darts\ voucher\ benefits\ worth\ \$600|darts\ voucher\ benefit\ up\ to\ \$600|darts\ voucher\ benefits\ up\ to\ \$600|darts\ voucher\ benefit\ of\ \$800|darts\ voucher\ benefits\ of\ \$800|darts\ voucher\ benefit\ worth\ \$800|darts\ voucher\ benefits\ worth\ \$800|darts\ voucher\ benefit\ up\ to\ \$800|darts\ voucher\ benefits\ up\ to\ \$800|darts\ voucher\ benefit\ for\ dads|darts\ voucher\ benefits\ for\ dads|darts\ voucher\ benefit\ for\ fathers|darts\ voucher\ benefits\ for\ fathers|darts\ voucher\ benefits\ for\ parents|darts\ voucher\ benefit\ for\ crew|darts\ voucher\ benefits\ for\ crew|darts\ voucher\ benefit\ for\ aides|darts\ voucher\ benefits\ for\ aides|darts\ voucher\ benefit\ for\ temps|darts\ voucher\ benefits\ for\ temps|darts\ voucher\ benefit\ for\ helpers|darts\ voucher\ benefits\ for\ helpers|darts\ voucher\ benefit\ for\ apprentices|darts\ voucher\ benefits\ for\ apprentices|darts\ voucher\ benefit\ for\ applicants|darts\ voucher\ benefits\ for\ applicants|darts\ voucher\ benefit\ for\ candidates|darts\ voucher\ benefits\ for\ candidates|darts\ voucher\ benefit\ for\ executives|darts\ voucher\ benefits\ for\ executives|darts\ voucher\ benefit\ bonus|darts\ voucher\ benefits\ bonus|darts\ voucher\ benefit\ grant|darts\ voucher\ benefits\ grant|darts\ voucher\ benefit\ points|darts\ voucher\ benefits\ points|darts\ voucher\ benefit\ reward|darts\ voucher\ benefits\ reward|darts\ voucher\ benefit\ coverage|darts\ voucher\ benefits\ coverage|darts\ voucher\ benefit\ fund|darts\ voucher\ benefits\ fund|darts\ voucher\ benefit\ support|darts\ voucher\ benefits\ support|additional\ darts\ voucher\ benefit|additional\ darts\ voucher\ benefits|extra\ darts\ voucher\ benefit|extra\ darts\ voucher\ benefits|darts\ voucher\ benefit\ \$400|darts\ voucher\ benefits\ \$400|darts\ voucher\ benefit\ \$600|darts\ voucher\ benefits\ \$600|darts\ voucher\ benefit\ \$800|darts\ voucher\ benefits\ \$800|darts\ voucher\ benefit\ \$900|darts\ voucher\ benefits\ \$900|darts\ voucher\ benefit\ of\ \$900|darts\ voucher\ benefits\ of\ \$900|darts\ voucher\ benefit\ worth\ \$900|darts\ voucher\ benefits\ worth\ \$900|darts\ voucher\ benefit\ up\ to\ \$900|darts\ voucher\ benefits\ up\ to\ \$900|darts\ voucher\ benefit\ for\ moms|darts\ voucher\ benefits\ for\ moms|darts\ voucher\ benefit\ for\ mothers|darts\ voucher\ benefits\ for\ mothers|darts\ voucher\ benefit\ for\ kids|darts\ voucher\ benefits\ for\ kids|darts\ voucher\ benefit\ for\ children|darts\ voucher\ benefits\ for\ children|darts\ voucher\ benefit\ for\ seniors|darts\ voucher\ benefits\ for\ seniors|darts\ voucher\ benefit\ for\ retirees|darts\ voucher\ benefits\ for\ retirees|darts\ voucher\ benefit\ for\ veterans|darts\ voucher\ benefits\ for\ veterans|darts\ voucher\ benefit\ for\ spouses|darts\ voucher\ benefits\ for\ spouses|darts\ voucher\ benefit\ for\ partners|darts\ voucher\ benefits\ for\ partners|darts\ voucher\ benefit\ for\ families|darts\ voucher\ benefits\ for\ families|darts\ voucher\ benefit\ for\ dependents|darts\ voucher\ benefits\ for\ dependents|darts\ voucher\ benefit\ card|darts\ voucher\ benefits\ card|darts\ voucher\ benefit\ pass|darts\ voucher\ benefits\ pass|darts\ voucher\ benefit\ access|darts\ voucher\ benefits\ access|darts\ voucher\ benefit\ entry|darts\ voucher\ benefits\ entry|darts\ voucher\ benefit\ \$1000|darts\ voucher\ benefits\ \$1000|darts\ voucher\ benefit\ worth\ \$1000|darts\ voucher\ benefits\ worth\ \$1000|darts\ voucher\ benefit\ up\ to\ \$1000|darts\ voucher\ benefits\ up\ to\ \$1000|darts\ voucher\ benefit\ \$125|darts\ voucher\ benefits\ \$125|darts\ voucher\ benefit\ \$175|darts\ voucher\ benefits\ \$175|darts\ voucher\ benefit\ for\ grandparents|darts\ voucher\ benefits\ for\ grandparents|darts\ voucher\ benefit\ for\ toddlers|darts\ voucher\ benefits\ for\ toddlers|darts\ voucher\ benefit\ for\ infants|darts\ voucher\ benefits\ for\ infants|darts\ voucher\ benefit\ for\ babies|darts\ voucher\ benefits\ for\ babies|darts\ voucher\ benefit\ for\ teens|darts\ voucher\ benefits\ for\ teens|darts\ voucher\ benefit\ for\ teenagers|darts\ voucher\ benefits\ for\ teenagers|darts\ voucher\ benefit\ for\ adults|darts\ voucher\ benefits\ for\ adults|darts\ voucher\ benefit\ for\ women|darts\ voucher\ benefits\ for\ women|darts\ voucher\ benefit\ for\ men|darts\ voucher\ benefits\ for\ men|darts\ voucher\ benefit\ for\ girls|darts\ voucher\ benefits\ for\ girls|darts\ voucher\ benefit\ for\ boys|darts\ voucher\ benefits\ for\ boys|darts\ voucher\ benefit\ ticket|darts\ voucher\ benefits\ ticket|darts\ voucher\ benefits\ voucher|darts\ voucher\ benefit\ membership|darts\ voucher\ benefits\ membership|darts\ voucher\ benefit\ subscription|darts\ voucher\ benefits\ subscription|darts\ voucher\ benefit\ \$1500|darts\ voucher\ benefits\ \$1500|darts\ voucher\ benefit\ worth\ \$1500|darts\ voucher\ benefits\ worth\ \$1500|darts\ voucher\ benefit\ up\ to\ \$1500|darts\ voucher\ benefits\ up\ to\ \$1500|darts\ voucher\ benefit\ \$225|darts\ voucher\ benefits\ \$225|darts\ voucher\ benefit\ \$275|darts\ voucher\ benefits\ \$275|darts\ voucher\ benefit\ is\ included|darts\ voucher\ benefits\ are\ included|darts\ voucher\ benefit\ is\ provided|darts\ voucher\ benefits\ are\ provided|darts\ voucher\ benefit\ \-\ included|darts\ voucher\ benefits\ \-\ included|darts\ voucher\ benefit\ \-\ provided|darts\ voucher\ benefits\ \-\ provided|a\ monthly\ darts\ voucher\ benefit|a\ monthly\ darts\ voucher\ benefits|the\ monthly\ darts\ voucher\ benefit|darts\ voucher\ benefit\ per\ month|darts\ voucher\ benefits\ per\ month|darts\ voucher\ benefit\ per\ year|darts\ voucher\ benefits\ per\ year|darts\ voucher\ benefit\ \(worth\ \$100\)|darts\ voucher\ benefits\ \(worth\ \$100\)|darts\ voucher\ benefit\ \&\ more|darts\ voucher\ benefits\ \&\ more|darts\ voucher\ benefit\ from\ day\ one|darts\ voucher\ benefits\ from\ day\ one|darts\ voucher\ benefit\ for\ every\ employee|darts\ voucher\ benefits\ for\ every\ employee|darts\ voucher\ benefit\ for\ each\ employee|darts\ voucher\ benefits\ for\ each\ employee|darts\ voucher\ benefit\ for\ every\ worker|darts\ voucher\ benefits\ for\ every\ worker|darts\ voucher\ benefit\ for\ each\ worker|darts\ voucher\ benefits\ for\ each\ worker|darts\ voucher\ benefit\ for\ employee|darts\ voucher\ benefits\ for\ employee|darts\ voucher\ benefit\ for\ worker|darts\ voucher\ benefits\ for\ worker|darts\ voucher\ benefit\ for\ all\ the\ staff|darts\ voucher\ benefits\ for\ all\ the\ staff|darts\ voucher\ benefit\ for\ all\ the\ employees|darts\ voucher\ benefits\ for\ all\ the\ employees|darts\ voucher\ benefit\ perks|darts\ voucher\ benefits\ perks|darts\ voucher\ benefit\ weekly|darts\ voucher\ benefits\ weekly|darts\ voucher\ benefit\ \$700|darts\ voucher\ benefits\ \$700|darts\ voucher\ benefit\ \$500|darts\ voucher\ benefits\ \$500|darts\ voucher\ benefit\ worth\ \$950|darts\ voucher\ benefits\ worth\ \$950|darts\ voucher\ benefit\ worth\ \$700|darts\ voucher\ benefits\ worth\ \$700|darts\ voucher\ benefit\ up\ to\ \$700|darts\ voucher\ benefits\ up\ to\ \$700|darts\ voucher\ benefit\ for\ sons|darts\ voucher\ benefits\ for\ sons|darts\ voucher\ benefit\ for\ daughters|darts\ voucher\ benefits\ for\ daughters|darts\ voucher\ benefit\ for\ siblings|darts\ voucher\ benefits\ for\ siblings|darts\ voucher\ benefit\ for\ brothers|darts\ voucher\ benefits\ for\ brothers|darts\ voucher\ benefit\ for\ sisters|darts\ voucher\ benefits\ for\ sisters|darts\ voucher\ benefit\ for\ husbands|darts\ voucher\ benefits\ for\ husbands|darts\ voucher\ benefit\ for\ wives|darts\ voucher\ benefits\ for\ wives|darts\ voucher\ benefit\ for\ grandchildren|darts\ voucher\ benefits\ for\ grandchildren|darts\ voucher\ benefit\ for\ nieces|darts\ voucher\ benefits\ for\ nieces|darts\ voucher\ benefit\ for\ nephews|darts\ voucher\ benefits\ for\ nephews|darts\ voucher\ benefit\ for\ uncles|darts\ voucher\ benefits\ for\ uncles|darts\ voucher\ benefit\ for\ aunts|darts\ voucher\ benefits\ for\ aunts|darts\ voucher\ benefit\ for\ cousins|darts\ voucher\ benefits\ for\ cousins|darts\ voucher\ benefit\ wallet|darts\ voucher\ benefits\ wallet|darts\ voucher\ benefit\ gift|darts\ voucher\ benefits\ gift|darts\ voucher\ benefit\ coupon|darts\ voucher\ benefits\ coupon|darts\ voucher\ benefit\ deal|darts\ voucher\ benefits\ deal|darts\ voucher\ benefit\ credit\ card|darts\ voucher\ benefits\ credit\ card|darts\ voucher\ benefit\ gift\ card|darts\ voucher\ benefits\ gift\ card|darts\ voucher\ benefit\ \$2000|darts\ voucher\ benefits\ \$2000|darts\ voucher\ benefit\ worth\ \$2000|darts\ voucher\ benefits\ worth\ \$2000|darts\ voucher\ benefit\ up\ to\ \$2000|darts\ voucher\ benefits\ up\ to\ \$2000|darts\ voucher\ benefit\ \$325|darts\ voucher\ benefits\ \$325|darts\ voucher\ benefit\ \$375|darts\ voucher\ benefits\ \$375|darts\ voucher\ benefit…|darts\ voucher\ benefits…|darts\ voucher\ benefit\ …|darts\ voucher\ benefits\ …|darts\ voucher\ benefit\-|darts\ voucher\ benefits\-|darts\ voucher\ benefit\ \-|darts\ voucher\ benefits\ \-|darts\ voucher\ benefit–|darts\ voucher\ benefits–|darts\ voucher\ benefit—|darts\ voucher\ benefits—|darts\ voucher\ benefit\ wallet\ for\ employees|darts\ voucher\ benefits\ wallet\ for\ employees|darts\ voucher\ benefit\ wallet\ for\ staff|darts\ voucher\ benefits\ wallet\ for\ staff|darts\ voucher\ benefit\ for\ in\-laws|darts\ voucher\ benefits\ for\ in\-laws|darts\ voucher\ benefit\ for\ stepchildren|darts\ voucher\ benefits\ for\ stepchildren|darts\ voucher\ benefit\ for\ stepkids|darts\ voucher\ benefits\ for\ stepkids|darts\ voucher\ benefit\ for\ foster\ children|darts\ voucher\ benefits\ for\ foster\ children|darts\ voucher\ benefit\ for\ adopted\ children|darts\ voucher\ benefits\ for\ adopted\ children|darts\ voucher\ benefit\ for\ godchildren|darts\ voucher\ benefits\ for\ godchildren|darts\ voucher\ benefit\ for\ grandsons|darts\ voucher\ benefits\ for\ grandsons|darts\ voucher\ benefit\ for\ granddaughters|darts\ voucher\ benefits\ for\ granddaughters|darts\ voucher\ benefit\ for\ great\-grandchildren|darts\ voucher\ benefits\ for\ great\-grandchildren|darts\ voucher\ benefit\ for\ parents\-in\-law|darts\ voucher\ benefits\ for\ parents\-in\-law|darts\ voucher\ benefit\ for\ mothers\-in\-law|darts\ voucher\ benefits\ for\ mothers\-in\-law|darts\ voucher\ benefit\ for\ fathers\-in\-law|darts\ voucher\ benefits\ for\ fathers\-in\-law|darts\ voucher\ benefit\ for\ sisters\-in\-law|darts\ voucher\ benefits\ for\ sisters\-in\-law|darts\ voucher\ benefit\ for\ brothers\-in\-law|darts\ voucher\ benefits\ for\ brothers\-in\-law|darts\ voucher\ benefit\ check|darts\ voucher\ benefits\ check|darts\ voucher\ benefit\ payout|darts\ voucher\ benefits\ payout|darts\ voucher\ benefit\ app|darts\ voucher\ benefits\ app|darts\ voucher\ benefit\ portal|darts\ voucher\ benefits\ portal|darts\ voucher\ benefit\ account|darts\ voucher\ benefits\ account|darts\ voucher\ benefit\ balance|darts\ voucher\ benefits\ balance|darts\ voucher\ benefit\ \$2500|darts\ voucher\ benefits\ \$2500|darts\ voucher\ benefit\ worth\ \$2500|darts\ voucher\ benefits\ worth\ \$2500|darts\ voucher\ benefit\ up\ to\ \$2500|darts\ voucher\ benefits\ up\ to\ \$2500|darts\ voucher\ benefit\ \$100|darts\ voucher\ benefits\ \$100|darts\ voucher\ benefit\ \$425|darts\ voucher\ benefits\ \$425|darts\ voucher\ benefit\ \$475|darts\ voucher\ benefits\ \$475|darts\ voucher\ benefit\ each\ month|darts\ voucher\ benefits\ each\ month|darts\ voucher\ benefit\ every\ month|darts\ voucher\ benefits\ every\ month|darts\ voucher\ benefit\ each\ year|darts\ voucher\ benefits\ each\ year|darts\ voucher\ benefit\ every\ year|darts\ voucher\ benefits\ every\ year|darts\ voucher\ benefit\ each\ week|darts\ voucher\ benefits\ each\ week|darts\ voucher\ benefit\ every\ week|darts\ voucher\ benefits\ every\ week|darts\ voucher\ benefit\ each\ day|darts\ voucher\ benefits\ each\ day|darts\ voucher\ benefit\ every\ day|darts\ voucher\ benefits\ every\ day|darts\ voucher\ benefit\ per\ week|darts\ voucher\ benefits\ per\ week|darts\ voucher\ benefit\ per\ day|darts\ voucher\ benefits\ per\ day|darts\ voucher\ benefit;|darts\ voucher\ benefits;|darts\ voucher\ benefit,|darts\ voucher\ benefits,|darts\ voucher\ benefit\ check\ for\ employees|darts\ voucher\ benefits\ check\ for\ employees|darts\ voucher\ benefit\ account\ for\ staff|darts\ voucher\ benefits\ account\ for\ staff|free\ darts\ voucher\ benefits\ for\ all\ staff|free\ darts\ voucher\ benefit\ for\ all\ employees|free\ darts\ voucher\ benefits\ for\ all\ employees|free\ darts\ voucher\ benefits\ for\ team|free\ darts\ voucher\ benefit\ for\ volunteers|free\ darts\ voucher\ benefits\ for\ volunteers|free\ darts\ voucher\ benefit\ for\ workers|free\ darts\ voucher\ benefits\ for\ workers|free\ darts\ voucher\ benefit\ for\ everyone|free\ darts\ voucher\ benefits\ for\ everyone|free\ darts\ voucher\ benefit\ for\ team\ members|free\ darts\ voucher\ benefits\ for\ team\ members|free\ darts\ voucher\ benefit\ for\ colleagues|free\ darts\ voucher\ benefits\ for\ colleagues|includes\ darts\ voucher\ benefit\ for\ staff|includes\ darts\ voucher\ benefits\ for\ staff|includes\ darts\ voucher\ benefit\ for\ employees|includes\ darts\ voucher\ benefits\ for\ employees|includes\ darts\ voucher\ benefit\ for\ all\ staff|includes\ darts\ voucher\ benefits\ for\ all\ staff|includes\ darts\ voucher\ benefit\ for\ all\ employees|includes\ darts\ voucher\ benefits\ for\ all\ employees|includes\ darts\ voucher\ benefit\ for\ team|includes\ darts\ voucher\ benefits\ for\ team|includes\ darts\ voucher\ benefit\ for\ volunteers|includes\ darts\ voucher\ benefits\ for\ volunteers|includes\ darts\ voucher\ benefit\ for\ workers|includes\ darts\ voucher\ benefits\ for\ workers|includes\ darts\ voucher\ benefit\ for\ everyone|includes\ darts\ voucher\ benefits\ for\ everyone|includes\ darts\ voucher\ benefit\ for\ team\ members|includes\ darts\ voucher\ benefits\ for\ team\ members|includes\ darts\ voucher\ benefit\ for\ colleagues|includes\ darts\ voucher\ benefits\ for\ colleagues|with\ darts\ voucher\ benefit\ for\ staff|with\ darts\ voucher\ benefits\ for\ staff|with\ darts\ voucher\ benefit\ for\ employees|with\ darts\ voucher\ benefits\ for\ employees|with\ darts\ voucher\ benefit\ for\ all\ staff|with\ darts\ voucher\ benefits\ for\ all\ staff|with\ darts\ voucher\ benefit\ for\ all\ employees|with\ darts\ voucher\ benefits\ for\ all\ employees|with\ darts\ voucher\ benefit\ for\ team|with\ darts\ voucher\ benefits\ for\ team|with\ darts\ voucher\ benefit\ for\ volunteers|with\ darts\ voucher\ benefits\ for\ volunteers|with\ darts\ voucher\ benefit\ for\ workers|with\ darts\ voucher\ benefits\ for\ workers|with\ darts\ voucher\ benefit\ for\ everyone|with\ darts\ voucher\ benefits\ for\ everyone|with\ darts\ voucher\ benefit\ for\ team\ members|with\ darts\ voucher\ benefits\ for\ team\ members|with\ darts\ voucher\ benefit\ for\ colleagues|with\ darts\ voucher\ benefits\ for\ colleagues|our\ darts\ voucher\ benefits\ for\ employees|our\ darts\ voucher\ benefit\ for\ all\ staff|our\ darts\ voucher\ benefits\ for\ all\ staff|our\ darts\ voucher\ benefit\ for\ all\ employees|our\ darts\ voucher\ benefits\ for\ all\ employees|our\ darts\ voucher\ benefits\ for\ team|our\ darts\ voucher\ benefit\ for\ volunteers|our\ darts\ voucher\ benefits\ for\ volunteers|our\ darts\ voucher\ benefit\ for\ workers|our\ darts\ voucher\ benefits\ for\ workers|our\ darts\ voucher\ benefit\ for\ everyone|our\ darts\ voucher\ benefits\ for\ everyone|our\ darts\ voucher\ benefit\ for\ team\ members|our\ darts\ voucher\ benefits\ for\ team\ members|our\ darts\ voucher\ benefit\ for\ colleagues|our\ darts\ voucher\ benefits\ for\ colleagues|your\ darts\ voucher\ benefits\ for\ staff|your\ darts\ voucher\ benefit\ for\ employees|your\ darts\ voucher\ benefits\ for\ employees|your\ darts\ voucher\ benefit\ for\ all\ staff|your\ darts\ voucher\ benefits\ for\ all\ staff|your\ darts\ voucher\ benefit\ for\ all\ employees|your\ darts\ voucher\ benefits\ for\ all\ employees|your\ darts\ voucher\ benefit\ for\ team|your\ darts\ voucher\ benefits\ for\ team|your\ darts\ voucher\ benefit\ for\ volunteers|your\ darts\ voucher\ benefits\ for\ volunteers|your\ darts\ voucher\ benefit\ for\ workers|your\ darts\ voucher\ benefits\ for\ workers|your\ darts\ voucher\ benefit\ for\ everyone|your\ darts\ voucher\ benefits\ for\ everyone|your\ darts\ voucher\ benefit\ for\ team\ members|your\ darts\ voucher\ benefits\ for\ team\ members|your\ darts\ voucher\ benefit\ for\ colleagues|your\ darts\ voucher\ benefits\ for\ colleagues|darts\ voucher\ benefit\ for\ widows|darts\ voucher\ benefits\ for\ widows|darts\ voucher\ benefit\ for\ widowers|darts\ voucher\ benefits\ for\ widowers|darts\ voucher\ benefit\ for\ orphans|darts\ voucher\ benefits\ for\ orphans|darts\ voucher\ benefit\ for\ foster\ parents|darts\ voucher\ benefits\ for\ foster\ parents|darts\ voucher\ benefit\ for\ single\ parents|darts\ voucher\ benefits\ for\ single\ parents|darts\ voucher\ benefit\ for\ new\ parents|darts\ voucher\ benefits\ for\ new\ parents|darts\ voucher\ benefit\ for\ expecting\ mothers|darts\ voucher\ benefits\ for\ expecting\ mothers|darts\ voucher\ benefit\ for\ pregnant\ women|darts\ voucher\ benefits\ for\ pregnant\ women|darts\ voucher\ benefit\ helpline|darts\ voucher\ benefits\ helpline|darts\ voucher\ benefit\ hotline|darts\ voucher\ benefits\ hotline|darts\ voucher\ benefit\ center|darts\ voucher\ benefits\ center|darts\ voucher\ benefit\ centre|darts\ voucher\ benefits\ centre|darts\ voucher\ benefit\ office|darts\ voucher\ benefits\ office|darts\ voucher\ benefit\ desk|darts\ voucher\ benefits\ desk|darts\ voucher\ benefit\ line|darts\ voucher\ benefits\ line|darts\ voucher\ benefit\ \$3000|darts\ voucher\ benefits\ \$3000|darts\ voucher\ benefit\ worth\ \$3000|darts\ voucher\ benefits\ worth\ \$3000|darts\ voucher\ benefit\ up\ to\ \$3000|darts\ voucher\ benefits\ up\ to\ \$3000|darts\ voucher\ benefit\ \$525|darts\ voucher\ benefits\ \$525|darts\ voucher\ benefit\ \$575|darts\ voucher\ benefits\ \$575|darts\ voucher\ benefit\ twice\ a\ month|darts\ voucher\ benefits\ twice\ a\ month|darts\ voucher\ benefit\ twice\ a\ year|darts\ voucher\ benefits\ twice\ a\ year|darts\ voucher\ benefit\ once\ a\ month|darts\ voucher\ benefits\ once\ a\ month|darts\ voucher\ benefit\ once\ a\ year|darts\ voucher\ benefits\ once\ a\ year|darts\ voucher\ benefit\.\.|darts\ voucher\ benefits\.\.|free\ darts\-voucher\ benefit|free\ darts\-voucher\ benefits|includes\ darts\-voucher\ benefit|includes\ darts\-voucher\ benefits|with\ darts\-voucher\ benefit|with\ darts\-voucher\ benefits|our\ darts\-voucher\ benefit|our\ darts\-voucher\ benefits|your\ darts\-voucher\ benefit|your\ darts\-voucher\ benefits|a\ darts\-voucher\ benefits|the\ darts\-voucher\ benefit|monthly\ darts\-voucher\ benefit|monthly\ darts\-voucher\ benefits|annual\ darts\-voucher\ benefit|annual\ darts\-voucher\ benefits|generous\ darts\-voucher\ benefit|generous\ darts\-voucher\ benefits|paid\ darts\-voucher\ benefit|paid\ darts\-voucher\ benefits|darts\-voucher\ benefits\ for\ employees|darts\-voucher\ benefits\ for\ all\ staff|darts\-voucher\ benefits\ for\ all\ employees|darts\-voucher\ benefits\ for\ team|darts\-voucher\ benefit\ for\ volunteers|darts\-voucher\ benefits\ for\ volunteers|darts\-voucher\ benefit\ for\ workers|darts\-voucher\ benefits\ for\ workers|darts\-voucher\ benefit\ for\ everyone|darts\-voucher\ benefits\ for\ everyone|darts\-voucher\ benefit\ for\ team\ members|darts\-voucher\ benefits\ for\ team\ members|darts\-voucher\ benefit\ for\ colleagues|darts\-voucher\ benefits\ for\ colleagues|darts\-voucher\ benefit\ for\ contractors|darts\-voucher\ benefits\ for\ contractors|darts\-voucher\ benefit\ for\ interns|darts\-voucher\ benefits\ for\ interns|darts\-voucher\ benefit\ package|darts\-voucher\ benefits\ package|darts\-voucher\ benefit\ scheme|darts\-voucher\ benefits\ scheme|darts\-voucher\ benefit\ policy|darts\-voucher\ benefits\ policy|darts\-voucher\ benefit\ perk|darts\-voucher\ benefits\ perk|darts\-voucher\ benefit\ options|darts\-voucher\ benefits\ options|darts\ voucher\ benefit\ \$3500|darts\ voucher\ benefits\ \$3500|darts\ voucher\ benefit\ worth\ \$3500|darts\ voucher\ benefits\ worth\ \$3500|darts\ voucher\ benefit\ up\ to\ \$3500|darts\ voucher\ benefits\ up\ to\ \$3500|darts\ voucher\ benefit\ \$625|darts\ voucher\ benefits\ \$625|darts\ voucher\ benefit\ \$675|darts\ voucher\ benefits\ \$675|darts\ voucher\ benefit\ for\ stepparents|darts\ voucher\ benefits\ for\ stepparents|darts\ voucher\ benefit\ for\ stepmothers|darts\ voucher\ benefits\ for\ stepmothers|darts\ voucher\ benefit\ for\ stepfathers|darts\ voucher\ benefits\ for\ stepfathers|darts\ voucher\ benefit\ for\ godparents|darts\ voucher\ benefits\ for\ godparents|darts\ voucher\ benefit\ for\ godmothers|darts\ voucher\ benefits\ for\ godmothers|darts\ voucher\ benefit\ for\ godfathers|darts\ voucher\ benefits\ for\ godfathers|darts\ voucher\ benefit\ for\ boyfriends|darts\ voucher\ benefits\ for\ boyfriends|darts\ voucher\ benefit\ for\ girlfriends|darts\ voucher\ benefits\ for\ girlfriends|darts\ voucher\ benefit\ marketplace|darts\ voucher\ benefits\ marketplace|darts\ voucher\ benefit\ store|darts\ voucher\ benefits\ store|darts\ voucher\ benefit\ shop|darts\ voucher\ benefits\ shop|darts\ voucher\ benefit\ catalog|darts\ voucher\ benefits\ catalog|darts\ voucher\ benefit\ catalogue|darts\ voucher\ benefits\ catalogue|darts\ voucher\ benefit\ directory|darts\ voucher\ benefits\ directory|darts\ voucher\ benefit\ guide|darts\ voucher\ benefits\ guide|darts\ voucher\ benefit\ handbook|darts\ voucher\ benefits\ handbook|darts\ voucher\ benefit\ every\ other\ month|darts\ voucher\ benefits\ every\ other\ month|darts\ voucher\ benefit\ every\ other\ year|darts\ voucher\ benefits\ every\ other\ year|darts\ voucher\ benefit\ every\ other\ week|darts\ voucher\ benefits\ every\ other\ week|darts\ voucher\ benefit\ twice\ weekly|darts\ voucher\ benefits\ twice\ weekly|darts\ voucher\ benefit\ twice\ monthly|darts\ voucher\ benefits\ twice\ monthly|darts\ voucher\ benefit\ twice\ yearly|darts\ voucher\ benefits\ twice\ yearly|darts\ voucher\ benefit\ once\ weekly|darts\ voucher\ benefits\ once\ weekly|darts\ voucher\ benefits\.\.\.|"darts\ voucher\ benefit"|"darts\ voucher\ benefits"|'darts\ voucher\ benefit'|'darts\ voucher\ benefits'|“darts\ voucher\ benefit”|“darts\ voucher\ benefits”|‘darts\ voucher\ benefit’|‘darts\ voucher\ benefits’|\[darts\ voucher\ benefit\]|\[darts\ voucher\ benefits\]|\{darts\ voucher\ benefit\}|\{darts\ voucher\ benefits\}|«darts\ voucher\ benefit»|«darts\ voucher\ benefits»|\(darts\ voucher\ benefit|\(darts\ voucher\ benefits|\[darts\ voucher\ benefit|\[darts\ voucher\ benefits|darts​\ voucher\ benefit|darts​\ voucher\ benefits|darts\ voucher\ bene​fit|darts\ voucher\ bene​fits|darts‌\ voucher\ benefit|darts‌\ voucher\ benefits|darts\ voucher\ bene‌fit|darts\ voucher\ bene‌fits|darts‍\ voucher\ benefit|darts‍\ voucher\ benefits|darts\ voucher\ bene‍fit|darts\ voucher\ bene‍fits|darts­\ voucher\ benefit|darts­\ voucher\ benefits|darts\ voucher\ bene­fit|darts\ voucher\ bene­fits|darts⁠\ voucher\ benefit|darts⁠\ voucher\ benefits|darts\ voucher\ bene⁠fit|darts\ voucher\ bene⁠fits|darts﻿\ voucher\ benefit|darts﻿\ voucher\ benefits|darts\ voucher\ bene﻿fit|darts\ voucher\ bene﻿fits|darts\ voucher\ benefit\ \&\ perks|darts\ voucher\ benefits\ \&\ perks|darts\ voucher\ benefit\ \+\ perks|darts\ voucher\ benefits\ \+\ perks|darts\ voucher\ benefit\ \&\ benefits|darts\ voucher\ benefits\ \&\ benefits|darts\ voucher\ benefit\ \+\ benefits|darts\ voucher\ benefits\ \+\ benefits|darts\ voucher\ benefit\ \&\ extras|darts\ voucher\ benefits\ \&\ extras|darts\ voucher\ benefit\ \+\ extras|darts\ voucher\ benefits\ \+\ extras|plus\ darts\ voucher\ benefit|plus\ darts\ voucher\ benefits|plus\ darts\ voucher\ benefit\ program|plus\ darts\ voucher\ benefits\ program|also\ darts\ voucher\ benefit|also\ darts\ voucher\ benefits|also\ darts\ voucher\ benefit\ program|also\ darts\ voucher\ benefits\ program|our\ darts\ voucher\ benefit\ scheme|our\ darts\ voucher\ benefits\ scheme|our\ darts\ voucher\ benefit\ perk|our\ darts\ voucher\ benefits\ perk|your\ darts\ voucher\ benefits\ program|your\ darts\ voucher\ benefits\ plan|your\ darts\ voucher\ benefit\ package|your\ darts\ voucher\ benefits\ package|your\ darts\ voucher\ benefit\ scheme|your\ darts\ voucher\ benefits\ scheme|your\ darts\ voucher\ benefit\ perk|your\ darts\ voucher\ benefits\ perk|the\ darts\ voucher\ benefits\ program|the\ darts\ voucher\ benefits\ scheme|the\ darts\ voucher\ benefits\ perk|a\ darts\ voucher\ benefits\ scheme|a\ darts\ voucher\ benefits\ perk|free\ darts\ voucher\ benefit\ package|free\ darts\ voucher\ benefits\ package|free\ darts\ voucher\ benefit\ scheme|free\ darts\ voucher\ benefits\ scheme|free\ darts\ voucher\ benefit\ perk|free\ darts\ voucher\ benefits\ perk|staff\ darts\ voucher\ benefits\ program|staff\ darts\ voucher\ benefit\ plan|staff\ darts\ voucher\ benefits\ plan|staff\ darts\ voucher\ benefit\ package|staff\ darts\ voucher\ benefits\ package|staff\ darts\ voucher\ benefit\ scheme|staff\ darts\ voucher\ benefits\ scheme|staff\ darts\ voucher\ benefit\ perk|staff\ darts\ voucher\ benefits\ perk|employee\ darts\ voucher\ benefits\ plan|employee\ darts\ voucher\ benefit\ package|employee\ darts\ voucher\ benefits\ package|employee\ darts\ voucher\ benefit\ scheme|employee\ darts\ voucher\ benefits\ scheme|employee\ darts\ voucher\ benefit\ perk|employee\ darts\ voucher\ benefits\ perk|monthly\ darts\ voucher\ benefit\ scheme|monthly\ darts\ voucher\ benefits\ scheme|monthly\ darts\ voucher\ benefit\ perk|monthly\ darts\ voucher\ benefits\ perk|annual\ darts\ voucher\ benefits\ program|annual\ darts\ voucher\ benefits\ plan|annual\ darts\ voucher\ benefits\ package|annual\ darts\ voucher\ benefit\ scheme|annual\ darts\ voucher\ benefits\ scheme|annual\ darts\ voucher\ benefit\ perk|annual\ darts\ voucher\ benefits\ perk|generous\ darts\ voucher\ benefits\ plan|generous\ darts\ voucher\ benefits\ package|generous\ darts\ voucher\ benefit\ scheme|generous\ darts\ voucher\ benefits\ scheme|generous\ darts\ voucher\ benefit\ perk|generous\ darts\ voucher\ benefits\ perk|paid\ darts\ voucher\ benefit\ program|paid\ darts\ voucher\ benefits\ program|paid\ darts\ voucher\ benefit\ plan|paid\ darts\ voucher\ benefits\ plan|paid\ darts\ voucher\ benefit\ package|paid\ darts\ voucher\ benefits\ package|paid\ darts\ voucher\ benefit\ scheme|paid\ darts\ voucher\ benefits\ scheme|paid\ darts\ voucher\ benefit\ perk|paid\ darts\ voucher\ benefits\ perk|includes\ darts\ voucher\ benefits\ program|includes\ darts\ voucher\ benefit\ plan|includes\ darts\ voucher\ benefits\ plan|includes\ darts\ voucher\ benefit\ package|includes\ darts\ voucher\ benefits\ package|includes\ darts\ voucher\ benefit\ scheme|includes\ darts\ voucher\ benefits\ scheme|includes\ darts\ voucher\ benefit\ perk|includes\ darts\ voucher\ benefits\ perk|with\ darts\ voucher\ benefit\ program|with\ darts\ voucher\ benefits\ program|with\ darts\ voucher\ benefit\ plan|with\ darts\ voucher\ benefits\ plan|with\ darts\ voucher\ benefit\ package|with\ darts\ voucher\ benefits\ package|with\ darts\ voucher\ benefit\ scheme|with\ darts\ voucher\ benefits\ scheme|with\ darts\ voucher\ benefit\ perk|with\ darts\ voucher\ benefits\ perk|darts\ voucher\ benefit\ for\ fiances|darts\ voucher\ benefits\ for\ fiances|darts\ voucher\ benefit\ for\ fiancees|darts\ voucher\ benefits\ for\ fiancees|darts\ voucher\ benefit\ for\ roommates|darts\ voucher\ benefits\ for\ roommates|darts\ voucher\ benefit\ for\ housemates|darts\ voucher\ benefits\ for\ housemates|darts\ voucher\ benefit\ for\ neighbors|darts\ voucher\ benefits\ for\ neighbors|darts\ voucher\ benefit\ for\ neighbours|darts\ voucher\ benefits\ for\ neighbours|darts\ voucher\ benefit\ for\ guests|darts\ voucher\ benefits\ for\ guests|darts\ voucher\ benefit\ for\ visitors|darts\ voucher\ benefits\ for\ visitors|darts\ voucher\ benefit\ lounge|darts\ voucher\ benefits\ lounge|darts\ voucher\ benefit\ room|darts\ voucher\ benefits\ room|darts\ voucher\ benefit\ space|darts\ voucher\ benefits\ space|darts\ voucher\ benefit\ area|darts\ voucher\ benefits\ area|darts\ voucher\ benefit\ zone|darts\ voucher\ benefits\ zone|darts\ voucher\ benefit\ corner|darts\ voucher\ benefits\ corner|darts\ voucher\ benefit\ hub|darts\ voucher\ benefits\ hub|darts\ voucher\ benefit\ club|darts\ voucher\ benefits\ club|darts\ voucher\ benefit\ \$4000|darts\ voucher\ benefits\ \$4000|darts\ voucher\ benefit\ worth\ \$4000|darts\ voucher\ benefits\ worth\ \$4000|darts\ voucher\ benefit\ up\ to\ \$4000|darts\ voucher\ benefits\ up\ to\ \$4000|darts\ voucher\ benefit\ \$725|darts\ voucher\ benefits\ \$725|darts\ voucher\ benefit\ \$775|darts\ voucher\ benefits\ \$775|darts\ voucher\ benefit\ every\ fortnight|darts\ voucher\ benefits\ every\ fortnight|darts\ voucher\ benefit\ fortnightly|darts\ voucher\ benefits\ fortnightly|darts\ voucher\ benefit\ biweekly|darts\ voucher\ benefits\ biweekly|darts\ voucher\ benefit\ every\ two\ weeks|darts\ voucher\ benefits\ every\ two\ weeks|darts\ voucher\ benefit\ every\ two\ months|darts\ voucher\ benefits\ every\ two\ months|darts\ voucher\ benefit\~|darts\ voucher\ benefits\~|darts\ voucher\ benefit\*|darts\ voucher\ benefits\*|darts\ voucher\ benefit\ for\ landlords|darts\ voucher\ benefits\ for\ landlords|darts\ voucher\ benefit\ for\ landladies|darts\ voucher\ benefits\ for\ landladies|darts\ voucher\ benefit\ for\ tenants|darts\ voucher\ benefits\ for\ tenants|darts\ voucher\ benefit\ for\ renters|darts\ voucher\ benefits\ for\ renters|darts\ voucher\ benefit\ for\ homeowners|darts\ voucher\ benefits\ for\ homeowners|darts\ voucher\ benefit\ for\ residents|darts\ voucher\ benefits\ for\ residents|darts\ voucher\ benefit\ for\ occupants|darts\ voucher\ benefits\ for\ occupants|darts\ voucher\ benefit\ for\ dwellers|darts\ voucher\ benefits\ for\ dwellers|darts\ voucher\ benefit\ for\ lodgers|darts\ voucher\ benefits\ for\ lodgers|darts\ voucher\ benefit\ for\ boarders|darts\ voucher\ benefits\ for\ boarders|darts\ voucher\ benefit\ arena|darts\ voucher\ benefits\ arena|darts\ voucher\ benefit\ stadium|darts\ voucher\ benefits\ stadium|darts\ voucher\ benefit\ venue|darts\ voucher\ benefits\ venue|darts\ voucher\ benefit\ campus|darts\ voucher\ benefits\ campus|darts\ voucher\ benefit\ facility|darts\ voucher\ benefits\ facility|darts\ voucher\ benefit\ complex|darts\ voucher\ benefits\ complex|darts\ voucher\ benefit\ pavilion|darts\ voucher\ benefits\ pavilion|darts\ voucher\ benefit\ terrace|darts\ voucher\ benefits\ terrace|darts\ voucher\ benefit\ balcony|darts\ voucher\ benefits\ balcony|darts\ voucher\ benefit\ deck|darts\ voucher\ benefits\ deck|darts\ voucher\ benefit\ patio|darts\ voucher\ benefits\ patio|darts\ voucher\ benefit\ \$4500|darts\ voucher\ benefits\ \$4500|darts\ voucher\ benefit\ worth\ \$4500|darts\ voucher\ benefits\ worth\ \$4500|darts\ voucher\ benefit\ up\ to\ \$4500|darts\ voucher\ benefits\ up\ to\ \$4500|darts\ voucher\ benefit\ \$825|darts\ voucher\ benefits\ \$825|darts\ voucher\ benefit\ \$875|darts\ voucher\ benefits\ \$875|darts\ voucher\ benefit\ each\ quarter|darts\ voucher\ benefits\ each\ quarter|darts\ voucher\ benefit\ per\ quarter|darts\ voucher\ benefits\ per\ quarter|darts\ voucher\ benefit\ every\ semester|darts\ voucher\ benefits\ every\ semester|darts\ voucher\ benefit\ each\ semester|darts\ voucher\ benefits\ each\ semester|darts\ voucher\ benefit\ per\ semester|darts\ voucher\ benefits\ per\ semester|darts\ voucher\ benefit\ every\ trimester|darts\ voucher\ benefits\ every\ trimester|darts\ voucher\ benefit\^|darts\ voucher\ benefits\^|darts\ voucher\ benefit\#|darts\ voucher\ benefits\#|darts\ voucher\ benefit@|darts\ voucher\ benefits@|•darts\ voucher\ benefit|•darts\ voucher\ benefits|\*\ darts\ voucher\ benefit|\*\ darts\ voucher\ benefits|>\ darts\ voucher\ benefit|>\ darts\ voucher\ benefits|—\ darts\ voucher\ benefit|—\ darts\ voucher\ benefits|–\ darts\ voucher\ benefit|–\ darts\ voucher\ benefits|enjoy\ darts\ voucher\ benefit|enjoy\ darts\ voucher\ benefits|enjoy\ darts\ voucher\ benefit\ program|enjoy\ darts\ voucher\ benefits\ program|get\ darts\ voucher\ benefit|get\ darts\ voucher\ benefits|get\ darts\ voucher\ benefit\ program|get\ darts\ voucher\ benefits\ program|receive\ darts\ voucher\ benefit|receive\ darts\ voucher\ benefits|receive\ darts\ voucher\ benefit\ program|receive\ darts\ voucher\ benefits\ program|offering\ darts\ voucher\ benefit|offering\ darts\ voucher\ benefits|offering\ darts\ voucher\ benefit\ program|offering\ darts\ voucher\ benefits\ program|providing\ darts\ voucher\ benefit|providing\ darts\ voucher\ benefits|providing\ darts\ voucher\ benefit\ program|providing\ darts\ voucher\ benefits\ program|featuring\ darts\ voucher\ benefit|featuring\ darts\ voucher\ benefits|featuring\ darts\ voucher\ benefit\ program|featuring\ darts\ voucher\ benefits\ program|darts\ voucher\ benefit\ \&\ rewards|darts\ voucher\ benefits\ \&\ rewards|darts\ voucher\ benefit\ \+\ rewards|darts\ voucher\ benefits\ \+\ rewards|darts\ voucher\ benefit\ \&\ savings|darts\ voucher\ benefits\ \&\ savings|darts\ voucher\ benefit\ \+\ savings|darts\ voucher\ benefits\ \+\ savings|darts\ voucher\ benefit\ \&\ discounts|darts\ voucher\ benefits\ \&\ discounts|darts\ voucher\ benefit\ \+\ discounts|darts\ voucher\ benefits\ \+\ discounts|‹darts\ voucher\ benefit›|‹darts\ voucher\ benefits›|„darts\ voucher\ benefit“|„darts\ voucher\ benefits“|〈darts\ voucher\ benefit〉|〈darts\ voucher\ benefits〉|​darts\ voucher\ benefit|​darts\ voucher\ benefits|darts\ voucher\ benefit​|darts\ voucher\ benefits​|⁠darts\ voucher\ benefit|⁠darts\ voucher\ benefits|darts\ voucher\ benefit⁠|darts\ voucher\ benefits⁠|﻿darts\ voucher\ benefit|﻿darts\ voucher\ benefits|darts\ voucher\ benefit﻿|darts\ voucher\ benefits﻿|great\ darts\ voucher\ benefit|great\ darts\ voucher\ benefits|great\ darts\ voucher\ benefit\ program|discounted\ darts\ voucher\ benefit|discounted\ darts\ voucher\ benefits|discounted\ darts\ voucher\ benefit\ program|employer\-paid\ darts\ voucher\ benefit|employer\-paid\ darts\ voucher\ benefits|employer\-paid\ darts\ voucher\ benefit\ program|company\-paid\ darts\ voucher\ benefit|company\-paid\ darts\ voucher\ benefits|company\-paid\ darts\ voucher\ benefit\ program|exclusive\ darts\ voucher\ benefit|exclusive\ darts\ voucher\ benefits|exclusive\ darts\ voucher\ benefit\ program|premium\ darts\ voucher\ benefit|premium\ darts\ voucher\ benefits|premium\ darts\ voucher\ benefit\ program|darts\ voucher\ benefit\ after\ probation|darts\ voucher\ benefits\ after\ probation|darts\ voucher\ benefit\ for\ part\-time\ employees|darts\ voucher\ benefits\ for\ part\-time\ employees|darts\ voucher\ benefit\ for\ full\-time\ employees|darts\ voucher\ benefits\ for\ full\-time\ employees|darts\ voucher\ benefit\?\?|darts\ voucher\ benefits\?\?|darts\ voucher\ benefits!\?|darts\ voucher\ benefit\ for\ customers|darts\ voucher\ benefits\ for\ customers|darts\ voucher\ benefit\ for\ clients|darts\ voucher\ benefits\ for\ clients|darts\ voucher\ benefits\ for\ members|darts\ voucher\ benefit\ for\ subscribers|darts\ voucher\ benefits\ for\ subscribers|darts\ voucher\ benefit\ for\ patrons|darts\ voucher\ benefits\ for\ patrons|darts\ voucher\ benefit\ for\ shoppers|darts\ voucher\ benefits\ for\ shoppers|darts\ voucher\ benefit\ for\ buyers|darts\ voucher\ benefits\ for\ buyers|darts\ voucher\ benefit\ for\ users|darts\ voucher\ benefits\ for\ users|darts\ voucher\ benefit\ studio|darts\ voucher\ benefits\ studio|darts\ voucher\ benefit\ gymnasium|darts\ voucher\ benefits\ gymnasium|darts\ voucher\ benefit\ courtyard|darts\ voucher\ benefits\ courtyard|darts\ voucher\ benefit\ garden|darts\ voucher\ benefits\ garden|darts\ voucher\ benefit\ rooftop|darts\ voucher\ benefits\ rooftop|darts\ voucher\ benefit\ clubhouse|darts\ voucher\ benefits\ clubhouse|darts\ voucher\ benefit\ lodge|darts\ voucher\ benefits\ lodge|darts\ voucher\ benefit\ resort|darts\ voucher\ benefits\ resort|darts\ voucher\ benefit\ \$5000|darts\ voucher\ benefits\ \$5000|darts\ voucher\ benefit\ worth\ \$5000|darts\ voucher\ benefits\ worth\ \$5000|darts\ voucher\ benefit\ up\ to\ \$5000|darts\ voucher\ benefits\ up\ to\ \$5000|darts\ voucher\ benefit\ \$925|darts\ voucher\ benefits\ \$925|darts\ voucher\ benefit\ \$975|darts\ voucher\ benefits\ \$975|darts\ voucher\ benefit\ per\ annum|darts\ voucher\ benefits\ per\ annum|darts\ voucher\ benefit\ each\ trimester|darts\ voucher\ benefits\ each\ trimester|darts\ voucher\ benefit\ per\ trimester|darts\ voucher\ benefits\ per\ trimester|darts\ voucher\ benefit\ every\ academic\ year|darts\ voucher\ benefits\ every\ academic\ year|darts\ voucher\ benefit\ each\ academic\ year|darts\ voucher\ benefits\ each\ academic\ year|claim\ darts\ voucher\ benefit|claim\ darts\ voucher\ benefits|redeem\ darts\ voucher\ benefit|redeem\ darts\ voucher\ benefits|unlock\ darts\ voucher\ benefit|unlock\ darts\ voucher\ benefits|access\ darts\ voucher\ benefit|access\ darts\ voucher\ benefits|explore\ darts\ voucher\ benefit|explore\ darts\ voucher\ benefits|discover\ darts\ voucher\ benefit|discover\ darts\ voucher\ benefits|darts\ voucher\ benefit\ \&\ bonuses|darts\ voucher\ benefits\ \&\ bonuses|darts\ voucher\ benefit\ \+\ bonuses|darts\ voucher\ benefits\ \+\ bonuses|darts\ voucher\ benefit\ \&\ offers|darts\ voucher\ benefits\ \&\ offers|darts\ voucher\ benefit\ \+\ offers|darts\ voucher\ benefits\ \+\ offers|darts\ voucher\ benefit\ \&\ deals|darts\ voucher\ benefits\ \&\ deals|darts\ voucher\ benefit\ \+\ deals|darts\ voucher\ benefits\ \+\ deals|《darts\ voucher\ benefit》|《darts\ voucher\ benefits》|「darts\ voucher\ benefit」|「darts\ voucher\ benefits」|【darts\ voucher\ benefit】|【darts\ voucher\ benefits】|darts\ voucher\ benefit%|darts\ voucher\ benefits%|amazing\ darts\ voucher\ benefit|amazing\ darts\ voucher\ benefits|amazing\ darts\ voucher\ benefit\ program|wonderful\ darts\ voucher\ benefit|wonderful\ darts\ voucher\ benefits|wonderful\ darts\ voucher\ benefit\ program|outstanding\ darts\ voucher\ benefit|outstanding\ darts\ voucher\ benefits|outstanding\ darts\ voucher\ benefit\ program|exceptional\ darts\ voucher\ benefit|exceptional\ darts\ voucher\ benefits|exceptional\ darts\ voucher\ benefit\ program|special\ darts\ voucher\ benefit|special\ darts\ voucher\ benefits|special\ darts\ voucher\ benefit\ program|unique\ darts\ voucher\ benefit|unique\ darts\ voucher\ benefits|unique\ darts\ voucher\ benefit\ program|\$200\ darts\ voucher\ benefit|\$200\ darts\ voucher\ benefits|\$500\ darts\ voucher\ benefit|\$500\ darts\ voucher\ benefits|darts\ voucher\ benefit\ up\ to\ \$500|darts\ voucher\ benefits\ up\ to\ \$500|darts\ voucher\ benefit\ on\ fridays|darts\ voucher\ benefits\ on\ fridays|darts\ voucher\ benefit\ on\ weekends|darts\ voucher\ benefits\ on\ weekends|darts\ voucher\ benefit\ every\ friday|darts\ voucher\ benefit\ each\ friday|darts\ voucher\ benefit\ for\ athletes|darts\ voucher\ benefits\ for\ athletes|darts\ voucher\ benefit\ for\ players|darts\ voucher\ benefits\ for\ players|darts\ voucher\ benefit\ for\ coaches|darts\ voucher\ benefits\ for\ coaches|darts\ voucher\ benefit\ for\ referees|darts\ voucher\ benefits\ for\ referees|darts\ voucher\ benefit\ for\ spectators|darts\ voucher\ benefits\ for\ spectators|darts\ voucher\ benefit\ for\ fans|darts\ voucher\ benefits\ for\ fans|darts\ voucher\ benefit\ for\ supporters|darts\ voucher\ benefits\ for\ supporters|darts\ voucher\ benefit\ field|darts\ voucher\ benefits\ field|darts\ voucher\ benefit\ court|darts\ voucher\ benefits\ court|darts\ voucher\ benefit\ pitch|darts\ voucher\ benefits\ pitch|darts\ voucher\ benefit\ rink|darts\ voucher\ benefits\ rink|darts\ voucher\ benefit\ pool|darts\ voucher\ benefits\ pool|darts\ voucher\ benefit\ track|darts\ voucher\ benefits\ track|darts\ voucher\ benefit\ trail|darts\ voucher\ benefits\ trail|darts\ voucher\ benefit\ beach|darts\ voucher\ benefits\ beach|darts\ voucher\ benefit\ \$5500|darts\ voucher\ benefits\ \$5500|darts\ voucher\ benefit\ worth\ \$5500|darts\ voucher\ benefits\ worth\ \$5500|darts\ voucher\ benefit\ up\ to\ \$5500|darts\ voucher\ benefits\ up\ to\ \$5500|darts\ voucher\ benefit\ \$1025|darts\ voucher\ benefits\ \$1025|darts\ voucher\ benefit\ \$1075|darts\ voucher\ benefits\ \$1075|darts\ voucher\ benefit\ each\ season|darts\ voucher\ benefits\ each\ season|darts\ voucher\ benefit\ per\ season|darts\ voucher\ benefits\ per\ season|darts\ voucher\ benefit\ every\ term|darts\ voucher\ benefits\ every\ term|darts\ voucher\ benefit\ each\ term|darts\ voucher\ benefits\ each\ term|darts\ voucher\ benefit\ per\ term|darts\ voucher\ benefits\ per\ term|join\ darts\ voucher\ benefit|join\ darts\ voucher\ benefits|try\ darts\ voucher\ benefit|try\ darts\ voucher\ benefits|book\ darts\ voucher\ benefit|book\ darts\ voucher\ benefits|reserve\ darts\ voucher\ benefit|reserve\ darts\ voucher\ benefits|schedule\ darts\ voucher\ benefit|schedule\ darts\ voucher\ benefits|attend\ darts\ voucher\ benefit|attend\ darts\ voucher\ benefits|darts\ voucher\ benefit\ \&\ prizes|darts\ voucher\ benefits\ \&\ prizes|darts\ voucher\ benefit\ \+\ prizes|darts\ voucher\ benefits\ \+\ prizes|darts\ voucher\ benefit\ \&\ gifts|darts\ voucher\ benefits\ \&\ gifts|darts\ voucher\ benefit\ \+\ gifts|darts\ voucher\ benefits\ \+\ gifts|darts\ voucher\ benefit\ \&\ treats|darts\ voucher\ benefits\ \&\ treats|darts\ voucher\ benefit\ \+\ treats|darts\ voucher\ benefits\ \+\ treats|〔darts\ voucher\ benefit〕|〔darts\ voucher\ benefits〕|『darts\ voucher\ benefit』|『darts\ voucher\ benefits』|darts\ voucher\ benefit_|darts\ voucher\ benefits_|darts\ voucher\ benefit>|darts\ voucher\ benefits>|our\ weekly\ darts\ voucher\ benefit|our\ weekly\ darts\ voucher\ benefits|our\ monthly\ darts\ voucher\ benefit|our\ monthly\ darts\ voucher\ benefits|darts\ voucher\ benefits\ of\ \$75|weekly\ darts\ voucher\ benefits\ package|darts\ voucher\ benefit\ for\ casual\ staff|darts\ voucher\ benefits\ for\ casual\ staff|darts\ voucher\ benefit\ for\ agency\ staff|darts\ voucher\ benefits\ for\ agency\ staff|darts\ voucher\ benefit\ for\ associates|darts\ voucher\ benefits\ for\ associates|darts\ voucher\ benefit\ for\ consultants|darts\ voucher\ benefits\ for\ consultants|darts\ voucher\ benefit\ for\ bar\ staff|darts\ voucher\ benefits\ for\ bar\ staff|darts\ voucher\ benefit\ for\ leadership|darts\ voucher\ benefits\ for\ leadership|darts\ voucher\ benefit\ for\ supervisors|darts\ voucher\ benefits\ for\ supervisors|darts\ voucher\ benefit\ of\ 200\ dollars|darts\ voucher\ benefits\ of\ 200\ dollars|darts\ voucher\ benefit\ for\ employees\ only|darts\ voucher\ benefits\ for\ employees\ only|darts\ voucher\ benefit\ \-\ free|darts\ voucher\ benefits\ \-\ free|darts\ voucher\ benefit\ starting\ now|darts\ voucher\ benefits\ starting\ now|unlimited\ darts\ voucher\ benefit|unlimited\ darts\ voucher\ benefits|unlimited\ darts\ voucher\ benefit\ program|full\ darts\ voucher\ benefit|full\ darts\ voucher\ benefits|full\ darts\ voucher\ benefit\ program|comprehensive\ darts\ voucher\ benefit|comprehensive\ darts\ voucher\ benefits|comprehensive\ darts\ voucher\ benefit\ program|onsite\ darts\ voucher\ benefit|onsite\ darts\ voucher\ benefits|onsite\ darts\ voucher\ benefit\ program|on\-site\ darts\ voucher\ benefit|on\-site\ darts\ voucher\ benefits|on\-site\ darts\ voucher\ benefit\ program|darts\ voucher\ benefit\ programme|darts\ voucher\ benefits\ programme|darts\ voucher\ benefit\ programmes|darts\ voucher\ benefit\ \(annual\)|darts\ voucher\ benefits\ \(annual\)|darts\ voucher\ benefit\ covered|darts\ voucher\ benefits\ covered|darts\ voucher\ benefit\ upon\ joining|darts\ voucher\ benefits\ upon\ joining|darts\ voucher\ benefit\ on\ joining|darts\ voucher\ benefit\ when\ you\ join|darts\ voucher\ benefit\ program:|darts\ voucher\ benefit\ program\?|darts\ voucher\ benefits\ program:|\*\*darts\ voucher\ benefit\ program\*\*|\*darts\ voucher\ benefit\ program\*|darts\ voucher\ benefit\ deals|darts\ voucher\ benefit\ offers|darts\ voucher\ benefits\ deals|darts\ voucher\ benefits\ offers|darts\ voucher\ benefit\ included\?|darts\ voucher\ benefits\ included\?|darts\ voucher\ benefit\ guaranteed|darts\ voucher\ benefits\ guaranteed|darts\ voucher\ benefit\ on\ us|darts\ voucher\ benefits\ on\ us|darts\ voucher\ benefit\ too|darts\ voucher\ benefits\ too|darts\ voucher\ benefit\ in\ pay|darts\ voucher\ benefits\ in\ pay|darts\ voucher\ benefit\ \(level\ 2\)|darts\ voucher\ benefits\ \(level\ 2\)|darts\ voucher\ benefit\ level\ 2|darts\ voucher\ benefits\ level\ 2|darts\ voucher\ benefit\ \(level\ 3\)|darts\ voucher\ benefit\ level\ 3|darts\ voucher\ benefit\ \(optional\)|darts\ voucher\ benefits\ \(optional\)|darts\ voucher\ benefit\ \(voluntary\)|darts\ voucher\ benefits\ \(voluntary\)|darts\ voucher\ benefit\ \(elective\)|darts\ voucher\ benefits\ \(elective\)|darts\ voucher\ benefit\ \(extra\)|darts\ voucher\ benefits\ \(extra\)|darts\ voucher\ benefit\ \(bonus\)|darts\ voucher\ benefits\ \(bonus\)|darts\ voucher\ benefit\ \(additional\)|darts\ voucher\ benefits\ \(additional\)|darts\ voucher\ benefit\ \(available\)|darts\ voucher\ benefits\ \(available\)|darts\ voucher\ benefit\ \(offered\)|darts\ voucher\ benefits\ \(offered\)|darts\ voucher\ benefit\ \(provided\)|darts\ voucher\ benefits\ \(provided\)|darts\ voucher\ benefit\ \(complimentary\)|darts\ voucher\ benefits\ \(complimentary\)|darts\ voucher\ benefit\ \(free\ of\ charge\)|darts\ voucher\ benefits\ \(free\ of\ charge\)|darts\ voucher\ benefit\ \(at\ no\ cost\)|darts\ voucher\ benefits\ \(at\ no\ cost\)|darts\ voucher\ benefit\ \(where\ applicable\)|darts\ voucher\ benefits\ \(where\ applicable\)|darts\ voucher\ benefit\ \(subject\ to\ availability\)|darts\ voucher\ benefits\ \(subject\ to\ availability\)|darts\ voucher\ benefit\ \(terms\ apply\)|darts\ voucher\ benefits\ \(terms\ apply\)|darts\ voucher\ benefit\ optional|darts\ voucher\ benefits\ optional|optional\ darts\ voucher\ benefit|optional\ darts\ voucher\ benefits|darts\ voucher\ optional\ benefit|darts\ voucher\ optional\ benefits|darts\ voucher\ benefit\ as\ an\ extra|darts\ voucher\ benefits\ as\ an\ extra|darts\ voucher\ benefit\ as\ a\ bonus|darts\ voucher\ benefits\ as\ a\ bonus|darts\ voucher\ benefit\ where\ applicable|darts\ voucher\ benefits\ where\ applicable|darts\ voucher\ benefit\ subject\ to\ availability|darts\ voucher\ benefits\ subject\ to\ availability|darts\ voucher\ benefit\ terms\ apply|darts\ voucher\ benefits\ terms\ apply|darts\ voucher\ benefit\ at\ no\ extra\ cost|darts\ voucher\ benefits\ at\ no\ extra\ cost|darts\ voucher\ benefit\ free\ of\ charge|darts\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
