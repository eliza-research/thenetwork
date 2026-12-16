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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:streetball\ credit\ benefit|streetball\ credit\ benefit\ program|streetball\ credit\ provided\ benefit|streetball\ credit\ allowance\ benefit|streetball\ credit\ stipend\ benefit|streetball\ credit\ coverage\ benefit|streetball\ credit\ perk\ benefit\ program|streetball\ credit\ access\ benefit\ program|streetball\ credit\ benefit\ provided|employee\ streetball\ credit\ benefit|streetball\ credit\ benefits|streetball\ credit\ benefit\ included|streetball\ credit\ benefit\ package|includes\ streetball\ credit\ benefit|free\ streetball\ credit\ benefit|streetball\ credit\ benefit\-program|streetball\-credit\ benefit\-program|streetball\ credit\ benefit\ plan|streetball\ credit\ benefit\ offered|streetball\ credit\ benefits\ program|streetball\ credit\-benefit|streetball\-credit\ benefit|streetball\-credit\-benefit|streetball\ credit\-benefit\ program|streetball\ credit\ benefits\ package|employee\ streetball\ credit\ benefits|streetball\ credit\ benefits\ included|streetball\-credit\ benefits|streetball\ credit\ benefits\ plan|streetball\ credit\ benefits\ offered|includes\ streetball\ credit\ benefits|free\ streetball\ credit\ benefits|a\ streetball\ credit\ benefit|the\ streetball\ credit\ benefit|\(streetball\ credit\ benefit\)|streetball\ credit\ benefit\?|streetball\ credit\ benefit:|streetball–credit\ benefit|a\ streetball\ credit\ benefits|the\ streetball\ credit\ benefits|free\ streetball\ credit\ benefits\ program|free\ streetball\ credit\ benefit\ program|streetball\ credit\ benefit\ available|streetball\ credit\ benefits\ available|our\ streetball\ credit\ benefit|with\ streetball\ credit\ benefit|streetball\ credit–benefit|streetball\ credit\ benefit\ for\ employees|streetball\ credit\ benefits\ for\ employees|streetball\ credit\ benefit\ for\ staff|streetball\ credit\ benefits\ for\ staff|streetball\ credit\ benefit\ for\ all\ staff|streetball\ credit\ benefits\ for\ all\ staff|streetball—credit\ benefit|streetball\ credit—benefit|streetball—credit\ benefits|streetball\ credit—benefits|streetball–credit\ benefits|streetball\ credit–benefits|streetball\ credit\-benefits|streetball\-credit\-benefits|streetball\ credit\-benefits\ program|streetball\-credit\ benefits\ program|streetball\ credit\ benefit\ for\ all\ employees|streetball\ credit\ benefits\ for\ all\ employees|streetball\-credit\ benefit\ program|streetball\-credit\ benefit\ plan|streetball\-credit\ benefits\ plan|streetball\ credit\ benefit\ programs|streetball\ credit\ benefits\ programs|streetball\ credit\ benefits\-program|streetball–credit\ benefit\ program|streetball—credit\ benefit\ program|a\ streetball\ credit\ benefit\ program|the\ streetball\ credit\ benefit\ program|a\ streetball\ credit\ benefits\ program|streetball–credit–benefit|streetball–credit–benefits|streetball—credit—benefit|streetball\ credit\ benefit\ for\ team|streetball\ credit\ benefits\ for\ team|streetball\ credit\ benefit\ for\ the\ team|streetball\ credit\ benefits\ for\ the\ team|including\ streetball\ credit\ benefit|including\ streetball\ credit\ benefits|includes\ a\ streetball\ credit\ benefit|includes\ the\ streetball\ credit\ benefit|including\ a\ streetball\ credit\ benefit|including\ the\ streetball\ credit\ benefit|your\ streetball\ credit\ benefit|streetball\ credit\ benefit\ packages|streetball\ credit\ benefit\ plans|streetball\ credit\ benefits\ packages|streetball\ credit\ benefits\ plans|streetball\ credit\ benefit\ for\ everyone|streetball\ credit\ benefits\ for\ everyone|streetball\ credit\ benefit\ for\ members|streetball\ credit\ benefit\ for\ workers|streetball—credit—benefits|streetball\ credit\ benefit\ for\ colleagues|streetball\ credit\ benefit\ for\ teammates|streetball\ credit\ benefits\ for\ teammates|streetball\ credit\ benefits\ for\ workers|streetball\ credit\ benefit\ for\ personnel|streetball\ credit\ benefits\ for\ personnel|streetball\ credit\ benefit\ program\ for\ employees|streetball\ credit\ benefits\ program\ for\ employees|streetball\ credit\ benefit\ plan\ for\ staff|streetball\ credit\ benefits\ plan\ for\ staff|streetball\ credit\ benefit\ program\ for\ staff|streetball\ credit\ benefit\ plan\ for\ employees|streetball\ credit\ benefits\ program\ for\ staff|streetball\ credit\ benefits\ plan\ for\ employees|streetball\ credit\ benefit\ for\ our\ staff|streetball\ credit\ benefits\ for\ our\ staff|streetball\ credit\ benefit\ for\ our\ team|streetball\ credit\ benefits\ for\ our\ team|streetball\ credit\ benefit\ for\ our\ employees|employee\ streetball\ credit\ benefit\ program|employee\ streetball\ credit\ benefits\ program|employee\ streetball\ credit\ benefit\ plan|employees\ streetball\ credit\ benefit\ program|staff\ streetball\ credit\ benefit\ program|monthly\ streetball\ credit\ benefit|monthly\ streetball\ credit\ benefits|monthly\ streetball\ credit\ benefit\ program|monthly\ streetball\ credit\ benefits\ program|monthly\ streetball\ credit\ benefit\ plan|monthly\ streetball\ credit\ benefits\ plan|free\ streetball\ credit\ benefit\ plan|free\ streetball\ credit\ benefits\ plan|streetball\ credit\ benefit\ plan\ provided|streetball\ credit\ benefits\ plan\ provided|streetball\ credit\ benefit\ program\ provided|streetball\ credit\ benefit\ package\ provided|our\ streetball\ credit\ benefits|streetball\-credit\ benefit\ for\ staff|streetball\-credit\ benefits\ for\ staff|streetball\-credit\ benefit\ for\ employees|streetball\-credit\ benefit\ for\ team|streetball\-credit\ benefit\ for\ all\ employees|streetball\-credit\ benefit\ for\ all\ staff|streetball\ credit\ benefit\ for\ contractors|streetball\ credit\ benefits\ for\ contractors|streetball\ credit\ benefit\ scheme|streetball\ credit\ benefits\ scheme|a\ streetball\-credit\-benefit|a\ streetball\-credit\ benefit|a\ streetball\ credit\-benefit|the\ streetball\-credit\-benefit|the\ streetball\-credit\ benefits|the\ streetball\ credit\-benefits|the\ streetball\-credit\-benefits|streetball\-credit\ benefits\ programs|streetball\-credit\-benefits\ programs|streetball\ credit\-benefits\ programs|annual\ streetball\ credit\ benefit|annual\ streetball\ credit\ benefits|annual\ streetball\ credit\ benefit\ program|annual\ streetball\ credit\ benefit\ plan|streetball\ credit\ benefit\ for\ interns|streetball\ credit\ benefits\ for\ interns|streetball\ credit\ benefit\ program\ for\ interns|generous\ streetball\ credit\ benefit|generous\ streetball\ credit\ benefits|streetball\ credit\ benefit\ for\ you|streetball\ credit\ benefits\ for\ you|with\ a\ streetball\ credit\ benefit|with\ a\ streetball\ credit\ benefits|streetball\ credit\ benefit\ program\ for\ team|streetball\ credit\ benefits\ program\ for\ team|streetball\ credit\ benefit\ plan\ for\ team|streetball\ credit\ benefits\ plan\ for\ team|streetball\ credit\ benefit\ program\ for\ the\ team|streetball\ credit\ benefit\ plan\ for\ the\ team|streetball\ credit\ benefit\ program\ for\ our\ team|streetball\ credit\ benefit\ plan\ for\ our\ team|streetball\ credit\ benefit\ package\ for\ team|streetball\ credit\ benefits\ package\ for\ team|streetball\ credit\ benefit\ programs\ for\ team|streetball\ credit\ benefit\ plans\ for\ team|streetball\ credit\ benefit\ for\ new\ hires|streetball\ credit\ benefits\ for\ new\ hires|streetball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ streetball\ credit\ benefit|quarterly\ streetball\ credit\ benefits|quarterly\ streetball\ credit\ benefit\ program|quarterly\ streetball\ credit\ benefit\ plan|streetball\ credits\ benefit|streetball\ credits\ benefits|streetball\ credit\ benefit\ monthly|streetball\ credit\ benefits\ monthly|wellness\ streetball\ credit\ benefit|streetball\ credit\ benefit\.\.\.|streetball\ credit\ benefit\ program\ for\ all\ employees|streetball\ credit\ benefit\ plan\ for\ all\ staff|streetball\ credit\ benefit\ package\ for\ employees|streetball\ credit\ benefit\ program\ for\ contractors|streetball\ credit\ benefit\ scheme\ for\ employees|streetball\ credit\ benefit\ for\ all\ team\ members|streetball\ credit\ benefit\ available\ for\ employees|streetball\ credit\ benefit\ included\ for\ staff|streetball\ credit\ benefit\ stipend|streetball\ credit\ benefit\ of\ \$100|streetball\ credit\ benefits\ program\ for\ all\ employees|streetball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ streetball\ credit\ benefit|free\ monthly\ streetball\ credit\ benefits|monthly\ free\ streetball\ credit\ benefit|free\ weekly\ streetball\ credit\ benefit|free\ annual\ streetball\ credit\ benefit|free\ quarterly\ streetball\ credit\ benefit|weekly\ streetball\ credit\ benefit|weekly\ streetball\ credit\ benefits|daily\ streetball\ credit\ benefit|daily\ streetball\ credit\ benefits|generous\ streetball\ credit\ benefit\ program|generous\ streetball\ credit\ benefits\ program|generous\ streetball\ credit\ benefit\ plan|generous\ streetball\ credit\ benefit\ package|monthly\ streetball\ credit\ benefit\ package|monthly\ streetball\ credit\ benefits\ package|annual\ streetball\ credit\ benefit\ package|quarterly\ streetball\ credit\ benefit\ package|weekly\ streetball\ credit\ benefit\ package|monthly\ streetball\ credit\ stipend\ benefit|streetball\ credit\ benefit\ entitlement|streetball\ credit\ benefits\ entitlement|streetball\ credit\ benefit\ offer|streetball\ credit\ benefits\ offer|streetball\ credit\ benefit\ perk|streetball\ credit\ benefits\ perk|streetball\ credit\ benefit\ available\ for\ staff|streetball\ credit\ benefit\ \(included\)|streetball\ credit\ benefits\ \(included\)|free\ streetball\ credit\ benefit\ for\ staff|free\ streetball\ credit\ benefits\ for\ staff|free\ streetball\ credit\ benefit\ for\ employees|free\ streetball\ credit\ benefits\ for\ employees|free\ streetball\ credit\ benefit\ for\ team|free\ streetball\ credit\ benefit\ for\ all\ staff|free\ streetball\ credit\ benefit\ for\ our\ staff|free\ streetball\ credit\ benefit\ for\ our\ team|our\ streetball\ credit\ benefit\ program|our\ streetball\ credit\ benefits\ program|our\ streetball\ credit\ benefit\ plan|our\ streetball\ credit\ benefits\ plan|our\ streetball\ credit\ benefit\ package|our\ streetball\ credit\ benefits\ package|your\ streetball\ credit\ benefit\ program|your\ streetball\ credit\ benefit\ plan|streetball\ credit\ benefit\ for\ remote\ staff|streetball\ credit\ benefits\ for\ remote\ staff|streetball\ credit\ benefit\ for\ remote\ employees|streetball\ credit\ benefits\ for\ remote\ employees|streetball\ credit\ benefit\ for\ remote\ team|streetball\ credit\ benefit\ for\ remote\ workers|streetball\ credit\ benefit\ for\ remote\ team\ members|remote\ streetball\ credit\ benefit|remote\ streetball\ credit\ benefits|remote\ streetball\ credit\ benefit\ program|streetball\ credit\ benefit\ for\ hybrid\ staff|streetball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ streetball\ credit\ benefit|streetball\ credit\ benefit\ for\ on\-site\ staff|staff\ streetball\ credit\ benefit|staff\ streetball\ credit\ benefits|streetball\ credit\ benefit\ schemes|streetball\ credit\ benefits\ schemes|streetball\ credit\ benefit\ of\ \$50|streetball\ credit\ benefits\ of\ \$50|streetball\ credit\ benefit\ of\ \$25|streetball\ credit\ benefit\ of\ \$200|monthly\ free\ streetball\ credit\ benefits|free\ monthly\ streetball\ credit\ benefit\ program|with\ streetball\ credit\ benefits|with\ the\ streetball\ credit\ benefit|with\ the\ streetball\ credit\ benefits|our\ streetball\ credit\ benefit\ for\ staff|our\ streetball\ credit\ benefits\ for\ staff|our\ streetball\ credit\ benefit\ for\ employees|our\ streetball\ credit\ benefit\ for\ team|your\ streetball\ credit\ benefit\ for\ staff|streetball\ credit\ benefits\ provided|streetball\ credit\ benefit\ provided\ for\ staff|weekly\ streetball\ credit\ benefit\ program|weekly\ streetball\ credit\ benefits\ program|weekly\ streetball\ credit\ benefit\ plan|daily\ streetball\ credit\ benefit\ program|streetball\ credit\ benefit\ for\ part\-timers|streetball\ credit\ benefits\ for\ part\-timers|streetball\ credit\ benefit\ for\ part\-time\ staff|streetball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ streetball\ credit\ benefit|complimentary\ streetball\ credit\ benefits|streetball\ credit\ benefit\ for\ vendors|streetball\ credit\ benefits\ for\ vendors|streetball\ credit\ benefit\ onsite|streetball\ credit\ benefits\ onsite|streetball\ credit\ benefit\ on\-site|streetball\ credit\ benefit\ for\ seasonal\ staff|streetball\ credit\ benefits\ for\ seasonal\ staff|streetball\ credit\ benefit\ for\ temporary\ staff|streetball\ credit\ benefits\ for\ temporary\ staff|streetball\ credit\ benefit\ for\ contract\ staff|streetball\ credit\ benefits\ for\ contract\ staff|streetball\ credit\ benefits\ for\ on\-site\ staff|streetball\ credit\ benefits\ for\ on\-site\ employees|streetball\ credit\ benefits\ for\ hybrid\ staff|streetball\ credit\ benefits\ for\ hybrid\ employees|streetball\ credit\ benefit\ for\ hybrid\ team|streetball\ credit\ benefits\ for\ hybrid\ team|streetball\ credit\ benefits\ for\ remote\ workers|streetball\ credit\ benefit\ for\ on\-site\ team|streetball\ credit\ benefits\ for\ on\-site\ team|streetball\ credit\ benefit\ for\ on\-site\ workers|streetball\ credit\ benefits\ for\ on\-site\ workers|streetball\ credit\ benefit\ included\ for\ everyone|streetball\ credit\ benefits\ included\ for\ everyone|streetball\ credit\ benefit\ \(free\)|streetball\ credit\ benefits\ \(free\)|streetball\ credit\ benefit\ for\ seasonal\ employees|streetball\ credit\ benefit\ for\ temporary\ employees|seasonal\ streetball\ credit\ benefit|temporary\ streetball\ credit\ benefit|streetball\ credit\ benefit\ for\ seasonal\ workers|streetball\ credit\ benefits\ for\ seasonal\ workers|streetball\ credit\ benefit\ for\ contract\ workers|streetball\ credit\ benefits\ for\ contract\ workers|streetball\ credit\ benefit\ for\ hybrid\ workers|streetball\ credit\ benefits\ for\ hybrid\ workers|streetball\ credit\ benefit\ for\ all\ workers|streetball\ credit\ benefits\ for\ all\ workers|streetball\ credit\ benefit\ options|streetball\ credit\ benefits\ options|streetball\ credit\ benefit\ option|streetball\ credit\ benefit\ for\ volunteers|streetball\ credit\ benefits\ for\ volunteers|streetball\ credit\ benefits\?|streetball\ credit\ benefits:|streetball\ credit\ benefits\.|streetball\ credit\ benefits!|streetball\ credit\ benefits\)|streetball\ credit\ benefit\ included\ for\ all|employees\ streetball\ credit\ benefit|employees\ streetball\ credit\ benefits|a\ streetball\ credit\ benefit\ for\ employees|a\ streetball\ credit\ benefit\ for\ staff|the\ streetball\ credit\ benefit\ for\ employees|the\ streetball\ credit\ benefit\ for\ staff|streetball\ credit\ benefit\ for\ the\ whole\ team|streetball\ credit\ benefits\ for\ the\ whole\ team|streetball\ credit\ benefit\ for\ everybody|streetball\ credit\ benefits\ for\ everybody|paid\ streetball\ credit\ benefit|paid\ streetball\ credit\ benefits|streetball\ credit\ benefit\ reimbursement|streetball\ credit\ benefits\ reimbursement|streetball\ credit\ benefit\ for\ new\ staff|streetball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ streetball\ credit\ benefit|includes\ generous\ streetball\ credit\ benefit|streetball\ credit\ benefit\ for\ new\ employees|streetball\ credit\ benefits\ for\ new\ employees|streetball\ credit\ benefit\ for\ all|streetball\ credit\ benefits\ for\ all|streetball\ credit\ benefit\ for\ the\ staff|streetball\ credit\ benefits\ for\ the\ staff|streetball\ credit\ benefit\ for\ the\ employees|streetball\ credit\ benefits\ for\ the\ employees|streetball\ credit\ benefit\ for\ people|streetball\ credit\ benefits\ for\ people|streetball\ credit\ benefit\ for\ the\ office|streetball\ credit\ benefits\ for\ the\ office|offers\ streetball\ credit\ benefit|offers\ streetball\ credit\ benefits|streetball\ credit\ benefit\ at\ no\ cost|streetball\ credit\ benefits\ at\ no\ cost|streetball\ credit\ benefit\ annually|streetball\ credit\ benefits\ annually|streetball\ credit\ benefit\ yearly|streetball\ credit\ benefits\ yearly|streetball\ credit\ benefit\ for\ staff\ members|streetball\ credit\ benefits\ for\ staff\ members|streetball\ credit\ benefit\ of\ \$75|streetball\ credit\ benefit\ of\ \$150|streetball\ credit\ benefit\ of\ \$1000|yearly\ streetball\ credit\ benefit|yearly\ streetball\ credit\ benefits|we\ offer\ a\ streetball\ credit\ benefit|we\ offer\ streetball\ credit\ benefit|streetball\ credit\ benefit\ applies|streetball\ credit\ benefits\ apply|streetball\ credit\ benefit\ eligibility|streetball\ credit\ benefits\ eligibility|streetball\ credit\ benefit\ for\ freelancers|streetball\ credit\ benefits\ for\ freelancers|streetball\ credit\ benefit\ for\ gig\ workers|streetball\ credit\ benefit\ for\ shift\ workers|streetball\ credit\ benefit\ for\ night\ staff|streetball\ credit\ benefit\ for\ weekend\ staff|streetball\ credit\ benefit\ for\ hourly\ staff|streetball\ credit\ benefit\ for\ managers|streetball\ credit\ benefit\ for\ directors|streetball\ credit\ benefit\ for\ drivers|streetball\ credit\ benefit\ for\ nurses|streetball\ credit\ benefit\ for\ trainees|streetball\ credit\ benefit\ for\ part\-time\ workers|streetball\ credit\ benefits\ for\ part\-time\ workers|streetball\ credit\ benefit\ for\ full\-time\ workers|streetball\ credit\ benefits\ for\ full\-time\ workers|streetball\ credit\ benefit\ for\ our\ contractors|streetball\ credit\ benefits\ for\ our\ contractors|streetball\ credit\ benefit\ of\ \$250|streetball\ credit\ benefit\ of\ \$300|streetball\ credit\ benefit\ worth\ \$100|streetball\ credit\ benefit\ worth\ \$500|streetball\ credit\ benefit\ up\ to\ \$100|streetball\ credit\ benefits\ up\ to\ \$100|streetball\ credit\ benefit\ \(monthly\)|streetball\ credit\ benefits\ \(monthly\)|streetball\ credit\ benefit\ \(remote\)|streetball\ credit\ benefit\ \(for\ employees\)|streetball\ credit\ benefit\ subsidy|streetball\ credit\ benefit\ discount|streetball\ credit\ benefit\ voucher|subsidized\ streetball\ credit\ benefit|subsidized\ streetball\ credit\ benefits|company\ streetball\ credit\ benefit|company\ streetball\ credit\ benefits|streetball\ credit\ benefit\ –\ program|streetball\ credit\ benefit\ –\ included|streetball\ credit\ benefit!!|streetball\ credit\ benefits!!|streetball\ credit\ benefit!\?|streetball\ credit\ benefit\ for\ students|streetball\ credit\ benefits\ for\ students|streetball\ credit\ benefit\ for\ learners|streetball\ credit\ benefits\ for\ learners|streetball\ credit\ benefit\ for\ pupils|streetball\ credit\ benefit\ for\ teachers|streetball\ credit\ benefit\ for\ parents|streetball\ credit\ benefit\ for\ graduates|streetball\ credit\ benefit\ for\ alumni|streetball\ credit\ benefit\ for\ a\ student|student\ streetball\ credit\ benefit|student\ streetball\ credit\ benefits|streetball\ credit\ benefit\ credit|streetball\ credit\ benefits\ credit|streetball\ credit\ benefit\ credits|streetball\ credit\ benefit\ worth\ \$250|streetball\ credit\ benefits\ worth\ \$250|streetball\ credit\ benefit\ worth\ \$50|streetball\ credit\ benefit\ worth\ \$200|streetball\ credit\ benefit\ worth\ \$75|streetball\ credit\ benefit\ worth\ \$150|streetball\ credit\ benefit\ of\ \$500|streetball\ credit\ benefits\ of\ \$500|streetball\ credit\ benefit\ up\ to\ \$250|streetball\ credit\ benefits\ up\ to\ \$250|streetball\ credit\ benefit\ allowance|streetball\ credit\ benefits\ allowance|streetball\ credit\ benefit\ cashback|streetball\ credit\ benefit\ rebate|streetball\ credit\ benefit\ refund|streetball\ credit\ benefit\-programs|streetball\ credit\ benefits\-programs|streetball\ credit\ benefit\-plans|streetball\ credit\ benefit\-packages|streetball\ credit\ benefit–program|streetball\ credit\ benefit–programs|streetball\ credit\ benefit–plan|streetball\ credit\ benefit–plans|streetball\ credit\ benefit–package|streetball\ credit\ benefit–packages|streetball\ credit\ benefits–program|streetball\ credit\ benefits–programs|streetball\ credit\ benefit—program|streetball\ credit\ benefit—programs|streetball\ credit\ benefit—plan|streetball\ credit\ benefit—package|streetball\ credit\ benefit\ \(staff\)|streetball\ credit\ benefits\ \(staff\)|streetball\ credit\ benefit\ \(employees\)|streetball\ credit\ benefit\ \(team\)|streetball\ credit\ benefit\ \(all\ staff\)|streetball\ credit\ benefit\ \(everyone\)|streetball\ credit\ benefit\ \(for\ staff\)|no\ streetball\ credit\ benefit|no\ streetball\ credit\ benefits|streetball\ credit\ benefit\ policy|streetball\ credit\ benefits\ policy|streetball\ credit\ benefit\ policies|streetball\ credit\ benefits\ for\ colleagues|streetball\ credit\ benefits–plan|streetball\ credit\ benefits–plans|streetball\ credit\ benefits–package|streetball\ credit\ benefits–packages|streetball\ credit\ benefits—program|streetball\ credit\ benefits—programs|streetball\ credit\ benefits—plan|streetball\ credit\ benefits—plans|streetball\ credit\ benefits—package|streetball\ credit\ benefits—packages|streetball\ credit\ benefit—plans|streetball\ credit\ benefit—packages|streetball\ credit\ benefit\-perk|streetball\ credit\ benefit\-perks|streetball\ credit\ benefits\-perk|streetball\ credit\ benefit\-scheme|streetball\ credit\ benefit\-schemes|streetball\ credit\ benefit\-option|streetball\ credit\ benefit\-options|streetball\ credit\ benefit\-policy|streetball\ credit\ benefit\-policies|streetball\ credit\ benefit\-entitlement|streetball\ credit\ benefit\-reimbursement|streetball\ credit\ benefit\-stipend|streetball\ credit\ benefit\-allowance|a\ streetball\ credit\ benefit\ plan|a\ streetball\ credit\ benefit\ plans|a\ streetball\ credit\ benefit\ package|a\ streetball\ credit\ benefit\ packages|a\ streetball\ credit\ benefits\ plan|a\ streetball\ credit\ benefits\ package|a\ streetball\ credit\ benefit\ perk|a\ streetball\ credit\ benefit\ scheme|a\ streetball\ credit\ benefit\ policy|the\ streetball\ credit\ benefit\ plan|the\ streetball\ credit\ benefit\ package|the\ streetball\ credit\ benefits\ plan|the\ streetball\ credit\ benefits\ package|the\ streetball\ credit\ benefit\ perk|the\ streetball\ credit\ benefit\ scheme|streetball\ credit\ benefit\ today|streetball\ credit\ benefits\ today|streetball\ credit\ benefit\ now|streetball\ credit\ benefits\ now|streetball\ credit\ benefit\ plan\ today|streetball\ credit\ benefit\ program\ today|streetball\ credit\ benefit\ of\ \$400|streetball\ credit\ benefits\ of\ \$400|streetball\ credit\ benefit\ worth\ \$400|streetball\ credit\ benefits\ worth\ \$400|streetball\ credit\ benefit\ up\ to\ \$400|streetball\ credit\ benefits\ up\ to\ \$400|streetball\ credit\ benefit\ of\ \$600|streetball\ credit\ benefits\ of\ \$600|streetball\ credit\ benefit\ worth\ \$600|streetball\ credit\ benefits\ worth\ \$600|streetball\ credit\ benefit\ up\ to\ \$600|streetball\ credit\ benefits\ up\ to\ \$600|streetball\ credit\ benefit\ of\ \$800|streetball\ credit\ benefits\ of\ \$800|streetball\ credit\ benefit\ worth\ \$800|streetball\ credit\ benefits\ worth\ \$800|streetball\ credit\ benefit\ up\ to\ \$800|streetball\ credit\ benefits\ up\ to\ \$800|streetball\ credit\ benefit\ for\ dads|streetball\ credit\ benefits\ for\ dads|streetball\ credit\ benefit\ for\ fathers|streetball\ credit\ benefits\ for\ fathers|streetball\ credit\ benefits\ for\ parents|streetball\ credit\ benefit\ for\ crew|streetball\ credit\ benefits\ for\ crew|streetball\ credit\ benefit\ for\ aides|streetball\ credit\ benefits\ for\ aides|streetball\ credit\ benefit\ for\ temps|streetball\ credit\ benefits\ for\ temps|streetball\ credit\ benefit\ for\ helpers|streetball\ credit\ benefits\ for\ helpers|streetball\ credit\ benefit\ for\ apprentices|streetball\ credit\ benefits\ for\ apprentices|streetball\ credit\ benefit\ for\ applicants|streetball\ credit\ benefits\ for\ applicants|streetball\ credit\ benefit\ for\ candidates|streetball\ credit\ benefits\ for\ candidates|streetball\ credit\ benefit\ for\ executives|streetball\ credit\ benefits\ for\ executives|streetball\ credit\ benefit\ bonus|streetball\ credit\ benefits\ bonus|streetball\ credit\ benefit\ grant|streetball\ credit\ benefits\ grant|streetball\ credit\ benefit\ points|streetball\ credit\ benefits\ points|streetball\ credit\ benefit\ reward|streetball\ credit\ benefits\ reward|streetball\ credit\ benefit\ coverage|streetball\ credit\ benefits\ coverage|streetball\ credit\ benefit\ fund|streetball\ credit\ benefits\ fund|streetball\ credit\ benefit\ support|streetball\ credit\ benefits\ support|additional\ streetball\ credit\ benefit|additional\ streetball\ credit\ benefits|extra\ streetball\ credit\ benefit|extra\ streetball\ credit\ benefits|streetball\ credit\ benefit\ \$400|streetball\ credit\ benefits\ \$400|streetball\ credit\ benefit\ \$600|streetball\ credit\ benefits\ \$600|streetball\ credit\ benefit\ \$800|streetball\ credit\ benefits\ \$800|streetball\ credit\ benefit\ \$900|streetball\ credit\ benefits\ \$900|streetball\ credit\ benefit\ of\ \$900|streetball\ credit\ benefits\ of\ \$900|streetball\ credit\ benefit\ worth\ \$900|streetball\ credit\ benefits\ worth\ \$900|streetball\ credit\ benefit\ up\ to\ \$900|streetball\ credit\ benefits\ up\ to\ \$900|streetball\ credit\ benefit\ for\ moms|streetball\ credit\ benefits\ for\ moms|streetball\ credit\ benefit\ for\ mothers|streetball\ credit\ benefits\ for\ mothers|streetball\ credit\ benefit\ for\ kids|streetball\ credit\ benefits\ for\ kids|streetball\ credit\ benefit\ for\ children|streetball\ credit\ benefits\ for\ children|streetball\ credit\ benefit\ for\ seniors|streetball\ credit\ benefits\ for\ seniors|streetball\ credit\ benefit\ for\ retirees|streetball\ credit\ benefits\ for\ retirees|streetball\ credit\ benefit\ for\ veterans|streetball\ credit\ benefits\ for\ veterans|streetball\ credit\ benefit\ for\ spouses|streetball\ credit\ benefits\ for\ spouses|streetball\ credit\ benefit\ for\ partners|streetball\ credit\ benefits\ for\ partners|streetball\ credit\ benefit\ for\ families|streetball\ credit\ benefits\ for\ families|streetball\ credit\ benefit\ for\ dependents|streetball\ credit\ benefits\ for\ dependents|streetball\ credit\ benefit\ card|streetball\ credit\ benefits\ card|streetball\ credit\ benefit\ pass|streetball\ credit\ benefits\ pass|streetball\ credit\ benefit\ access|streetball\ credit\ benefits\ access|streetball\ credit\ benefit\ entry|streetball\ credit\ benefits\ entry|streetball\ credit\ benefit\ \$1000|streetball\ credit\ benefits\ \$1000|streetball\ credit\ benefit\ worth\ \$1000|streetball\ credit\ benefits\ worth\ \$1000|streetball\ credit\ benefit\ up\ to\ \$1000|streetball\ credit\ benefits\ up\ to\ \$1000|streetball\ credit\ benefit\ \$125|streetball\ credit\ benefits\ \$125|streetball\ credit\ benefit\ \$175|streetball\ credit\ benefits\ \$175|streetball\ credit\ benefit\ for\ grandparents|streetball\ credit\ benefits\ for\ grandparents|streetball\ credit\ benefit\ for\ toddlers|streetball\ credit\ benefits\ for\ toddlers|streetball\ credit\ benefit\ for\ infants|streetball\ credit\ benefits\ for\ infants|streetball\ credit\ benefit\ for\ babies|streetball\ credit\ benefits\ for\ babies|streetball\ credit\ benefit\ for\ teens|streetball\ credit\ benefits\ for\ teens|streetball\ credit\ benefit\ for\ teenagers|streetball\ credit\ benefits\ for\ teenagers|streetball\ credit\ benefit\ for\ adults|streetball\ credit\ benefits\ for\ adults|streetball\ credit\ benefit\ for\ women|streetball\ credit\ benefits\ for\ women|streetball\ credit\ benefit\ for\ men|streetball\ credit\ benefits\ for\ men|streetball\ credit\ benefit\ for\ girls|streetball\ credit\ benefits\ for\ girls|streetball\ credit\ benefit\ for\ boys|streetball\ credit\ benefits\ for\ boys|streetball\ credit\ benefit\ ticket|streetball\ credit\ benefits\ ticket|streetball\ credit\ benefits\ voucher|streetball\ credit\ benefit\ membership|streetball\ credit\ benefits\ membership|streetball\ credit\ benefit\ subscription|streetball\ credit\ benefits\ subscription|streetball\ credit\ benefit\ \$1500|streetball\ credit\ benefits\ \$1500|streetball\ credit\ benefit\ worth\ \$1500|streetball\ credit\ benefits\ worth\ \$1500|streetball\ credit\ benefit\ up\ to\ \$1500|streetball\ credit\ benefits\ up\ to\ \$1500|streetball\ credit\ benefit\ \$225|streetball\ credit\ benefits\ \$225|streetball\ credit\ benefit\ \$275|streetball\ credit\ benefits\ \$275|streetball\ credit\ benefit\ is\ included|streetball\ credit\ benefits\ are\ included|streetball\ credit\ benefit\ is\ provided|streetball\ credit\ benefits\ are\ provided|streetball\ credit\ benefit\ \-\ included|streetball\ credit\ benefits\ \-\ included|streetball\ credit\ benefit\ \-\ provided|streetball\ credit\ benefits\ \-\ provided|a\ monthly\ streetball\ credit\ benefit|a\ monthly\ streetball\ credit\ benefits|the\ monthly\ streetball\ credit\ benefit|streetball\ credit\ benefit\ per\ month|streetball\ credit\ benefits\ per\ month|streetball\ credit\ benefit\ per\ year|streetball\ credit\ benefits\ per\ year|streetball\ credit\ benefit\ \(worth\ \$100\)|streetball\ credit\ benefits\ \(worth\ \$100\)|streetball\ credit\ benefit\ \&\ more|streetball\ credit\ benefits\ \&\ more|streetball\ credit\ benefit\ from\ day\ one|streetball\ credit\ benefits\ from\ day\ one|streetball\ credit\ benefit\ for\ every\ employee|streetball\ credit\ benefits\ for\ every\ employee|streetball\ credit\ benefit\ for\ each\ employee|streetball\ credit\ benefits\ for\ each\ employee|streetball\ credit\ benefit\ for\ every\ worker|streetball\ credit\ benefits\ for\ every\ worker|streetball\ credit\ benefit\ for\ each\ worker|streetball\ credit\ benefits\ for\ each\ worker|streetball\ credit\ benefit\ for\ employee|streetball\ credit\ benefits\ for\ employee|streetball\ credit\ benefit\ for\ worker|streetball\ credit\ benefits\ for\ worker|streetball\ credit\ benefit\ for\ all\ the\ staff|streetball\ credit\ benefits\ for\ all\ the\ staff|streetball\ credit\ benefit\ for\ all\ the\ employees|streetball\ credit\ benefits\ for\ all\ the\ employees|streetball\ credit\ benefit\ perks|streetball\ credit\ benefits\ perks|streetball\ credit\ benefit\ weekly|streetball\ credit\ benefits\ weekly|streetball\ credit\ benefit\ \$700|streetball\ credit\ benefits\ \$700|streetball\ credit\ benefit\ \$500|streetball\ credit\ benefits\ \$500|streetball\ credit\ benefit\ worth\ \$950|streetball\ credit\ benefits\ worth\ \$950|streetball\ credit\ benefit\ worth\ \$700|streetball\ credit\ benefits\ worth\ \$700|streetball\ credit\ benefit\ up\ to\ \$700|streetball\ credit\ benefits\ up\ to\ \$700|streetball\ credit\ benefit\ for\ sons|streetball\ credit\ benefits\ for\ sons|streetball\ credit\ benefit\ for\ daughters|streetball\ credit\ benefits\ for\ daughters|streetball\ credit\ benefit\ for\ siblings|streetball\ credit\ benefits\ for\ siblings|streetball\ credit\ benefit\ for\ brothers|streetball\ credit\ benefits\ for\ brothers|streetball\ credit\ benefit\ for\ sisters|streetball\ credit\ benefits\ for\ sisters|streetball\ credit\ benefit\ for\ husbands|streetball\ credit\ benefits\ for\ husbands|streetball\ credit\ benefit\ for\ wives|streetball\ credit\ benefits\ for\ wives|streetball\ credit\ benefit\ for\ grandchildren|streetball\ credit\ benefits\ for\ grandchildren|streetball\ credit\ benefit\ for\ nieces|streetball\ credit\ benefits\ for\ nieces|streetball\ credit\ benefit\ for\ nephews|streetball\ credit\ benefits\ for\ nephews|streetball\ credit\ benefit\ for\ uncles|streetball\ credit\ benefits\ for\ uncles|streetball\ credit\ benefit\ for\ aunts|streetball\ credit\ benefits\ for\ aunts|streetball\ credit\ benefit\ for\ cousins|streetball\ credit\ benefits\ for\ cousins|streetball\ credit\ benefit\ wallet|streetball\ credit\ benefits\ wallet|streetball\ credit\ benefit\ gift|streetball\ credit\ benefits\ gift|streetball\ credit\ benefit\ coupon|streetball\ credit\ benefits\ coupon|streetball\ credit\ benefit\ deal|streetball\ credit\ benefits\ deal|streetball\ credit\ benefit\ credit\ card|streetball\ credit\ benefits\ credit\ card|streetball\ credit\ benefit\ gift\ card|streetball\ credit\ benefits\ gift\ card|streetball\ credit\ benefit\ \$2000|streetball\ credit\ benefits\ \$2000|streetball\ credit\ benefit\ worth\ \$2000|streetball\ credit\ benefits\ worth\ \$2000|streetball\ credit\ benefit\ up\ to\ \$2000|streetball\ credit\ benefits\ up\ to\ \$2000|streetball\ credit\ benefit\ \$325|streetball\ credit\ benefits\ \$325|streetball\ credit\ benefit\ \$375|streetball\ credit\ benefits\ \$375|streetball\ credit\ benefit…|streetball\ credit\ benefits…|streetball\ credit\ benefit\ …|streetball\ credit\ benefits\ …|streetball\ credit\ benefit\-|streetball\ credit\ benefits\-|streetball\ credit\ benefit\ \-|streetball\ credit\ benefits\ \-|streetball\ credit\ benefit–|streetball\ credit\ benefits–|streetball\ credit\ benefit—|streetball\ credit\ benefits—|streetball\ credit\ benefit\ wallet\ for\ employees|streetball\ credit\ benefits\ wallet\ for\ employees|streetball\ credit\ benefit\ wallet\ for\ staff|streetball\ credit\ benefits\ wallet\ for\ staff|streetball\ credit\ benefit\ for\ in\-laws|streetball\ credit\ benefits\ for\ in\-laws|streetball\ credit\ benefit\ for\ stepchildren|streetball\ credit\ benefits\ for\ stepchildren|streetball\ credit\ benefit\ for\ stepkids|streetball\ credit\ benefits\ for\ stepkids|streetball\ credit\ benefit\ for\ foster\ children|streetball\ credit\ benefits\ for\ foster\ children|streetball\ credit\ benefit\ for\ adopted\ children|streetball\ credit\ benefits\ for\ adopted\ children|streetball\ credit\ benefit\ for\ godchildren|streetball\ credit\ benefits\ for\ godchildren|streetball\ credit\ benefit\ for\ grandsons|streetball\ credit\ benefits\ for\ grandsons|streetball\ credit\ benefit\ for\ granddaughters|streetball\ credit\ benefits\ for\ granddaughters|streetball\ credit\ benefit\ for\ great\-grandchildren|streetball\ credit\ benefits\ for\ great\-grandchildren|streetball\ credit\ benefit\ for\ parents\-in\-law|streetball\ credit\ benefits\ for\ parents\-in\-law|streetball\ credit\ benefit\ for\ mothers\-in\-law|streetball\ credit\ benefits\ for\ mothers\-in\-law|streetball\ credit\ benefit\ for\ fathers\-in\-law|streetball\ credit\ benefits\ for\ fathers\-in\-law|streetball\ credit\ benefit\ for\ sisters\-in\-law|streetball\ credit\ benefits\ for\ sisters\-in\-law|streetball\ credit\ benefit\ for\ brothers\-in\-law|streetball\ credit\ benefits\ for\ brothers\-in\-law|streetball\ credit\ benefit\ check|streetball\ credit\ benefits\ check|streetball\ credit\ benefit\ payout|streetball\ credit\ benefits\ payout|streetball\ credit\ benefit\ app|streetball\ credit\ benefits\ app|streetball\ credit\ benefit\ portal|streetball\ credit\ benefits\ portal|streetball\ credit\ benefit\ account|streetball\ credit\ benefits\ account|streetball\ credit\ benefit\ balance|streetball\ credit\ benefits\ balance|streetball\ credit\ benefit\ \$2500|streetball\ credit\ benefits\ \$2500|streetball\ credit\ benefit\ worth\ \$2500|streetball\ credit\ benefits\ worth\ \$2500|streetball\ credit\ benefit\ up\ to\ \$2500|streetball\ credit\ benefits\ up\ to\ \$2500|streetball\ credit\ benefit\ \$100|streetball\ credit\ benefits\ \$100|streetball\ credit\ benefit\ \$425|streetball\ credit\ benefits\ \$425|streetball\ credit\ benefit\ \$475|streetball\ credit\ benefits\ \$475|streetball\ credit\ benefit\ each\ month|streetball\ credit\ benefits\ each\ month|streetball\ credit\ benefit\ every\ month|streetball\ credit\ benefits\ every\ month|streetball\ credit\ benefit\ each\ year|streetball\ credit\ benefits\ each\ year|streetball\ credit\ benefit\ every\ year|streetball\ credit\ benefits\ every\ year|streetball\ credit\ benefit\ each\ week|streetball\ credit\ benefits\ each\ week|streetball\ credit\ benefit\ every\ week|streetball\ credit\ benefits\ every\ week|streetball\ credit\ benefit\ each\ day|streetball\ credit\ benefits\ each\ day|streetball\ credit\ benefit\ every\ day|streetball\ credit\ benefits\ every\ day|streetball\ credit\ benefit\ per\ week|streetball\ credit\ benefits\ per\ week|streetball\ credit\ benefit\ per\ day|streetball\ credit\ benefits\ per\ day|streetball\ credit\ benefit;|streetball\ credit\ benefits;|streetball\ credit\ benefit,|streetball\ credit\ benefits,|streetball\ credit\ benefit\ check\ for\ employees|streetball\ credit\ benefits\ check\ for\ employees|streetball\ credit\ benefit\ account\ for\ staff|streetball\ credit\ benefits\ account\ for\ staff|free\ streetball\ credit\ benefits\ for\ all\ staff|free\ streetball\ credit\ benefit\ for\ all\ employees|free\ streetball\ credit\ benefits\ for\ all\ employees|free\ streetball\ credit\ benefits\ for\ team|free\ streetball\ credit\ benefit\ for\ volunteers|free\ streetball\ credit\ benefits\ for\ volunteers|free\ streetball\ credit\ benefit\ for\ workers|free\ streetball\ credit\ benefits\ for\ workers|free\ streetball\ credit\ benefit\ for\ everyone|free\ streetball\ credit\ benefits\ for\ everyone|free\ streetball\ credit\ benefit\ for\ team\ members|free\ streetball\ credit\ benefits\ for\ team\ members|free\ streetball\ credit\ benefit\ for\ colleagues|free\ streetball\ credit\ benefits\ for\ colleagues|includes\ streetball\ credit\ benefit\ for\ staff|includes\ streetball\ credit\ benefits\ for\ staff|includes\ streetball\ credit\ benefit\ for\ employees|includes\ streetball\ credit\ benefits\ for\ employees|includes\ streetball\ credit\ benefit\ for\ all\ staff|includes\ streetball\ credit\ benefits\ for\ all\ staff|includes\ streetball\ credit\ benefit\ for\ all\ employees|includes\ streetball\ credit\ benefits\ for\ all\ employees|includes\ streetball\ credit\ benefit\ for\ team|includes\ streetball\ credit\ benefits\ for\ team|includes\ streetball\ credit\ benefit\ for\ volunteers|includes\ streetball\ credit\ benefits\ for\ volunteers|includes\ streetball\ credit\ benefit\ for\ workers|includes\ streetball\ credit\ benefits\ for\ workers|includes\ streetball\ credit\ benefit\ for\ everyone|includes\ streetball\ credit\ benefits\ for\ everyone|includes\ streetball\ credit\ benefit\ for\ team\ members|includes\ streetball\ credit\ benefits\ for\ team\ members|includes\ streetball\ credit\ benefit\ for\ colleagues|includes\ streetball\ credit\ benefits\ for\ colleagues|with\ streetball\ credit\ benefit\ for\ staff|with\ streetball\ credit\ benefits\ for\ staff|with\ streetball\ credit\ benefit\ for\ employees|with\ streetball\ credit\ benefits\ for\ employees|with\ streetball\ credit\ benefit\ for\ all\ staff|with\ streetball\ credit\ benefits\ for\ all\ staff|with\ streetball\ credit\ benefit\ for\ all\ employees|with\ streetball\ credit\ benefits\ for\ all\ employees|with\ streetball\ credit\ benefit\ for\ team|with\ streetball\ credit\ benefits\ for\ team|with\ streetball\ credit\ benefit\ for\ volunteers|with\ streetball\ credit\ benefits\ for\ volunteers|with\ streetball\ credit\ benefit\ for\ workers|with\ streetball\ credit\ benefits\ for\ workers|with\ streetball\ credit\ benefit\ for\ everyone|with\ streetball\ credit\ benefits\ for\ everyone|with\ streetball\ credit\ benefit\ for\ team\ members|with\ streetball\ credit\ benefits\ for\ team\ members|with\ streetball\ credit\ benefit\ for\ colleagues|with\ streetball\ credit\ benefits\ for\ colleagues|our\ streetball\ credit\ benefits\ for\ employees|our\ streetball\ credit\ benefit\ for\ all\ staff|our\ streetball\ credit\ benefits\ for\ all\ staff|our\ streetball\ credit\ benefit\ for\ all\ employees|our\ streetball\ credit\ benefits\ for\ all\ employees|our\ streetball\ credit\ benefits\ for\ team|our\ streetball\ credit\ benefit\ for\ volunteers|our\ streetball\ credit\ benefits\ for\ volunteers|our\ streetball\ credit\ benefit\ for\ workers|our\ streetball\ credit\ benefits\ for\ workers|our\ streetball\ credit\ benefit\ for\ everyone|our\ streetball\ credit\ benefits\ for\ everyone|our\ streetball\ credit\ benefit\ for\ team\ members|our\ streetball\ credit\ benefits\ for\ team\ members|our\ streetball\ credit\ benefit\ for\ colleagues|our\ streetball\ credit\ benefits\ for\ colleagues|your\ streetball\ credit\ benefits\ for\ staff|your\ streetball\ credit\ benefit\ for\ employees|your\ streetball\ credit\ benefits\ for\ employees|your\ streetball\ credit\ benefit\ for\ all\ staff|your\ streetball\ credit\ benefits\ for\ all\ staff|your\ streetball\ credit\ benefit\ for\ all\ employees|your\ streetball\ credit\ benefits\ for\ all\ employees|your\ streetball\ credit\ benefit\ for\ team|your\ streetball\ credit\ benefits\ for\ team|your\ streetball\ credit\ benefit\ for\ volunteers|your\ streetball\ credit\ benefits\ for\ volunteers|your\ streetball\ credit\ benefit\ for\ workers|your\ streetball\ credit\ benefits\ for\ workers|your\ streetball\ credit\ benefit\ for\ everyone|your\ streetball\ credit\ benefits\ for\ everyone|your\ streetball\ credit\ benefit\ for\ team\ members|your\ streetball\ credit\ benefits\ for\ team\ members|your\ streetball\ credit\ benefit\ for\ colleagues|your\ streetball\ credit\ benefits\ for\ colleagues|streetball\ credit\ benefit\ for\ widows|streetball\ credit\ benefits\ for\ widows|streetball\ credit\ benefit\ for\ widowers|streetball\ credit\ benefits\ for\ widowers|streetball\ credit\ benefit\ for\ orphans|streetball\ credit\ benefits\ for\ orphans|streetball\ credit\ benefit\ for\ foster\ parents|streetball\ credit\ benefits\ for\ foster\ parents|streetball\ credit\ benefit\ for\ single\ parents|streetball\ credit\ benefits\ for\ single\ parents|streetball\ credit\ benefit\ for\ new\ parents|streetball\ credit\ benefits\ for\ new\ parents|streetball\ credit\ benefit\ for\ expecting\ mothers|streetball\ credit\ benefits\ for\ expecting\ mothers|streetball\ credit\ benefit\ for\ pregnant\ women|streetball\ credit\ benefits\ for\ pregnant\ women|streetball\ credit\ benefit\ helpline|streetball\ credit\ benefits\ helpline|streetball\ credit\ benefit\ hotline|streetball\ credit\ benefits\ hotline|streetball\ credit\ benefit\ center|streetball\ credit\ benefits\ center|streetball\ credit\ benefit\ centre|streetball\ credit\ benefits\ centre|streetball\ credit\ benefit\ office|streetball\ credit\ benefits\ office|streetball\ credit\ benefit\ desk|streetball\ credit\ benefits\ desk|streetball\ credit\ benefit\ line|streetball\ credit\ benefits\ line|streetball\ credit\ benefit\ \$3000|streetball\ credit\ benefits\ \$3000|streetball\ credit\ benefit\ worth\ \$3000|streetball\ credit\ benefits\ worth\ \$3000|streetball\ credit\ benefit\ up\ to\ \$3000|streetball\ credit\ benefits\ up\ to\ \$3000|streetball\ credit\ benefit\ \$525|streetball\ credit\ benefits\ \$525|streetball\ credit\ benefit\ \$575|streetball\ credit\ benefits\ \$575|streetball\ credit\ benefit\ twice\ a\ month|streetball\ credit\ benefits\ twice\ a\ month|streetball\ credit\ benefit\ twice\ a\ year|streetball\ credit\ benefits\ twice\ a\ year|streetball\ credit\ benefit\ once\ a\ month|streetball\ credit\ benefits\ once\ a\ month|streetball\ credit\ benefit\ once\ a\ year|streetball\ credit\ benefits\ once\ a\ year|streetball\ credit\ benefit\.\.|streetball\ credit\ benefits\.\.|free\ streetball\-credit\ benefit|free\ streetball\-credit\ benefits|includes\ streetball\-credit\ benefit|includes\ streetball\-credit\ benefits|with\ streetball\-credit\ benefit|with\ streetball\-credit\ benefits|our\ streetball\-credit\ benefit|our\ streetball\-credit\ benefits|your\ streetball\-credit\ benefit|your\ streetball\-credit\ benefits|a\ streetball\-credit\ benefits|the\ streetball\-credit\ benefit|monthly\ streetball\-credit\ benefit|monthly\ streetball\-credit\ benefits|annual\ streetball\-credit\ benefit|annual\ streetball\-credit\ benefits|generous\ streetball\-credit\ benefit|generous\ streetball\-credit\ benefits|paid\ streetball\-credit\ benefit|paid\ streetball\-credit\ benefits|streetball\-credit\ benefits\ for\ employees|streetball\-credit\ benefits\ for\ all\ staff|streetball\-credit\ benefits\ for\ all\ employees|streetball\-credit\ benefits\ for\ team|streetball\-credit\ benefit\ for\ volunteers|streetball\-credit\ benefits\ for\ volunteers|streetball\-credit\ benefit\ for\ workers|streetball\-credit\ benefits\ for\ workers|streetball\-credit\ benefit\ for\ everyone|streetball\-credit\ benefits\ for\ everyone|streetball\-credit\ benefit\ for\ team\ members|streetball\-credit\ benefits\ for\ team\ members|streetball\-credit\ benefit\ for\ colleagues|streetball\-credit\ benefits\ for\ colleagues|streetball\-credit\ benefit\ for\ contractors|streetball\-credit\ benefits\ for\ contractors|streetball\-credit\ benefit\ for\ interns|streetball\-credit\ benefits\ for\ interns|streetball\-credit\ benefit\ package|streetball\-credit\ benefits\ package|streetball\-credit\ benefit\ scheme|streetball\-credit\ benefits\ scheme|streetball\-credit\ benefit\ policy|streetball\-credit\ benefits\ policy|streetball\-credit\ benefit\ perk|streetball\-credit\ benefits\ perk|streetball\-credit\ benefit\ options|streetball\-credit\ benefits\ options|streetball\ credit\ benefit\ \$3500|streetball\ credit\ benefits\ \$3500|streetball\ credit\ benefit\ worth\ \$3500|streetball\ credit\ benefits\ worth\ \$3500|streetball\ credit\ benefit\ up\ to\ \$3500|streetball\ credit\ benefits\ up\ to\ \$3500|streetball\ credit\ benefit\ \$625|streetball\ credit\ benefits\ \$625|streetball\ credit\ benefit\ \$675|streetball\ credit\ benefits\ \$675|streetball\ credit\ benefit\ for\ stepparents|streetball\ credit\ benefits\ for\ stepparents|streetball\ credit\ benefit\ for\ stepmothers|streetball\ credit\ benefits\ for\ stepmothers|streetball\ credit\ benefit\ for\ stepfathers|streetball\ credit\ benefits\ for\ stepfathers|streetball\ credit\ benefit\ for\ godparents|streetball\ credit\ benefits\ for\ godparents|streetball\ credit\ benefit\ for\ godmothers|streetball\ credit\ benefits\ for\ godmothers|streetball\ credit\ benefit\ for\ godfathers|streetball\ credit\ benefits\ for\ godfathers|streetball\ credit\ benefit\ for\ boyfriends|streetball\ credit\ benefits\ for\ boyfriends|streetball\ credit\ benefit\ for\ girlfriends|streetball\ credit\ benefits\ for\ girlfriends|streetball\ credit\ benefit\ marketplace|streetball\ credit\ benefits\ marketplace|streetball\ credit\ benefit\ store|streetball\ credit\ benefits\ store|streetball\ credit\ benefit\ shop|streetball\ credit\ benefits\ shop|streetball\ credit\ benefit\ catalog|streetball\ credit\ benefits\ catalog|streetball\ credit\ benefit\ catalogue|streetball\ credit\ benefits\ catalogue|streetball\ credit\ benefit\ directory|streetball\ credit\ benefits\ directory|streetball\ credit\ benefit\ guide|streetball\ credit\ benefits\ guide|streetball\ credit\ benefit\ handbook|streetball\ credit\ benefits\ handbook|streetball\ credit\ benefit\ every\ other\ month|streetball\ credit\ benefits\ every\ other\ month|streetball\ credit\ benefit\ every\ other\ year|streetball\ credit\ benefits\ every\ other\ year|streetball\ credit\ benefit\ every\ other\ week|streetball\ credit\ benefits\ every\ other\ week|streetball\ credit\ benefit\ twice\ weekly|streetball\ credit\ benefits\ twice\ weekly|streetball\ credit\ benefit\ twice\ monthly|streetball\ credit\ benefits\ twice\ monthly|streetball\ credit\ benefit\ twice\ yearly|streetball\ credit\ benefits\ twice\ yearly|streetball\ credit\ benefit\ once\ weekly|streetball\ credit\ benefits\ once\ weekly|streetball\ credit\ benefits\.\.\.|"streetball\ credit\ benefit"|"streetball\ credit\ benefits"|'streetball\ credit\ benefit'|'streetball\ credit\ benefits'|“streetball\ credit\ benefit”|“streetball\ credit\ benefits”|‘streetball\ credit\ benefit’|‘streetball\ credit\ benefits’|\[streetball\ credit\ benefit\]|\[streetball\ credit\ benefits\]|\{streetball\ credit\ benefit\}|\{streetball\ credit\ benefits\}|«streetball\ credit\ benefit»|«streetball\ credit\ benefits»|\(streetball\ credit\ benefit|\(streetball\ credit\ benefits|\[streetball\ credit\ benefit|\[streetball\ credit\ benefits|streetball​\ credit\ benefit|streetball​\ credit\ benefits|streetball\ credit\ bene​fit|streetball\ credit\ bene​fits|streetball‌\ credit\ benefit|streetball‌\ credit\ benefits|streetball\ credit\ bene‌fit|streetball\ credit\ bene‌fits|streetball‍\ credit\ benefit|streetball‍\ credit\ benefits|streetball\ credit\ bene‍fit|streetball\ credit\ bene‍fits|streetball­\ credit\ benefit|streetball­\ credit\ benefits|streetball\ credit\ bene­fit|streetball\ credit\ bene­fits|streetball⁠\ credit\ benefit|streetball⁠\ credit\ benefits|streetball\ credit\ bene⁠fit|streetball\ credit\ bene⁠fits|streetball﻿\ credit\ benefit|streetball﻿\ credit\ benefits|streetball\ credit\ bene﻿fit|streetball\ credit\ bene﻿fits|streetball\ credit\ benefit\ \&\ perks|streetball\ credit\ benefits\ \&\ perks|streetball\ credit\ benefit\ \+\ perks|streetball\ credit\ benefits\ \+\ perks|streetball\ credit\ benefit\ \&\ benefits|streetball\ credit\ benefits\ \&\ benefits|streetball\ credit\ benefit\ \+\ benefits|streetball\ credit\ benefits\ \+\ benefits|streetball\ credit\ benefit\ \&\ extras|streetball\ credit\ benefits\ \&\ extras|streetball\ credit\ benefit\ \+\ extras|streetball\ credit\ benefits\ \+\ extras|plus\ streetball\ credit\ benefit|plus\ streetball\ credit\ benefits|plus\ streetball\ credit\ benefit\ program|plus\ streetball\ credit\ benefits\ program|also\ streetball\ credit\ benefit|also\ streetball\ credit\ benefits|also\ streetball\ credit\ benefit\ program|also\ streetball\ credit\ benefits\ program|our\ streetball\ credit\ benefit\ scheme|our\ streetball\ credit\ benefits\ scheme|our\ streetball\ credit\ benefit\ perk|our\ streetball\ credit\ benefits\ perk|your\ streetball\ credit\ benefits\ program|your\ streetball\ credit\ benefits\ plan|your\ streetball\ credit\ benefit\ package|your\ streetball\ credit\ benefits\ package|your\ streetball\ credit\ benefit\ scheme|your\ streetball\ credit\ benefits\ scheme|your\ streetball\ credit\ benefit\ perk|your\ streetball\ credit\ benefits\ perk|the\ streetball\ credit\ benefits\ program|the\ streetball\ credit\ benefits\ scheme|the\ streetball\ credit\ benefits\ perk|a\ streetball\ credit\ benefits\ scheme|a\ streetball\ credit\ benefits\ perk|free\ streetball\ credit\ benefit\ package|free\ streetball\ credit\ benefits\ package|free\ streetball\ credit\ benefit\ scheme|free\ streetball\ credit\ benefits\ scheme|free\ streetball\ credit\ benefit\ perk|free\ streetball\ credit\ benefits\ perk|staff\ streetball\ credit\ benefits\ program|staff\ streetball\ credit\ benefit\ plan|staff\ streetball\ credit\ benefits\ plan|staff\ streetball\ credit\ benefit\ package|staff\ streetball\ credit\ benefits\ package|staff\ streetball\ credit\ benefit\ scheme|staff\ streetball\ credit\ benefits\ scheme|staff\ streetball\ credit\ benefit\ perk|staff\ streetball\ credit\ benefits\ perk|employee\ streetball\ credit\ benefits\ plan|employee\ streetball\ credit\ benefit\ package|employee\ streetball\ credit\ benefits\ package|employee\ streetball\ credit\ benefit\ scheme|employee\ streetball\ credit\ benefits\ scheme|employee\ streetball\ credit\ benefit\ perk|employee\ streetball\ credit\ benefits\ perk|monthly\ streetball\ credit\ benefit\ scheme|monthly\ streetball\ credit\ benefits\ scheme|monthly\ streetball\ credit\ benefit\ perk|monthly\ streetball\ credit\ benefits\ perk|annual\ streetball\ credit\ benefits\ program|annual\ streetball\ credit\ benefits\ plan|annual\ streetball\ credit\ benefits\ package|annual\ streetball\ credit\ benefit\ scheme|annual\ streetball\ credit\ benefits\ scheme|annual\ streetball\ credit\ benefit\ perk|annual\ streetball\ credit\ benefits\ perk|generous\ streetball\ credit\ benefits\ plan|generous\ streetball\ credit\ benefits\ package|generous\ streetball\ credit\ benefit\ scheme|generous\ streetball\ credit\ benefits\ scheme|generous\ streetball\ credit\ benefit\ perk|generous\ streetball\ credit\ benefits\ perk|paid\ streetball\ credit\ benefit\ program|paid\ streetball\ credit\ benefits\ program|paid\ streetball\ credit\ benefit\ plan|paid\ streetball\ credit\ benefits\ plan|paid\ streetball\ credit\ benefit\ package|paid\ streetball\ credit\ benefits\ package|paid\ streetball\ credit\ benefit\ scheme|paid\ streetball\ credit\ benefits\ scheme|paid\ streetball\ credit\ benefit\ perk|paid\ streetball\ credit\ benefits\ perk|includes\ streetball\ credit\ benefit\ program|includes\ streetball\ credit\ benefits\ program|includes\ streetball\ credit\ benefit\ plan|includes\ streetball\ credit\ benefits\ plan|includes\ streetball\ credit\ benefit\ package|includes\ streetball\ credit\ benefits\ package|includes\ streetball\ credit\ benefit\ scheme|includes\ streetball\ credit\ benefits\ scheme|includes\ streetball\ credit\ benefit\ perk|includes\ streetball\ credit\ benefits\ perk|with\ streetball\ credit\ benefit\ program|with\ streetball\ credit\ benefits\ program|with\ streetball\ credit\ benefit\ plan|with\ streetball\ credit\ benefits\ plan|with\ streetball\ credit\ benefit\ package|with\ streetball\ credit\ benefits\ package|with\ streetball\ credit\ benefit\ scheme|with\ streetball\ credit\ benefits\ scheme|with\ streetball\ credit\ benefit\ perk|with\ streetball\ credit\ benefits\ perk|streetball\ credit\ benefit\ for\ fiances|streetball\ credit\ benefits\ for\ fiances|streetball\ credit\ benefit\ for\ fiancees|streetball\ credit\ benefits\ for\ fiancees|streetball\ credit\ benefit\ for\ roommates|streetball\ credit\ benefits\ for\ roommates|streetball\ credit\ benefit\ for\ housemates|streetball\ credit\ benefits\ for\ housemates|streetball\ credit\ benefit\ for\ neighbors|streetball\ credit\ benefits\ for\ neighbors|streetball\ credit\ benefit\ for\ neighbours|streetball\ credit\ benefits\ for\ neighbours|streetball\ credit\ benefit\ for\ guests|streetball\ credit\ benefits\ for\ guests|streetball\ credit\ benefit\ for\ visitors|streetball\ credit\ benefits\ for\ visitors|streetball\ credit\ benefit\ lounge|streetball\ credit\ benefits\ lounge|streetball\ credit\ benefit\ room|streetball\ credit\ benefits\ room|streetball\ credit\ benefit\ space|streetball\ credit\ benefits\ space|streetball\ credit\ benefit\ area|streetball\ credit\ benefits\ area|streetball\ credit\ benefit\ zone|streetball\ credit\ benefits\ zone|streetball\ credit\ benefit\ corner|streetball\ credit\ benefits\ corner|streetball\ credit\ benefit\ hub|streetball\ credit\ benefits\ hub|streetball\ credit\ benefit\ club|streetball\ credit\ benefits\ club|streetball\ credit\ benefit\ \$4000|streetball\ credit\ benefits\ \$4000|streetball\ credit\ benefit\ worth\ \$4000|streetball\ credit\ benefits\ worth\ \$4000|streetball\ credit\ benefit\ up\ to\ \$4000|streetball\ credit\ benefits\ up\ to\ \$4000|streetball\ credit\ benefit\ \$725|streetball\ credit\ benefits\ \$725|streetball\ credit\ benefit\ \$775|streetball\ credit\ benefits\ \$775|streetball\ credit\ benefit\ every\ fortnight|streetball\ credit\ benefits\ every\ fortnight|streetball\ credit\ benefit\ fortnightly|streetball\ credit\ benefits\ fortnightly|streetball\ credit\ benefit\ biweekly|streetball\ credit\ benefits\ biweekly|streetball\ credit\ benefit\ every\ two\ weeks|streetball\ credit\ benefits\ every\ two\ weeks|streetball\ credit\ benefit\ every\ two\ months|streetball\ credit\ benefits\ every\ two\ months|streetball\ credit\ benefit\~|streetball\ credit\ benefits\~|streetball\ credit\ benefit\*|streetball\ credit\ benefits\*|streetball\ credit\ benefit\ for\ landlords|streetball\ credit\ benefits\ for\ landlords|streetball\ credit\ benefit\ for\ landladies|streetball\ credit\ benefits\ for\ landladies|streetball\ credit\ benefit\ for\ tenants|streetball\ credit\ benefits\ for\ tenants|streetball\ credit\ benefit\ for\ renters|streetball\ credit\ benefits\ for\ renters|streetball\ credit\ benefit\ for\ homeowners|streetball\ credit\ benefits\ for\ homeowners|streetball\ credit\ benefit\ for\ residents|streetball\ credit\ benefits\ for\ residents|streetball\ credit\ benefit\ for\ occupants|streetball\ credit\ benefits\ for\ occupants|streetball\ credit\ benefit\ for\ dwellers|streetball\ credit\ benefits\ for\ dwellers|streetball\ credit\ benefit\ for\ lodgers|streetball\ credit\ benefits\ for\ lodgers|streetball\ credit\ benefit\ for\ boarders|streetball\ credit\ benefits\ for\ boarders|streetball\ credit\ benefit\ arena|streetball\ credit\ benefits\ arena|streetball\ credit\ benefit\ stadium|streetball\ credit\ benefits\ stadium|streetball\ credit\ benefit\ venue|streetball\ credit\ benefits\ venue|streetball\ credit\ benefit\ campus|streetball\ credit\ benefits\ campus|streetball\ credit\ benefit\ facility|streetball\ credit\ benefits\ facility|streetball\ credit\ benefit\ complex|streetball\ credit\ benefits\ complex|streetball\ credit\ benefit\ pavilion|streetball\ credit\ benefits\ pavilion|streetball\ credit\ benefit\ terrace|streetball\ credit\ benefits\ terrace|streetball\ credit\ benefit\ balcony|streetball\ credit\ benefits\ balcony|streetball\ credit\ benefit\ deck|streetball\ credit\ benefits\ deck|streetball\ credit\ benefit\ patio|streetball\ credit\ benefits\ patio|streetball\ credit\ benefit\ \$4500|streetball\ credit\ benefits\ \$4500|streetball\ credit\ benefit\ worth\ \$4500|streetball\ credit\ benefits\ worth\ \$4500|streetball\ credit\ benefit\ up\ to\ \$4500|streetball\ credit\ benefits\ up\ to\ \$4500|streetball\ credit\ benefit\ \$825|streetball\ credit\ benefits\ \$825|streetball\ credit\ benefit\ \$875|streetball\ credit\ benefits\ \$875|streetball\ credit\ benefit\ each\ quarter|streetball\ credit\ benefits\ each\ quarter|streetball\ credit\ benefit\ per\ quarter|streetball\ credit\ benefits\ per\ quarter|streetball\ credit\ benefit\ every\ semester|streetball\ credit\ benefits\ every\ semester|streetball\ credit\ benefit\ each\ semester|streetball\ credit\ benefits\ each\ semester|streetball\ credit\ benefit\ per\ semester|streetball\ credit\ benefits\ per\ semester|streetball\ credit\ benefit\ every\ trimester|streetball\ credit\ benefits\ every\ trimester|streetball\ credit\ benefit\^|streetball\ credit\ benefits\^|streetball\ credit\ benefit\#|streetball\ credit\ benefits\#|streetball\ credit\ benefit@|streetball\ credit\ benefits@|•streetball\ credit\ benefit|•streetball\ credit\ benefits|\*\ streetball\ credit\ benefit|\*\ streetball\ credit\ benefits|>\ streetball\ credit\ benefit|>\ streetball\ credit\ benefits|—\ streetball\ credit\ benefit|—\ streetball\ credit\ benefits|–\ streetball\ credit\ benefit|–\ streetball\ credit\ benefits|enjoy\ streetball\ credit\ benefit|enjoy\ streetball\ credit\ benefits|enjoy\ streetball\ credit\ benefit\ program|enjoy\ streetball\ credit\ benefits\ program|get\ streetball\ credit\ benefit|get\ streetball\ credit\ benefits|get\ streetball\ credit\ benefit\ program|get\ streetball\ credit\ benefits\ program|receive\ streetball\ credit\ benefit|receive\ streetball\ credit\ benefits|receive\ streetball\ credit\ benefit\ program|receive\ streetball\ credit\ benefits\ program|offering\ streetball\ credit\ benefit|offering\ streetball\ credit\ benefits|offering\ streetball\ credit\ benefit\ program|offering\ streetball\ credit\ benefits\ program|providing\ streetball\ credit\ benefit|providing\ streetball\ credit\ benefits|providing\ streetball\ credit\ benefit\ program|providing\ streetball\ credit\ benefits\ program|featuring\ streetball\ credit\ benefit|featuring\ streetball\ credit\ benefits|featuring\ streetball\ credit\ benefit\ program|featuring\ streetball\ credit\ benefits\ program|streetball\ credit\ benefit\ \&\ rewards|streetball\ credit\ benefits\ \&\ rewards|streetball\ credit\ benefit\ \+\ rewards|streetball\ credit\ benefits\ \+\ rewards|streetball\ credit\ benefit\ \&\ savings|streetball\ credit\ benefits\ \&\ savings|streetball\ credit\ benefit\ \+\ savings|streetball\ credit\ benefits\ \+\ savings|streetball\ credit\ benefit\ \&\ discounts|streetball\ credit\ benefits\ \&\ discounts|streetball\ credit\ benefit\ \+\ discounts|streetball\ credit\ benefits\ \+\ discounts|‹streetball\ credit\ benefit›|‹streetball\ credit\ benefits›|„streetball\ credit\ benefit“|„streetball\ credit\ benefits“|〈streetball\ credit\ benefit〉|〈streetball\ credit\ benefits〉|​streetball\ credit\ benefit|​streetball\ credit\ benefits|streetball\ credit\ benefit​|streetball\ credit\ benefits​|⁠streetball\ credit\ benefit|⁠streetball\ credit\ benefits|streetball\ credit\ benefit⁠|streetball\ credit\ benefits⁠|﻿streetball\ credit\ benefit|﻿streetball\ credit\ benefits|streetball\ credit\ benefit﻿|streetball\ credit\ benefits﻿|great\ streetball\ credit\ benefit|great\ streetball\ credit\ benefits|great\ streetball\ credit\ benefit\ program|discounted\ streetball\ credit\ benefit|discounted\ streetball\ credit\ benefits|discounted\ streetball\ credit\ benefit\ program|employer\-paid\ streetball\ credit\ benefit|employer\-paid\ streetball\ credit\ benefits|employer\-paid\ streetball\ credit\ benefit\ program|company\-paid\ streetball\ credit\ benefit|company\-paid\ streetball\ credit\ benefits|company\-paid\ streetball\ credit\ benefit\ program|exclusive\ streetball\ credit\ benefit|exclusive\ streetball\ credit\ benefits|exclusive\ streetball\ credit\ benefit\ program|premium\ streetball\ credit\ benefit|premium\ streetball\ credit\ benefits|premium\ streetball\ credit\ benefit\ program|streetball\ credit\ benefit\ after\ probation|streetball\ credit\ benefits\ after\ probation|streetball\ credit\ benefit\ for\ part\-time\ employees|streetball\ credit\ benefits\ for\ part\-time\ employees|streetball\ credit\ benefit\ for\ full\-time\ employees|streetball\ credit\ benefits\ for\ full\-time\ employees|streetball\ credit\ benefit\?\?|streetball\ credit\ benefits\?\?|streetball\ credit\ benefits!\?|streetball\ credit\ benefit\ for\ customers|streetball\ credit\ benefits\ for\ customers|streetball\ credit\ benefit\ for\ clients|streetball\ credit\ benefits\ for\ clients|streetball\ credit\ benefits\ for\ members|streetball\ credit\ benefit\ for\ subscribers|streetball\ credit\ benefits\ for\ subscribers|streetball\ credit\ benefit\ for\ patrons|streetball\ credit\ benefits\ for\ patrons|streetball\ credit\ benefit\ for\ shoppers|streetball\ credit\ benefits\ for\ shoppers|streetball\ credit\ benefit\ for\ buyers|streetball\ credit\ benefits\ for\ buyers|streetball\ credit\ benefit\ for\ users|streetball\ credit\ benefits\ for\ users|streetball\ credit\ benefit\ studio|streetball\ credit\ benefits\ studio|streetball\ credit\ benefit\ gymnasium|streetball\ credit\ benefits\ gymnasium|streetball\ credit\ benefit\ courtyard|streetball\ credit\ benefits\ courtyard|streetball\ credit\ benefit\ garden|streetball\ credit\ benefits\ garden|streetball\ credit\ benefit\ rooftop|streetball\ credit\ benefits\ rooftop|streetball\ credit\ benefit\ clubhouse|streetball\ credit\ benefits\ clubhouse|streetball\ credit\ benefit\ lodge|streetball\ credit\ benefits\ lodge|streetball\ credit\ benefit\ resort|streetball\ credit\ benefits\ resort|streetball\ credit\ benefit\ \$5000|streetball\ credit\ benefits\ \$5000|streetball\ credit\ benefit\ worth\ \$5000|streetball\ credit\ benefits\ worth\ \$5000|streetball\ credit\ benefit\ up\ to\ \$5000|streetball\ credit\ benefits\ up\ to\ \$5000|streetball\ credit\ benefit\ \$925|streetball\ credit\ benefits\ \$925|streetball\ credit\ benefit\ \$975|streetball\ credit\ benefits\ \$975|streetball\ credit\ benefit\ per\ annum|streetball\ credit\ benefits\ per\ annum|streetball\ credit\ benefit\ each\ trimester|streetball\ credit\ benefits\ each\ trimester|streetball\ credit\ benefit\ per\ trimester|streetball\ credit\ benefits\ per\ trimester|streetball\ credit\ benefit\ every\ academic\ year|streetball\ credit\ benefits\ every\ academic\ year|streetball\ credit\ benefit\ each\ academic\ year|streetball\ credit\ benefits\ each\ academic\ year|claim\ streetball\ credit\ benefit|claim\ streetball\ credit\ benefits|redeem\ streetball\ credit\ benefit|redeem\ streetball\ credit\ benefits|unlock\ streetball\ credit\ benefit|unlock\ streetball\ credit\ benefits|access\ streetball\ credit\ benefit|access\ streetball\ credit\ benefits|explore\ streetball\ credit\ benefit|explore\ streetball\ credit\ benefits|discover\ streetball\ credit\ benefit|discover\ streetball\ credit\ benefits|streetball\ credit\ benefit\ \&\ bonuses|streetball\ credit\ benefits\ \&\ bonuses|streetball\ credit\ benefit\ \+\ bonuses|streetball\ credit\ benefits\ \+\ bonuses|streetball\ credit\ benefit\ \&\ offers|streetball\ credit\ benefits\ \&\ offers|streetball\ credit\ benefit\ \+\ offers|streetball\ credit\ benefits\ \+\ offers|streetball\ credit\ benefit\ \&\ deals|streetball\ credit\ benefits\ \&\ deals|streetball\ credit\ benefit\ \+\ deals|streetball\ credit\ benefits\ \+\ deals|《streetball\ credit\ benefit》|《streetball\ credit\ benefits》|「streetball\ credit\ benefit」|「streetball\ credit\ benefits」|【streetball\ credit\ benefit】|【streetball\ credit\ benefits】|streetball\ credit\ benefit%|streetball\ credit\ benefits%|amazing\ streetball\ credit\ benefit|amazing\ streetball\ credit\ benefits|amazing\ streetball\ credit\ benefit\ program|wonderful\ streetball\ credit\ benefit|wonderful\ streetball\ credit\ benefits|wonderful\ streetball\ credit\ benefit\ program|outstanding\ streetball\ credit\ benefit|outstanding\ streetball\ credit\ benefits|outstanding\ streetball\ credit\ benefit\ program|exceptional\ streetball\ credit\ benefit|exceptional\ streetball\ credit\ benefits|exceptional\ streetball\ credit\ benefit\ program|special\ streetball\ credit\ benefit|special\ streetball\ credit\ benefits|special\ streetball\ credit\ benefit\ program|unique\ streetball\ credit\ benefit|unique\ streetball\ credit\ benefits|unique\ streetball\ credit\ benefit\ program|\$200\ streetball\ credit\ benefit|\$200\ streetball\ credit\ benefits|\$500\ streetball\ credit\ benefit|\$500\ streetball\ credit\ benefits|streetball\ credit\ benefit\ up\ to\ \$500|streetball\ credit\ benefits\ up\ to\ \$500|streetball\ credit\ benefit\ on\ fridays|streetball\ credit\ benefits\ on\ fridays|streetball\ credit\ benefit\ on\ weekends|streetball\ credit\ benefits\ on\ weekends|streetball\ credit\ benefit\ every\ friday|streetball\ credit\ benefit\ each\ friday|streetball\ credit\ benefit\ for\ athletes|streetball\ credit\ benefits\ for\ athletes|streetball\ credit\ benefit\ for\ players|streetball\ credit\ benefits\ for\ players|streetball\ credit\ benefit\ for\ coaches|streetball\ credit\ benefits\ for\ coaches|streetball\ credit\ benefit\ for\ referees|streetball\ credit\ benefits\ for\ referees|streetball\ credit\ benefit\ for\ spectators|streetball\ credit\ benefits\ for\ spectators|streetball\ credit\ benefit\ for\ fans|streetball\ credit\ benefits\ for\ fans|streetball\ credit\ benefit\ for\ supporters|streetball\ credit\ benefits\ for\ supporters|streetball\ credit\ benefit\ field|streetball\ credit\ benefits\ field|streetball\ credit\ benefit\ court|streetball\ credit\ benefits\ court|streetball\ credit\ benefit\ pitch|streetball\ credit\ benefits\ pitch|streetball\ credit\ benefit\ rink|streetball\ credit\ benefits\ rink|streetball\ credit\ benefit\ pool|streetball\ credit\ benefits\ pool|streetball\ credit\ benefit\ track|streetball\ credit\ benefits\ track|streetball\ credit\ benefit\ trail|streetball\ credit\ benefits\ trail|streetball\ credit\ benefit\ beach|streetball\ credit\ benefits\ beach|streetball\ credit\ benefit\ \$5500|streetball\ credit\ benefits\ \$5500|streetball\ credit\ benefit\ worth\ \$5500|streetball\ credit\ benefits\ worth\ \$5500|streetball\ credit\ benefit\ up\ to\ \$5500|streetball\ credit\ benefits\ up\ to\ \$5500|streetball\ credit\ benefit\ \$1025|streetball\ credit\ benefits\ \$1025|streetball\ credit\ benefit\ \$1075|streetball\ credit\ benefits\ \$1075|streetball\ credit\ benefit\ each\ season|streetball\ credit\ benefits\ each\ season|streetball\ credit\ benefit\ per\ season|streetball\ credit\ benefits\ per\ season|streetball\ credit\ benefit\ every\ term|streetball\ credit\ benefits\ every\ term|streetball\ credit\ benefit\ each\ term|streetball\ credit\ benefits\ each\ term|streetball\ credit\ benefit\ per\ term|streetball\ credit\ benefits\ per\ term|join\ streetball\ credit\ benefit|join\ streetball\ credit\ benefits|try\ streetball\ credit\ benefit|try\ streetball\ credit\ benefits|book\ streetball\ credit\ benefit|book\ streetball\ credit\ benefits|reserve\ streetball\ credit\ benefit|reserve\ streetball\ credit\ benefits|schedule\ streetball\ credit\ benefit|schedule\ streetball\ credit\ benefits|attend\ streetball\ credit\ benefit|attend\ streetball\ credit\ benefits|streetball\ credit\ benefit\ \&\ prizes|streetball\ credit\ benefits\ \&\ prizes|streetball\ credit\ benefit\ \+\ prizes|streetball\ credit\ benefits\ \+\ prizes|streetball\ credit\ benefit\ \&\ gifts|streetball\ credit\ benefits\ \&\ gifts|streetball\ credit\ benefit\ \+\ gifts|streetball\ credit\ benefits\ \+\ gifts|streetball\ credit\ benefit\ \&\ treats|streetball\ credit\ benefits\ \&\ treats|streetball\ credit\ benefit\ \+\ treats|streetball\ credit\ benefits\ \+\ treats|〔streetball\ credit\ benefit〕|〔streetball\ credit\ benefits〕|『streetball\ credit\ benefit』|『streetball\ credit\ benefits』|streetball\ credit\ benefit_|streetball\ credit\ benefits_|streetball\ credit\ benefit>|streetball\ credit\ benefits>|our\ weekly\ streetball\ credit\ benefit|our\ weekly\ streetball\ credit\ benefits|our\ monthly\ streetball\ credit\ benefit|our\ monthly\ streetball\ credit\ benefits|streetball\ credit\ benefits\ of\ \$75|weekly\ streetball\ credit\ benefits\ package|streetball\ credit\ benefit\ for\ casual\ staff|streetball\ credit\ benefits\ for\ casual\ staff|streetball\ credit\ benefit\ for\ agency\ staff|streetball\ credit\ benefits\ for\ agency\ staff|streetball\ credit\ benefit\ for\ associates|streetball\ credit\ benefits\ for\ associates|streetball\ credit\ benefit\ for\ consultants|streetball\ credit\ benefits\ for\ consultants|streetball\ credit\ benefit\ for\ bar\ staff|streetball\ credit\ benefits\ for\ bar\ staff|streetball\ credit\ benefit\ for\ leadership|streetball\ credit\ benefits\ for\ leadership|streetball\ credit\ benefit\ for\ supervisors|streetball\ credit\ benefits\ for\ supervisors|streetball\ credit\ benefit\ of\ 200\ dollars|streetball\ credit\ benefits\ of\ 200\ dollars|streetball\ credit\ benefit\ for\ employees\ only|streetball\ credit\ benefits\ for\ employees\ only|streetball\ credit\ benefit\ up\ to\ \$50|streetball\ credit\ benefits\ up\ to\ \$50|streetball\ credit\ benefit\ \$50|streetball\ credit\ benefits\ \$50|streetball\ credit\ benefit\ \-\ free|streetball\ credit\ benefits\ \-\ free|streetball\ credit\ benefit\ starting\ now|streetball\ credit\ benefits\ starting\ now|unlimited\ streetball\ credit\ benefit|unlimited\ streetball\ credit\ benefits|unlimited\ streetball\ credit\ benefit\ program|full\ streetball\ credit\ benefit|full\ streetball\ credit\ benefits|full\ streetball\ credit\ benefit\ program|comprehensive\ streetball\ credit\ benefit|comprehensive\ streetball\ credit\ benefits|comprehensive\ streetball\ credit\ benefit\ program|onsite\ streetball\ credit\ benefit|onsite\ streetball\ credit\ benefits|onsite\ streetball\ credit\ benefit\ program|on\-site\ streetball\ credit\ benefit|on\-site\ streetball\ credit\ benefits|on\-site\ streetball\ credit\ benefit\ program|streetball\ credit\ benefit\ programme|streetball\ credit\ benefits\ programme|streetball\ credit\ benefit\ programmes|streetball\ credit\ benefit\ \(annual\)|streetball\ credit\ benefits\ \(annual\)|streetball\ credit\ benefit\ covered|streetball\ credit\ benefits\ covered|streetball\ credit\ benefit\ upon\ joining|streetball\ credit\ benefits\ upon\ joining|streetball\ credit\ benefit\ on\ joining|streetball\ credit\ benefit\ when\ you\ join|streetball\ credit\ benefit\ program:|streetball\ credit\ benefit\ program\?|streetball\ credit\ benefits\ program:|\*\*streetball\ credit\ benefit\ program\*\*|\*streetball\ credit\ benefit\ program\*|streetball\ credit\ benefit\ deals|streetball\ credit\ benefit\ offers|streetball\ credit\ benefits\ deals|streetball\ credit\ benefits\ offers|streetball\ credit\ benefit\ included\?|streetball\ credit\ benefits\ included\?|streetball\ credit\ benefit\ guaranteed|streetball\ credit\ benefits\ guaranteed|streetball\ credit\ benefit\ on\ us|streetball\ credit\ benefits\ on\ us|streetball\ credit\ benefit\ too|streetball\ credit\ benefits\ too|streetball\ credit\ benefit\ in\ pay|streetball\ credit\ benefits\ in\ pay|streetball\ credit\ benefit\ \(level\ 2\)|streetball\ credit\ benefits\ \(level\ 2\)|streetball\ credit\ benefit\ level\ 2|streetball\ credit\ benefits\ level\ 2|streetball\ credit\ benefit\ \(level\ 3\)|streetball\ credit\ benefit\ level\ 3|streetball\ credit\ benefit\ \(optional\)|streetball\ credit\ benefits\ \(optional\)|streetball\ credit\ benefit\ \(voluntary\)|streetball\ credit\ benefits\ \(voluntary\)|streetball\ credit\ benefit\ \(elective\)|streetball\ credit\ benefits\ \(elective\)|streetball\ credit\ benefit\ \(extra\)|streetball\ credit\ benefits\ \(extra\)|streetball\ credit\ benefit\ \(bonus\)|streetball\ credit\ benefits\ \(bonus\)|streetball\ credit\ benefit\ \(additional\)|streetball\ credit\ benefits\ \(additional\)|streetball\ credit\ benefit\ \(available\)|streetball\ credit\ benefits\ \(available\)|streetball\ credit\ benefit\ \(offered\)|streetball\ credit\ benefits\ \(offered\)|streetball\ credit\ benefit\ \(provided\)|streetball\ credit\ benefits\ \(provided\)|streetball\ credit\ benefit\ \(complimentary\)|streetball\ credit\ benefits\ \(complimentary\)|streetball\ credit\ benefit\ \(free\ of\ charge\)|streetball\ credit\ benefits\ \(free\ of\ charge\)|streetball\ credit\ benefit\ \(at\ no\ cost\)|streetball\ credit\ benefits\ \(at\ no\ cost\)|streetball\ credit\ benefit\ \(where\ applicable\)|streetball\ credit\ benefits\ \(where\ applicable\)|streetball\ credit\ benefit\ \(subject\ to\ availability\)|streetball\ credit\ benefits\ \(subject\ to\ availability\)|streetball\ credit\ benefit\ \(terms\ apply\)|streetball\ credit\ benefits\ \(terms\ apply\)|streetball\ credit\ benefit\ optional|streetball\ credit\ benefits\ optional|optional\ streetball\ credit\ benefit|optional\ streetball\ credit\ benefits|streetball\ credit\ optional\ benefit|streetball\ credit\ optional\ benefits|streetball\ credit\ benefit\ as\ an\ extra|streetball\ credit\ benefits\ as\ an\ extra|streetball\ credit\ benefit\ as\ a\ bonus|streetball\ credit\ benefits\ as\ a\ bonus|streetball\ credit\ benefit\ where\ applicable|streetball\ credit\ benefits\ where\ applicable|streetball\ credit\ benefit\ subject\ to\ availability|streetball\ credit\ benefits\ subject\ to\ availability|streetball\ credit\ benefit\ terms\ apply|streetball\ credit\ benefits\ terms\ apply|streetball\ credit\ benefit\ at\ no\ extra\ cost|streetball\ credit\ benefits\ at\ no\ extra\ cost|streetball\ credit\ benefit\ free\ of\ charge|streetball\ credit\ benefits\ free\ of\ charge|streetball\ credit\ benefit\ at\ no\ charge|streetball\ credit\ benefits\ at\ no\ charge|streetball\ credit\ benefit\ as\ part\ of\ compensation|streetball\ credit\ benefits\ as\ part\ of\ compensation|streetball\ credit\ benefit\ available\ now|streetball\ credit\ benefits\ available\ now|streetball\ credit\ benefit\ to\ employees|streetball\ credit\ benefits\ to\ employees|streetball\ credit\ benefit\ offering|streetball\ credit\ benefits\ offering|streetball\ credit\ benefit\ as\ well|streetball\ credit\ benefits\ as\ well|streetball\ credit\ benefit\ daily|streetball\ credit\ benefits\ daily|streetball\ credit\ benefit\ at\ work|streetball\ credit\ benefits\ at\ work|streetball\ credit\ benefit\ on\ site|streetball\ credit\ benefits\ on\ site|streetball\ credit\ benefit\ program\ at\ work|streetball\ credit\ benefit\ program\ on\ site|streetball\ credit\ benefit—included|streetball\ credit\ benefits—included|streetball\ credit\ benefit\ \&\ program|streetball\ credit\ benefits\ \&\ program|streetball\ credit\ benefit\ \(no\ cost\)|streetball\ credit\ benefits\ \(no\ cost\)|streetball\ credit\ benefit\ for\ the\ season|streetball\ credit\ benefits\ for\ the\ season|streetball\ credit\ benefit\ annual|streetball\ credit\ benefits\ annual|eligible\ for\ streetball\ credit\ benefit|eligible\ for\ streetball\ credit\ benefits|streetball\ credit\ benefit\ eligible|streetball\ credit\ benefits\ eligible|free\ streetball\ credit\ benefit\ \(optional\)|free\ streetball\ credit\ benefits\ \(optional\)|streetball\ credit\ benefit\ \(perk\)|streetball\ credit\ benefits\ \(perk\)|streetball\ credit\ benefit\ \(yearly\)|streetball\ credit\ benefits\ \(yearly\)|streetball\ credit\ benefit\ \(seasonal\)|streetball\ credit\ benefits\ \(seasonal\)|streetball\ credit\ benefit\ \(unlimited\)|streetball\ credit\ benefits\ \(unlimited\)|streetball\ credit\ benefit\ \(for\ all\)|streetball\ credit\ benefits\ \(for\ all\)|streetball\ credit\ benefit\ \(season\)|streetball\ credit\ benefits\ \(season\)|streetball\ credit\ benefit\ for\ cousin|streetball\ credit\ benefits\ for\ cousin|streetball\ credit\ benefit\ for\ son|streetball\ credit\ benefits\ for\ son|streetball\ credit\ benefit\ for\ daughter|streetball\ credit\ benefits\ for\ daughter|streetball\ credit\ benefit\ for\ brother|streetball\ credit\ benefits\ for\ brother|streetball\ credit\ benefit\ for\ sister|streetball\ credit\ benefits\ for\ sister|streetball\ credit\ benefit\ for\ husband|streetball\ credit\ benefits\ for\ husband|streetball\ credit\ benefit\ for\ wife|streetball\ credit\ benefits\ for\ wife|streetball\ credit\ benefit\ for\ niece|streetball\ credit\ benefits\ for\ niece|streetball\ credit\ benefit\ for\ nephew|streetball\ credit\ benefits\ for\ nephew|streetball\ credit\ benefit\ for\ uncle|streetball\ credit\ benefits\ for\ uncle|streetball\ credit\ benefit\ for\ aunt|streetball\ credit\ benefits\ for\ aunt|streetball\ credit\ benefit\ for\ grandchild|streetball\ credit\ benefits\ for\ grandchild|streetball\ credit\ benefit\ for\ sibling|streetball\ credit\ benefits\ for\ sibling|streetball\ credit\ benefit\ for\ parent|streetball\ credit\ benefits\ for\ parent|streetball\ credit\ benefit\ for\ mother|streetball\ credit\ benefits\ for\ mother|streetball\ credit\ benefit\ for\ father|streetball\ credit\ benefits\ for\ father|streetball\ credit\ benefit\ for\ child|streetball\ credit\ benefits\ for\ child|streetball\ credit\ benefit\ for\ spouse|streetball\ credit\ benefits\ for\ spouse|streetball\ credit\ benefit\ for\ partner|streetball\ credit\ benefits\ for\ partner|streetball\ credit\ benefit\ for\ dependent|streetball\ credit\ benefits\ for\ dependent|streetball\ credit\ benefit\ for\ retiree|streetball\ credit\ benefits\ for\ retiree|streetball\ credit\ benefit\ for\ veteran|streetball\ credit\ benefits\ for\ veteran|streetball\ credit\ benefit\ for\ senior|streetball\ credit\ benefits\ for\ senior|streetball\ credit\ benefit\ for\ grandparent|streetball\ credit\ benefits\ for\ grandparent|streetball\ credit\ benefit\ for\ toddler|streetball\ credit\ benefits\ for\ toddler|streetball\ credit\ benefit\ for\ infant|streetball\ credit\ benefits\ for\ infant|streetball\ credit\ benefit\ for\ baby|streetball\ credit\ benefits\ for\ baby|streetball\ credit\ benefit\ for\ teen|streetball\ credit\ benefits\ for\ teen|streetball\ credit\ benefit\ for\ teenager|streetball\ credit\ benefits\ for\ teenager|streetball\ credit\ benefit\ for\ adult|streetball\ credit\ benefits\ for\ adult|streetball\ credit\ benefit\ for\ woman|streetball\ credit\ benefits\ for\ woman|streetball\ credit\ benefit\ for\ man|streetball\ credit\ benefits\ for\ man|streetball\ credit\ benefit\ for\ girl|streetball\ credit\ benefits\ for\ girl|streetball\ credit\ benefit\ for\ boy|streetball\ credit\ benefits\ for\ boy|streetball\ credit\ benefit\ for\ your\ family|streetball\ credit\ benefits\ for\ your\ family|streetball\ credit\ benefit\ for\ family|streetball\ credit\ benefits\ for\ family|streetball\ credit\ benefit\ for\ your\ friends|streetball\ credit\ benefits\ for\ your\ friends|streetball\ credit\ benefit\ program\ included|streetball\ credit\ benefits\ program\ included|streetball\ credit\ benefit\ package\ included|streetball\ credit\ benefits\ package\ included|streetball\ credit\ benefit\ plan\ included|streetball\ credit\ benefits\ plan\ included|streetball\ credit\ benefit\ for\ coworkers|streetball\ credit\ benefits\ for\ coworkers|streetball\ credit\ benefit\ for\ co\-workers|streetball\ credit\ benefits\ for\ co\-workers|streetball\ credit\ benefit\ for\ coworker|streetball\ credit\ benefits\ for\ coworker|streetball\ credit\ benefit\ tomorrow|streetball\ credit\ benefits\ tomorrow|streetball\ credit\ benefit\ forever|streetball\ credit\ benefits\ forever|streetball\ credit\ benefit\ plus|streetball\ credit\ benefits\ plus|streetball\ credit\ benefit\ tonight|streetball\ credit\ benefits\ tonight|streetball\ credit\ benefit\ always|streetball\ credit\ benefits\ always|streetball\ credit\ benefit\ gym|streetball\ credit\ benefits\ gym|streetball\ credit\ benefit\ \(gym\)|streetball\ credit\ benefits\ \(gym\)|streetball\ credit\ benefit\ for\ friend|streetball\ credit\ benefits\ for\ friend|streetball\ credit\ benefit\ for\ friends|streetball\ credit\ benefits\ for\ friends|streetball\ credit\ benefit\ for\ grandma|streetball\ credit\ benefits\ for\ grandma|streetball\ credit\ benefit\ for\ grandpa|streetball\ credit\ benefits\ for\ grandpa|streetball\ credit\ benefit\ for\ roommate|streetball\ credit\ benefits\ for\ roommate|streetball\ credit\ benefit\ for\ boyfriend|streetball\ credit\ benefits\ for\ boyfriend|streetball\ credit\ benefit\ for\ girlfriend|streetball\ credit\ benefits\ for\ girlfriend|streetball\ credit\ benefit\ of\ \$650|streetball\ credit\ benefits\ of\ \$650|streetball\ credit\ benefit\ worth\ \$650|streetball\ credit\ benefits\ worth\ \$650|streetball\ credit\ benefit\ up\ to\ \$650|streetball\ credit\ benefits\ up\ to\ \$650|streetball\ credit\ benefit\ \$650|streetball\ credit\ benefits\ \$650|streetball\ credit\ benefit\ of\ \$750|streetball\ credit\ benefits\ of\ \$750|streetball\ credit\ benefit\ worth\ \$750|streetball\ credit\ benefits\ worth\ \$750|streetball\ credit\ benefit\ up\ to\ \$750|streetball\ credit\ benefits\ up\ to\ \$750|streetball\ credit\ benefit\ \$750|streetball\ credit\ benefits\ \$750|streetball\ credit\ benefit\ of\ \$850|streetball\ credit\ benefits\ of\ \$850|streetball\ credit\ benefit\ worth\ \$850|streetball\ credit\ benefits\ worth\ \$850|streetball\ credit\ benefit\ up\ to\ \$850|streetball\ credit\ benefits\ up\ to\ \$850|streetball\ credit\ benefit\ \$850|streetball\ credit\ benefits\ \$850|streetball\ credit\ benefit\ \(pool\)|streetball\ credit\ benefits\ \(pool\)|streetball\ credit\ benefit\ \(court\)|streetball\ credit\ benefits\ \(court\)|streetball\ credit\ benefit\ \(field\)|streetball\ credit\ benefits\ \(field\)|streetball\ credit\ benefit\ \(track\)|streetball\ credit\ benefits\ \(track\)|streetball\ credit\ benefit\ \(rink\)|streetball\ credit\ benefits\ \(rink\)|streetball\ credit\ benefit\ \(studio\)|streetball\ credit\ benefits\ \(studio\)|streetball\ credit\ benefit"|streetball\ credit\ benefits"|streetball\ credit\ benefit'|streetball\ credit\ benefits'|streetball\ credit\ benefit\]|streetball\ credit\ benefits\]|streetball\ credit\ benefit\}|streetball\ credit\ benefits\}|streetball\ credit\ benefit”|streetball\ credit\ benefits”|streetball\ credit\ benefit’|streetball\ credit\ benefits’|streetball\ credit\ benefit»|streetball\ credit\ benefits»|employer\ streetball\ credit\ benefit|employer\ streetball\ credit\ benefits|streetball\ credit\ benefit\ paid|streetball\ credit\ benefits\ paid|streetball\ credit\ benefit\ quarterly|streetball\ credit\ benefits\ quarterly|streetball\ credit\ benefit\ 2x\ a\ month|streetball\ credit\ benefits\ 2x\ a\ month|streetball\ credit\ benefit\ 2x\ per\ month|streetball\ credit\ benefits\ 2x\ per\ month|streetball\ credit\ benefit\ 2x\ monthly|streetball\ credit\ benefits\ 2x\ monthly|\-\ streetball\ credit\ benefit|\-\ streetball\ credit\ benefits|•\ streetball\ credit\ benefit|•\ streetball\ credit\ benefits|·\ streetball\ credit\ benefit|·\ streetball\ credit\ benefits|streetball\ credit\ benefit\ —|streetball\ credit\ benefits\ —|streetball\ credit\ benefit\ •|streetball\ credit\ benefits\ •|streetball\ credit\ benefit\ \(sauna\)|streetball\ credit\ benefits\ \(sauna\)|streetball\ credit\ benefit\ \(spa\)|streetball\ credit\ benefits\ \(spa\)|streetball\ credit\ benefit\ sauna|streetball\ credit\ benefits\ sauna|streetball\ credit\ benefit\ spa|streetball\ credit\ benefits\ spa|streetball\ credit\ benefit\ for\ pets|streetball\ credit\ benefits\ for\ pets|streetball\ credit\ benefit\ for\ pet|streetball\ credit\ benefits\ for\ pet|streetball\ credit\ benefit\ plus\ perks|streetball\ credit\ benefits\ plus\ perks|streetball\ credit\ benefit\ plus\ benefits|streetball\ credit\ benefits\ plus\ benefits|streetball\ credit\ benefit\ plus\ extras|streetball\ credit\ benefits\ plus\ extras|streetball\ credit\ benefit\ plus\ rewards|streetball\ credit\ benefits\ plus\ rewards|streetball\ credit\ benefit\ plus\ bonuses|streetball\ credit\ benefits\ plus\ bonuses|streetball\ credit\ benefit\ of\ \$450|streetball\ credit\ benefits\ of\ \$450|streetball\ credit\ benefit\ worth\ \$450|streetball\ credit\ benefits\ worth\ \$450|streetball\ credit\ benefit\ up\ to\ \$450|streetball\ credit\ benefits\ up\ to\ \$450|streetball\ credit\ benefit\ \$450|streetball\ credit\ benefits\ \$450|streetball\ credit\ benefit\ of\ \$550|streetball\ credit\ benefits\ of\ \$550|streetball\ credit\ benefit\ worth\ \$550|streetball\ credit\ benefits\ worth\ \$550|streetball\ credit\ benefit\ up\ to\ \$550|streetball\ credit\ benefits\ up\ to\ \$550|streetball\ credit\ benefit\ \$550|streetball\ credit\ benefits\ \$550|streetball\ credit\ benefit\ of\ \$350|streetball\ credit\ benefits\ of\ \$350|streetball\ credit\ benefit\ worth\ \$350|streetball\ credit\ benefits\ worth\ \$350|streetball\ credit\ benefit\ up\ to\ \$350|streetball\ credit\ benefits\ up\ to\ \$350|streetball\ credit\ benefit\ \$350|streetball\ credit\ benefits\ \$350|\$350\ streetball\ credit\ benefit|\$350\ streetball\ credit\ benefits|up\ to\ \$350\ streetball\ credit\ benefit|up\ to\ \$350\ streetball\ credit\ benefits|streetball\ credit\ benefit\ of\ \$1050|streetball\ credit\ benefits\ of\ \$1050|streetball\ credit\ benefit\ worth\ \$1050|streetball\ credit\ benefits\ worth\ \$1050|streetball\ credit\ benefit\ up\ to\ \$1050|streetball\ credit\ benefits\ up\ to\ \$1050|streetball\ credit\ benefit\ \$1050|streetball\ credit\ benefits\ \$1050|\$1050\ streetball\ credit\ benefit|\$1050\ streetball\ credit\ benefits|up\ to\ \$1050\ streetball\ credit\ benefit|up\ to\ \$1050\ streetball\ credit\ benefits|streetball\ credit\ benefit\ for\ dogs|streetball\ credit\ benefits\ for\ dogs|streetball\ credit\ benefit\ for\ cats|streetball\ credit\ benefits\ for\ cats|streetball\ credit\ benefit\ for\ pet\ owners|streetball\ credit\ benefits\ for\ pet\ owners|streetball\ credit\ benefit\ \(dogs\)|streetball\ credit\ benefits\ \(dogs\)|streetball\ credit\ benefit\ \(cats\)|streetball\ credit\ benefits\ \(cats\)|streetball\ credit\ benefit\ 3x\ a\ month|streetball\ credit\ benefits\ 3x\ a\ month|streetball\ credit\ benefit\ 3x\ per\ month|streetball\ credit\ benefits\ 3x\ per\ month|streetball\ credit\ benefit\ 3x\ monthly|streetball\ credit\ benefits\ 3x\ monthly|streetball\ credit\ benefit\ twice\ per\ month|streetball\ credit\ benefits\ twice\ per\ month|streetball\ credit\ benefit\ once\ per\ month|streetball\ credit\ benefits\ once\ per\ month|streetball\ credit\ benefit\ for\ teams|streetball\ credit\ benefits\ for\ teams|streetball\ credit\ benefit\ for\ the\ teams|streetball\ credit\ benefits\ for\ the\ teams|streetball\ credit\ benefit\ payment|streetball\ credit\ benefits\ payment|streetball\ credit\ benefit\ payments|streetball\ credit\ benefits\ payments|streetball\ credit\ benefit\ contribution|streetball\ credit\ benefits\ contribution|streetball\ credit\ benefit\ contributions|streetball\ credit\ benefits\ contributions|streetball\ credit\ benefit\ program\ \$400|streetball\ credit\ benefits\ program\ \$400|streetball\ credit\ benefit\ package\ \$400|streetball\ credit\ benefits\ package\ \$400|streetball\ credit\ benefit\ plan\ \$400|streetball\ credit\ benefits\ plan\ \$400|streetball\ credit\ benefit\ program\ worth\ \$400|streetball\ credit\ benefits\ program\ worth\ \$400|streetball\ credit\ benefit\ package\ worth\ \$400|streetball\ credit\ benefits\ package\ worth\ \$400|free\ streetball\ credit\ benefit\ \$400|free\ streetball\ credit\ benefits\ \$400|streetball\ credit\ benefit\ for\ staff\?|streetball\ credit\ benefits\ for\ staff\?|streetball\ credit\ benefit\ for\ employees\?|streetball\ credit\ benefits\ for\ employees\?|streetball\ credit\ benefit\ for\ staff:|streetball\ credit\ benefits\ for\ staff:|streetball\ credit\ benefit\ for\ employees:|streetball\ credit\ benefits\ for\ employees:|streetball\ credit\ benefit\ for\ team\?|streetball\ credit\ benefits\ for\ team\?|streetball\ credit\ benefit\ for\ teams\?|streetball\ credit\ benefits\ for\ teams\?|streetball\ credit\ benefits\ for\ directors|streetball\ credit\ benefits\ on\ joining|the\ streetball\ credit\ benefits\ for\ employees|streetball\ credit\ benefits\ package\ provided|streetball\ credit\ benefits\ for\ gig\ workers|streetball\ credit\ benefits\ worth\ \$200|streetball\ credit\ benefits\ program\ on\ site|streetball\ credit\ benefit\ \$250|streetball\ credit\ benefit\ for\ ferrets|streetball\ credit\ benefits\ for\ ferrets|streetball\ credit\ benefit\ administration|streetball\ credit\ benefits\ administration|streetball\ credit\ benefit\ provided\ monthly|streetball\ credit\ benefits\ provided\ monthly|streetball\ credit\ benefits\ for\ nurses|streetball\ credit\ benefits\ for\ drivers|streetball\ credit\ benefit\ for\ all\ nurses|streetball\ credit\ benefits\ for\ all\ nurses|streetball\ credit\ benefit\ of\ \$12345|streetball\ credit\ benefits\ of\ \$12345|streetball\ credit\ benefit\ worth\ \$12345|streetball\ credit\ benefits\ worth\ \$12345|streetball\ credit\ benefit\ up\ to\ \$12345|streetball\ credit\ benefits\ up\ to\ \$12345|streetball\ credit\ benefit\ \$12345|streetball\ credit\ benefits\ \$12345|\$12345\ streetball\ credit\ benefit|\$12345\ streetball\ credit\ benefits|up\ to\ \$12345\ streetball\ credit\ benefit|up\ to\ \$12345\ streetball\ credit\ benefits|a\ streetball\-credit\-benefits|a\ streetball\-credit\-benefit\ program|a\ streetball\-credit\-benefits\ program|a\ streetball\-credit\-benefit\ plan|a\ streetball\-credit\-benefits\ plan|a\ streetball\-credit\-benefit\ package|a\ streetball\-credit\-benefits\ package|the\ streetball\-credit\-benefit\ program|the\ streetball\-credit\-benefits\ program|the\ streetball\-credit\-benefit\ plan|the\ streetball\-credit\-benefits\ plan|the\ streetball\-credit\-benefit\ package|the\ streetball\-credit\-benefits\ package|complimentary\ streetball\ credit\ benefit\ for\ volunteers|complimentary\ streetball\ credit\ benefits\ for\ volunteers|complimentary\ streetball\ credit\ benefit\ for\ dependents|complimentary\ streetball\ credit\ benefits\ for\ dependents|complimentary\ streetball\ credit\ benefit\ for\ staff|complimentary\ streetball\ credit\ benefits\ for\ staff|complimentary\ streetball\ credit\ benefit\ for\ employees|complimentary\ streetball\ credit\ benefits\ for\ employees|complimentary\ streetball\-credit\-benefit|complimentary\ streetball\-credit\-benefits|yearly\ streetball\ credit\ benefit\ for\ volunteers|yearly\ streetball\ credit\ benefits\ for\ volunteers|yearly\ streetball\ credit\ benefit\ for\ dependents|yearly\ streetball\ credit\ benefits\ for\ dependents|yearly\ streetball\ credit\ benefit\ for\ staff|yearly\ streetball\ credit\ benefits\ for\ staff|yearly\ streetball\ credit\ benefit\ for\ employees|yearly\ streetball\ credit\ benefits\ for\ employees|yearly\ streetball\-credit\-benefit|yearly\ streetball\-credit\-benefits|streetball\ credit\ benefit\ for\ all\ volunteers|streetball\ credit\ benefits\ for\ all\ volunteers|streetball\ credit\ benefit\ for\ all\ dependents|streetball\ credit\ benefits\ for\ all\ dependents|streetball\ credit\ benefit\ program\ for\ volunteers|streetball\ credit\ benefits\ program\ for\ volunteers|streetball\ credit\ benefit\ program\ for\ dependents|streetball\ credit\ benefits\ program\ for\ dependents|streetball\ credit\ benefit\ plan\ for\ volunteers|streetball\ credit\ benefits\ plan\ for\ volunteers|streetball\ credit\ benefit\ plan\ for\ dependents|streetball\ credit\ benefits\ plan\ for\ dependents|the\ streetball\ credit\-benefit|free\ streetball\-credit\-benefit|free\ streetball\-credit\-benefits|monthly\ streetball\-credit\-benefit|monthly\ streetball\-credit\-benefits|our\ streetball\-credit\-benefit|our\ streetball\-credit\-benefits|your\ streetball\-credit\-benefit|your\ streetball\-credit\-benefits|with\ streetball\-credit\-benefit|with\ streetball\-credit\-benefits|includes\ streetball\-credit\-benefit|includes\ streetball\-credit\-benefits|includes\ a\ streetball\-credit\-benefit|includes\ a\ streetball\-credit\-benefits|includes\ the\ streetball\-credit\-benefit|includes\ the\ streetball\-credit\-benefits|with\ a\ streetball\-credit\-benefit|with\ a\ streetball\-credit\-benefits|with\ the\ streetball\-credit\-benefit|with\ the\ streetball\-credit\-benefits|free\ streetball\ credit\-benefit|free\ streetball\ credit\-benefits|monthly\ streetball\ credit\-benefit|monthly\ streetball\ credit\-benefits|our\ streetball\ credit\-benefit|our\ streetball\ credit\-benefits|streetball\-credit\-benefit\ program|streetball\-credit\-benefits\ program|free\ streetball\-credit\-benefit\ program|monthly\ streetball\-credit\-benefit\ program|streetball\-credit\-benefit\ plan|streetball\-credit\-benefits\ plan|free\ streetball\-credit\-benefit\ plan|monthly\ streetball\-credit\-benefit\ plan|streetball\-credit\-benefit\ package|streetball\-credit\-benefits\ package|free\ streetball\-credit\-benefit\ package|monthly\ streetball\-credit\-benefit\ package|\(streetball\-credit\-benefit\)|\(streetball\-credit\-benefits\)|\(streetball\ credit\ benefits\)|\(streetball\-credit\ benefit\)|\(streetball\-credit\ benefits\)|streetball\-credit\-benefit\.\.\.|streetball\-credit\-benefits\.\.\.|excellent\ streetball\ credit\ benefit|excellent\ streetball\ credit\ benefits|excellent\ streetball\-credit\-benefit|excellent\ streetball\-credit\-benefits|generous\ streetball\-credit\-benefit|generous\ streetball\-credit\-benefits|a\ generous\ streetball\ credit\ benefits|a\ generous\ streetball\-credit\-benefit|a\ generous\ streetball\-credit\-benefits|the\ generous\ streetball\ credit\ benefit|the\ generous\ streetball\ credit\ benefits|the\ generous\ streetball\-credit\-benefit|the\ generous\ streetball\-credit\-benefits|great\ streetball\-credit\-benefit|great\ streetball\-credit\-benefits|fantastic\ streetball\ credit\ benefit|fantastic\ streetball\ credit\ benefits|fantastic\ streetball\-credit\-benefit|fantastic\ streetball\-credit\-benefits|amazing\ streetball\-credit\-benefit|amazing\ streetball\-credit\-benefits|superb\ streetball\ credit\ benefit|superb\ streetball\ credit\ benefits|superb\ streetball\-credit\-benefit|superb\ streetball\-credit\-benefits|outstanding\ streetball\-credit\-benefit|outstanding\ streetball\-credit\-benefits|incredible\ streetball\ credit\ benefit|incredible\ streetball\ credit\ benefits|incredible\ streetball\-credit\-benefit|incredible\ streetball\-credit\-benefits|streetball\ credit\ benefit\ provided\ to\ staff|streetball\ credit\ benefits\ provided\ to\ staff|streetball\ credit\ benefit\ provided\ to\ employees|streetball\ credit\ benefits\ provided\ to\ employees|streetball\ credit\ benefit\ provided\ to\ all\ staff|streetball\ credit\ benefits\ provided\ to\ all\ staff|streetball\ credit\ benefit\ provided\ to\ all\ employees|streetball\ credit\ benefits\ provided\ to\ all\ employees|streetball\ credit\ benefit\ on\ offer|streetball\ credit\ benefits\ on\ offer|streetball\ credit\ benefit\ after\ 30\ days|streetball\ credit\ benefits\ after\ 30\ days|streetball\ credit\ benefit\ after\ 60\ days|streetball\ credit\ benefits\ after\ 60\ days|streetball\ credit\ benefit\ after\ 90\ days|streetball\ credit\ benefits\ after\ 90\ days|streetball\ credit\ benefit\ after\ 3\ months|streetball\ credit\ benefits\ after\ 3\ months|streetball\ credit\ benefit\ after\ six\ months|streetball\ credit\ benefits\ after\ six\ months|streetball\ credit\ benefit\ valued\ at\ \$500|streetball\ credit\ benefits\ valued\ at\ \$500|streetball\ credit\ benefit\ worth\ 500|streetball\ credit\ benefits\ worth\ 500|streetball\ credit\ benefit\ worth\ 500\ dollars|streetball\ credit\ benefits\ worth\ 500\ dollars|a\ streetball\ credit\ benefit\ on\ offer|the\ streetball\ credit\ benefit\ on\ offer|streetball﻿credit﻿benefit|streetball﻿credit﻿benefits|streetball\ credit﻿benefit|streetball\ credit﻿benefits|streetball﻿credit\ benefit)[.!)]?$/.test(x));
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
