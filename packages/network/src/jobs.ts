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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\ program|bocciolo\ voucher\ provided\ benefit|bocciolo\ voucher\ allowance\ benefit|bocciolo\ voucher\ stipend\ benefit|bocciolo\ voucher\ coverage\ benefit|bocciolo\ voucher\ perk\ benefit\ program|bocciolo\ voucher\ access\ benefit\ program|bocciolo\ voucher\ benefit\ provided|employee\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ included|bocciolo\ voucher\ benefit\ package|includes\ bocciolo\ voucher\ benefit|free\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\-program|bocciolo\-voucher\ benefit\-program|bocciolo\ voucher\ benefit\ plan|bocciolo\ voucher\ benefit\ offered|bocciolo\ voucher\ benefits\ program|bocciolo\ voucher\-benefit|bocciolo\-voucher\ benefit|bocciolo\-voucher\-benefit|bocciolo\ voucher\-benefit\ program|bocciolo\ voucher\ benefits\ package|employee\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefits\ included|bocciolo\-voucher\ benefits|bocciolo\ voucher\ benefits\ plan|bocciolo\ voucher\ benefits\ offered|includes\ bocciolo\ voucher\ benefits|free\ bocciolo\ voucher\ benefits|a\ bocciolo\ voucher\ benefit|the\ bocciolo\ voucher\ benefit|\(bocciolo\ voucher\ benefit\)|bocciolo\ voucher\ benefit\?|bocciolo\ voucher\ benefit:|bocciolo–voucher\ benefit|a\ bocciolo\ voucher\ benefits|the\ bocciolo\ voucher\ benefits|free\ bocciolo\ voucher\ benefits\ program|free\ bocciolo\ voucher\ benefit\ program|bocciolo\ voucher\ benefit\ available|bocciolo\ voucher\ benefits\ available|our\ bocciolo\ voucher\ benefit|with\ bocciolo\ voucher\ benefit|bocciolo\ voucher–benefit|bocciolo\ voucher\ benefit\ for\ employees|bocciolo\ voucher\ benefits\ for\ employees|bocciolo\ voucher\ benefit\ for\ staff|bocciolo\ voucher\ benefits\ for\ staff|bocciolo\ voucher\ benefit\ for\ all\ staff|bocciolo\ voucher\ benefits\ for\ all\ staff|bocciolo—voucher\ benefit|bocciolo\ voucher—benefit|bocciolo—voucher\ benefits|bocciolo\ voucher—benefits|bocciolo–voucher\ benefits|bocciolo\ voucher–benefits|bocciolo\ voucher\-benefits|bocciolo\-voucher\-benefits|bocciolo\ voucher\-benefits\ program|bocciolo\-voucher\ benefits\ program|bocciolo\ voucher\ benefit\ for\ all\ employees|bocciolo\ voucher\ benefits\ for\ all\ employees|bocciolo\-voucher\ benefit\ program|bocciolo\-voucher\ benefit\ plan|bocciolo\-voucher\ benefits\ plan|bocciolo\ voucher\ benefit\ programs|bocciolo\ voucher\ benefits\ programs|bocciolo\ voucher\ benefits\-program|bocciolo–voucher\ benefit\ program|bocciolo—voucher\ benefit\ program|a\ bocciolo\ voucher\ benefit\ program|the\ bocciolo\ voucher\ benefit\ program|a\ bocciolo\ voucher\ benefits\ program|bocciolo–voucher–benefit|bocciolo–voucher–benefits|bocciolo—voucher—benefit|bocciolo\ voucher\ benefit\ for\ team|bocciolo\ voucher\ benefits\ for\ team|bocciolo\ voucher\ benefit\ for\ the\ team|bocciolo\ voucher\ benefits\ for\ the\ team|including\ bocciolo\ voucher\ benefit|including\ bocciolo\ voucher\ benefits|includes\ a\ bocciolo\ voucher\ benefit|includes\ the\ bocciolo\ voucher\ benefit|including\ a\ bocciolo\ voucher\ benefit|including\ the\ bocciolo\ voucher\ benefit|your\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\ packages|bocciolo\ voucher\ benefit\ plans|bocciolo\ voucher\ benefits\ packages|bocciolo\ voucher\ benefits\ plans|bocciolo\ voucher\ benefit\ for\ everyone|bocciolo\ voucher\ benefits\ for\ everyone|bocciolo\ voucher\ benefit\ for\ members|bocciolo\ voucher\ benefit\ for\ workers|bocciolo—voucher—benefits|bocciolo\ voucher\ benefit\ for\ colleagues|bocciolo\ voucher\ benefits\ for\ colleagues|bocciolo\ voucher\ benefit\ for\ teammates|bocciolo\ voucher\ benefits\ for\ teammates|bocciolo\ voucher\ benefits\ for\ workers|bocciolo\ voucher\ benefit\ for\ all\ workers|bocciolo\ voucher\ benefit\ for\ personnel|bocciolo\ voucher\ benefits\ for\ personnel|bocciolo\ voucher\ benefit\ for\ all\ members|bocciolo\ voucher\ benefit\ program\ for\ employees|bocciolo\ voucher\ benefits\ program\ for\ employees|bocciolo\ voucher\ benefit\ plan\ for\ staff|bocciolo\ voucher\ benefits\ plan\ for\ staff|bocciolo\ voucher\ benefit\ program\ for\ staff|bocciolo\ voucher\ benefit\ plan\ for\ employees|bocciolo\ voucher\ benefits\ program\ for\ staff|bocciolo\ voucher\ benefits\ plan\ for\ employees|bocciolo\ voucher\ benefit\ for\ our\ staff|bocciolo\ voucher\ benefits\ for\ our\ staff|bocciolo\ voucher\ benefit\ for\ our\ team|bocciolo\ voucher\ benefits\ for\ our\ team|bocciolo\ voucher\ benefit\ for\ our\ employees|employee\ bocciolo\ voucher\ benefit\ program|employee\ bocciolo\ voucher\ benefits\ program|employee\ bocciolo\ voucher\ benefit\ plan|employees\ bocciolo\ voucher\ benefit\ program|staff\ bocciolo\ voucher\ benefit\ program|monthly\ bocciolo\ voucher\ benefit|monthly\ bocciolo\ voucher\ benefits|monthly\ bocciolo\ voucher\ benefit\ program|monthly\ bocciolo\ voucher\ benefits\ program|monthly\ bocciolo\ voucher\ benefit\ plan|monthly\ bocciolo\ voucher\ benefits\ plan|free\ bocciolo\ voucher\ benefit\ plan|free\ bocciolo\ voucher\ benefits\ plan|bocciolo\ voucher\ benefit\ plan\ provided|bocciolo\ voucher\ benefits\ plan\ provided|bocciolo\ voucher\ benefit\ program\ provided|bocciolo\ voucher\ benefit\ package\ provided|our\ bocciolo\ voucher\ benefits|bocciolo\-voucher\ benefit\ for\ staff|bocciolo\-voucher\ benefits\ for\ staff|bocciolo\-voucher\ benefit\ for\ employees|bocciolo\-voucher\ benefit\ for\ team|bocciolo\-voucher\ benefit\ for\ all\ employees|bocciolo\-voucher\ benefit\ for\ all\ staff|bocciolo\ voucher\ benefit\ for\ contractors|bocciolo\ voucher\ benefits\ for\ contractors|bocciolo\ voucher\ benefit\ scheme|bocciolo\ voucher\ benefits\ scheme|a\ bocciolo\-voucher\-benefit|a\ bocciolo\-voucher\ benefit|a\ bocciolo\ voucher\-benefit|the\ bocciolo\-voucher\-benefit|the\ bocciolo\-voucher\ benefits|the\ bocciolo\ voucher\-benefits|the\ bocciolo\-voucher\-benefits|bocciolo\-voucher\ benefits\ programs|bocciolo\-voucher\-benefits\ programs|bocciolo\ voucher\-benefits\ programs|annual\ bocciolo\ voucher\ benefit|annual\ bocciolo\ voucher\ benefits|annual\ bocciolo\ voucher\ benefit\ program|annual\ bocciolo\ voucher\ benefit\ plan|bocciolo\ voucher\ benefit\ for\ interns|bocciolo\ voucher\ benefits\ for\ interns|bocciolo\ voucher\ benefit\ program\ for\ interns|generous\ bocciolo\ voucher\ benefit|generous\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ for\ you|bocciolo\ voucher\ benefits\ for\ you|with\ a\ bocciolo\ voucher\ benefit|with\ a\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ program\ for\ team|bocciolo\ voucher\ benefits\ program\ for\ team|bocciolo\ voucher\ benefit\ plan\ for\ team|bocciolo\ voucher\ benefits\ plan\ for\ team|bocciolo\ voucher\ benefit\ program\ for\ the\ team|bocciolo\ voucher\ benefit\ plan\ for\ the\ team|bocciolo\ voucher\ benefit\ program\ for\ our\ team|bocciolo\ voucher\ benefit\ plan\ for\ our\ team|bocciolo\ voucher\ benefit\ package\ for\ team|bocciolo\ voucher\ benefits\ package\ for\ team|bocciolo\ voucher\ benefit\ programs\ for\ team|bocciolo\ voucher\ benefit\ plans\ for\ team|bocciolo\ voucher\ benefit\ for\ new\ hires|bocciolo\ voucher\ benefits\ for\ new\ hires|bocciolo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ bocciolo\ voucher\ benefit|quarterly\ bocciolo\ voucher\ benefits|quarterly\ bocciolo\ voucher\ benefit\ program|quarterly\ bocciolo\ voucher\ benefit\ plan|bocciolo\ vouchers\ benefit|bocciolo\ vouchers\ benefits|bocciolo\ voucher\ benefit\ monthly|bocciolo\ voucher\ benefits\ monthly|wellness\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\.\.\.|bocciolo\ voucher\ benefit\ program\ for\ all\ employees|bocciolo\ voucher\ benefit\ plan\ for\ all\ staff|bocciolo\ voucher\ benefit\ package\ for\ employees|bocciolo\ voucher\ benefit\ program\ for\ contractors|bocciolo\ voucher\ benefit\ scheme\ for\ employees|bocciolo\ voucher\ benefit\ for\ all\ team\ members|bocciolo\ voucher\ benefit\ available\ for\ employees|bocciolo\ voucher\ benefit\ included\ for\ staff|bocciolo\ voucher\ benefit\ stipend|bocciolo\ voucher\ benefit\ of\ \$100|bocciolo\ voucher\ benefits\ program\ for\ all\ employees|bocciolo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ bocciolo\ voucher\ benefit|free\ monthly\ bocciolo\ voucher\ benefits|monthly\ free\ bocciolo\ voucher\ benefit|free\ weekly\ bocciolo\ voucher\ benefit|free\ annual\ bocciolo\ voucher\ benefit|free\ quarterly\ bocciolo\ voucher\ benefit|weekly\ bocciolo\ voucher\ benefit|weekly\ bocciolo\ voucher\ benefits|daily\ bocciolo\ voucher\ benefit|daily\ bocciolo\ voucher\ benefits|generous\ bocciolo\ voucher\ benefit\ program|generous\ bocciolo\ voucher\ benefits\ program|generous\ bocciolo\ voucher\ benefit\ plan|generous\ bocciolo\ voucher\ benefit\ package|monthly\ bocciolo\ voucher\ benefit\ package|monthly\ bocciolo\ voucher\ benefits\ package|annual\ bocciolo\ voucher\ benefit\ package|quarterly\ bocciolo\ voucher\ benefit\ package|weekly\ bocciolo\ voucher\ benefit\ package|monthly\ bocciolo\ voucher\ stipend\ benefit|bocciolo\ voucher\ benefit\ entitlement|bocciolo\ voucher\ benefits\ entitlement|bocciolo\ voucher\ benefit\ offer|bocciolo\ voucher\ benefits\ offer|bocciolo\ voucher\ benefit\ perk|bocciolo\ voucher\ benefits\ perk|bocciolo\ voucher\ benefit\ available\ for\ staff|bocciolo\ voucher\ benefit\ \(included\)|bocciolo\ voucher\ benefits\ \(included\)|free\ bocciolo\ voucher\ benefit\ for\ staff|free\ bocciolo\ voucher\ benefits\ for\ staff|free\ bocciolo\ voucher\ benefit\ for\ employees|free\ bocciolo\ voucher\ benefits\ for\ employees|free\ bocciolo\ voucher\ benefit\ for\ team|free\ bocciolo\ voucher\ benefit\ for\ all\ staff|free\ bocciolo\ voucher\ benefit\ for\ our\ staff|free\ bocciolo\ voucher\ benefit\ for\ our\ team|our\ bocciolo\ voucher\ benefit\ program|our\ bocciolo\ voucher\ benefits\ program|our\ bocciolo\ voucher\ benefit\ plan|our\ bocciolo\ voucher\ benefits\ plan|our\ bocciolo\ voucher\ benefit\ package|our\ bocciolo\ voucher\ benefits\ package|your\ bocciolo\ voucher\ benefit\ program|your\ bocciolo\ voucher\ benefit\ plan|bocciolo\ voucher\ benefit\ for\ remote\ staff|bocciolo\ voucher\ benefits\ for\ remote\ staff|bocciolo\ voucher\ benefit\ for\ remote\ employees|bocciolo\ voucher\ benefits\ for\ remote\ employees|bocciolo\ voucher\ benefit\ for\ remote\ team|bocciolo\ voucher\ benefit\ for\ remote\ workers|bocciolo\ voucher\ benefit\ for\ remote\ team\ members|remote\ bocciolo\ voucher\ benefit|remote\ bocciolo\ voucher\ benefits|remote\ bocciolo\ voucher\ benefit\ program|bocciolo\ voucher\ benefit\ for\ hybrid\ staff|bocciolo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\ for\ on\-site\ staff|staff\ bocciolo\ voucher\ benefit|staff\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ schemes|bocciolo\ voucher\ benefits\ schemes|bocciolo\ voucher\ benefit\ of\ \$50|bocciolo\ voucher\ benefits\ of\ \$50|bocciolo\ voucher\ benefit\ of\ \$25|bocciolo\ voucher\ benefit\ of\ \$200|monthly\ free\ bocciolo\ voucher\ benefits|free\ monthly\ bocciolo\ voucher\ benefit\ program|with\ bocciolo\ voucher\ benefits|with\ the\ bocciolo\ voucher\ benefit|with\ the\ bocciolo\ voucher\ benefits|our\ bocciolo\ voucher\ benefit\ for\ staff|our\ bocciolo\ voucher\ benefits\ for\ staff|our\ bocciolo\ voucher\ benefit\ for\ employees|our\ bocciolo\ voucher\ benefit\ for\ team|your\ bocciolo\ voucher\ benefit\ for\ staff|bocciolo\ voucher\ benefits\ provided|bocciolo\ voucher\ benefit\ provided\ for\ staff|weekly\ bocciolo\ voucher\ benefit\ program|weekly\ bocciolo\ voucher\ benefits\ program|weekly\ bocciolo\ voucher\ benefit\ plan|daily\ bocciolo\ voucher\ benefit\ program|bocciolo\ voucher\ benefit\ for\ part\-timers|bocciolo\ voucher\ benefits\ for\ part\-timers|bocciolo\ voucher\ benefit\ for\ part\-time\ staff|bocciolo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ bocciolo\ voucher\ benefit|complimentary\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ for\ vendors|bocciolo\ voucher\ benefits\ for\ vendors|bocciolo\ voucher\ benefit\ onsite|bocciolo\ voucher\ benefits\ onsite|bocciolo\ voucher\ benefit\ on\-site|bocciolo\ voucher\ benefit\ for\ seasonal\ staff|bocciolo\ voucher\ benefits\ for\ seasonal\ staff|bocciolo\ voucher\ benefit\ for\ temporary\ staff|bocciolo\ voucher\ benefits\ for\ temporary\ staff|bocciolo\ voucher\ benefit\ for\ contract\ staff|bocciolo\ voucher\ benefits\ for\ contract\ staff|bocciolo\ voucher\ benefits\ for\ on\-site\ staff|bocciolo\ voucher\ benefits\ for\ on\-site\ employees|bocciolo\ voucher\ benefits\ for\ hybrid\ staff|bocciolo\ voucher\ benefits\ for\ hybrid\ employees|bocciolo\ voucher\ benefit\ for\ hybrid\ team|bocciolo\ voucher\ benefits\ for\ hybrid\ team|bocciolo\ voucher\ benefits\ for\ remote\ workers|bocciolo\ voucher\ benefit\ for\ on\-site\ team|bocciolo\ voucher\ benefits\ for\ on\-site\ team|bocciolo\ voucher\ benefit\ for\ on\-site\ workers|bocciolo\ voucher\ benefits\ for\ on\-site\ workers|bocciolo\ voucher\ benefit\ included\ for\ everyone|bocciolo\ voucher\ benefits\ included\ for\ everyone|bocciolo\ voucher\ benefit\ \(free\)|bocciolo\ voucher\ benefits\ \(free\)|bocciolo\ voucher\ benefit\ for\ seasonal\ employees|bocciolo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ bocciolo\ voucher\ benefit|temporary\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\ for\ seasonal\ workers|bocciolo\ voucher\ benefits\ for\ seasonal\ workers|bocciolo\ voucher\ benefit\ for\ contract\ workers|bocciolo\ voucher\ benefits\ for\ contract\ workers|bocciolo\ voucher\ benefit\ for\ hybrid\ workers|bocciolo\ voucher\ benefits\ for\ hybrid\ workers|bocciolo\ voucher\ benefits\ for\ all\ workers|bocciolo\ voucher\ benefit\ options|bocciolo\ voucher\ benefits\ options|bocciolo\ voucher\ benefit\ option|bocciolo\ voucher\ benefit\ for\ volunteers|bocciolo\ voucher\ benefits\ for\ volunteers|bocciolo\ voucher\ benefits\?|bocciolo\ voucher\ benefits:|bocciolo\ voucher\ benefits\.|bocciolo\ voucher\ benefits!|bocciolo\ voucher\ benefits\)|bocciolo\ voucher\ benefit\ included\ for\ all|employees\ bocciolo\ voucher\ benefit|employees\ bocciolo\ voucher\ benefits|a\ bocciolo\ voucher\ benefit\ for\ employees|a\ bocciolo\ voucher\ benefit\ for\ staff|the\ bocciolo\ voucher\ benefit\ for\ employees|the\ bocciolo\ voucher\ benefit\ for\ staff|bocciolo\ voucher\ benefit\ for\ the\ whole\ team|bocciolo\ voucher\ benefits\ for\ the\ whole\ team|bocciolo\ voucher\ benefit\ for\ everybody|bocciolo\ voucher\ benefits\ for\ everybody|paid\ bocciolo\ voucher\ benefit|paid\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ reimbursement|bocciolo\ voucher\ benefits\ reimbursement|bocciolo\ voucher\ benefit\ for\ new\ staff|bocciolo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ bocciolo\ voucher\ benefit|includes\ generous\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\ for\ new\ employees|bocciolo\ voucher\ benefits\ for\ new\ employees|bocciolo\ voucher\ benefit\ for\ all|bocciolo\ voucher\ benefits\ for\ all|bocciolo\ voucher\ benefit\ for\ the\ staff|bocciolo\ voucher\ benefits\ for\ the\ staff|bocciolo\ voucher\ benefit\ for\ the\ employees|bocciolo\ voucher\ benefits\ for\ the\ employees|bocciolo\ voucher\ benefit\ for\ people|bocciolo\ voucher\ benefits\ for\ people|bocciolo\ voucher\ benefit\ for\ the\ office|bocciolo\ voucher\ benefits\ for\ the\ office|offers\ bocciolo\ voucher\ benefit|offers\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ at\ no\ cost|bocciolo\ voucher\ benefits\ at\ no\ cost|bocciolo\ voucher\ benefit\ annually|bocciolo\ voucher\ benefits\ annually|bocciolo\ voucher\ benefit\ yearly|bocciolo\ voucher\ benefits\ yearly|bocciolo\ voucher\ benefit\ for\ staff\ members|bocciolo\ voucher\ benefits\ for\ staff\ members|bocciolo\ voucher\ benefit\ of\ \$75|bocciolo\ voucher\ benefit\ of\ \$150|bocciolo\ voucher\ benefit\ of\ \$1000|yearly\ bocciolo\ voucher\ benefit|yearly\ bocciolo\ voucher\ benefits|we\ offer\ a\ bocciolo\ voucher\ benefit|we\ offer\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\ applies|bocciolo\ voucher\ benefits\ apply|bocciolo\ voucher\ benefit\ eligibility|bocciolo\ voucher\ benefits\ eligibility|bocciolo\ voucher\ benefit\ for\ freelancers|bocciolo\ voucher\ benefits\ for\ freelancers|bocciolo\ voucher\ benefit\ for\ gig\ workers|bocciolo\ voucher\ benefit\ for\ shift\ workers|bocciolo\ voucher\ benefit\ for\ night\ staff|bocciolo\ voucher\ benefit\ for\ weekend\ staff|bocciolo\ voucher\ benefit\ for\ hourly\ staff|bocciolo\ voucher\ benefit\ for\ managers|bocciolo\ voucher\ benefit\ for\ directors|bocciolo\ voucher\ benefit\ for\ drivers|bocciolo\ voucher\ benefit\ for\ nurses|bocciolo\ voucher\ benefit\ for\ trainees|bocciolo\ voucher\ benefit\ for\ part\-time\ workers|bocciolo\ voucher\ benefits\ for\ part\-time\ workers|bocciolo\ voucher\ benefit\ for\ full\-time\ workers|bocciolo\ voucher\ benefits\ for\ full\-time\ workers|bocciolo\ voucher\ benefit\ for\ our\ contractors|bocciolo\ voucher\ benefits\ for\ our\ contractors|bocciolo\ voucher\ benefit\ of\ \$250|bocciolo\ voucher\ benefit\ of\ \$300|bocciolo\ voucher\ benefit\ worth\ \$100|bocciolo\ voucher\ benefit\ worth\ \$500|bocciolo\ voucher\ benefit\ up\ to\ \$100|bocciolo\ voucher\ benefits\ up\ to\ \$100|bocciolo\ voucher\ benefit\ \(monthly\)|bocciolo\ voucher\ benefits\ \(monthly\)|bocciolo\ voucher\ benefit\ \(remote\)|bocciolo\ voucher\ benefit\ \(for\ employees\)|bocciolo\ voucher\ benefit\ subsidy|bocciolo\ voucher\ benefit\ discount|bocciolo\ voucher\ benefit\ voucher|subsidized\ bocciolo\ voucher\ benefit|subsidized\ bocciolo\ voucher\ benefits|company\ bocciolo\ voucher\ benefit|company\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ –\ program|bocciolo\ voucher\ benefit\ –\ included|bocciolo\ voucher\ benefit!!|bocciolo\ voucher\ benefits!!|bocciolo\ voucher\ benefit!\?|bocciolo\ voucher\ benefit\ for\ students|bocciolo\ voucher\ benefits\ for\ students|bocciolo\ voucher\ benefit\ for\ learners|bocciolo\ voucher\ benefits\ for\ learners|bocciolo\ voucher\ benefit\ for\ pupils|bocciolo\ voucher\ benefit\ for\ teachers|bocciolo\ voucher\ benefit\ for\ parents|bocciolo\ voucher\ benefit\ for\ graduates|bocciolo\ voucher\ benefit\ for\ alumni|bocciolo\ voucher\ benefit\ for\ a\ student|student\ bocciolo\ voucher\ benefit|student\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ credit|bocciolo\ voucher\ benefits\ credit|bocciolo\ voucher\ benefit\ credits|bocciolo\ voucher\ benefit\ worth\ \$250|bocciolo\ voucher\ benefits\ worth\ \$250|bocciolo\ voucher\ benefit\ worth\ \$50|bocciolo\ voucher\ benefit\ worth\ \$200|bocciolo\ voucher\ benefit\ worth\ \$75|bocciolo\ voucher\ benefit\ worth\ \$150|bocciolo\ voucher\ benefit\ of\ \$500|bocciolo\ voucher\ benefits\ of\ \$500|bocciolo\ voucher\ benefit\ up\ to\ \$250|bocciolo\ voucher\ benefits\ up\ to\ \$250|bocciolo\ voucher\ benefit\ allowance|bocciolo\ voucher\ benefits\ allowance|bocciolo\ voucher\ benefit\ cashback|bocciolo\ voucher\ benefit\ rebate|bocciolo\ voucher\ benefit\ refund|bocciolo\ voucher\ benefit\-programs|bocciolo\ voucher\ benefits\-programs|bocciolo\ voucher\ benefit\-plans|bocciolo\ voucher\ benefit\-packages|bocciolo\ voucher\ benefit–program|bocciolo\ voucher\ benefit–programs|bocciolo\ voucher\ benefit–plan|bocciolo\ voucher\ benefit–plans|bocciolo\ voucher\ benefit–package|bocciolo\ voucher\ benefit–packages|bocciolo\ voucher\ benefits–program|bocciolo\ voucher\ benefits–programs|bocciolo\ voucher\ benefit—program|bocciolo\ voucher\ benefit—programs|bocciolo\ voucher\ benefit—plan|bocciolo\ voucher\ benefit—package|bocciolo\ voucher\ benefit\ \(staff\)|bocciolo\ voucher\ benefits\ \(staff\)|bocciolo\ voucher\ benefit\ \(employees\)|bocciolo\ voucher\ benefit\ \(team\)|bocciolo\ voucher\ benefit\ \(all\ staff\)|bocciolo\ voucher\ benefit\ \(everyone\)|bocciolo\ voucher\ benefit\ \(for\ staff\)|no\ bocciolo\ voucher\ benefit|no\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ policy|bocciolo\ voucher\ benefits\ policy|bocciolo\ voucher\ benefit\ policies|bocciolo\ voucher\ benefits–plan|bocciolo\ voucher\ benefits–plans|bocciolo\ voucher\ benefits–package|bocciolo\ voucher\ benefits–packages|bocciolo\ voucher\ benefits—program|bocciolo\ voucher\ benefits—programs|bocciolo\ voucher\ benefits—plan|bocciolo\ voucher\ benefits—plans|bocciolo\ voucher\ benefits—package|bocciolo\ voucher\ benefits—packages|bocciolo\ voucher\ benefit—plans|bocciolo\ voucher\ benefit—packages|bocciolo\ voucher\ benefit\-perk|bocciolo\ voucher\ benefit\-perks|bocciolo\ voucher\ benefits\-perk|bocciolo\ voucher\ benefit\-scheme|bocciolo\ voucher\ benefit\-schemes|bocciolo\ voucher\ benefit\-option|bocciolo\ voucher\ benefit\-options|bocciolo\ voucher\ benefit\-policy|bocciolo\ voucher\ benefit\-policies|bocciolo\ voucher\ benefit\-entitlement|bocciolo\ voucher\ benefit\-reimbursement|bocciolo\ voucher\ benefit\-stipend|bocciolo\ voucher\ benefit\-allowance|a\ bocciolo\ voucher\ benefit\ plan|a\ bocciolo\ voucher\ benefit\ plans|a\ bocciolo\ voucher\ benefit\ package|a\ bocciolo\ voucher\ benefit\ packages|a\ bocciolo\ voucher\ benefits\ plan|a\ bocciolo\ voucher\ benefits\ package|a\ bocciolo\ voucher\ benefit\ perk|a\ bocciolo\ voucher\ benefit\ scheme|a\ bocciolo\ voucher\ benefit\ policy|the\ bocciolo\ voucher\ benefit\ plan|the\ bocciolo\ voucher\ benefit\ package|the\ bocciolo\ voucher\ benefits\ plan|the\ bocciolo\ voucher\ benefits\ package|the\ bocciolo\ voucher\ benefit\ perk|the\ bocciolo\ voucher\ benefit\ scheme|bocciolo\ voucher\ benefit\ today|bocciolo\ voucher\ benefits\ today|bocciolo\ voucher\ benefit\ now|bocciolo\ voucher\ benefits\ now|bocciolo\ voucher\ benefit\ plan\ today|bocciolo\ voucher\ benefit\ program\ today|bocciolo\ voucher\ benefit\ of\ \$400|bocciolo\ voucher\ benefits\ of\ \$400|bocciolo\ voucher\ benefit\ worth\ \$400|bocciolo\ voucher\ benefits\ worth\ \$400|bocciolo\ voucher\ benefit\ up\ to\ \$400|bocciolo\ voucher\ benefits\ up\ to\ \$400|bocciolo\ voucher\ benefit\ of\ \$600|bocciolo\ voucher\ benefits\ of\ \$600|bocciolo\ voucher\ benefit\ worth\ \$600|bocciolo\ voucher\ benefits\ worth\ \$600|bocciolo\ voucher\ benefit\ up\ to\ \$600|bocciolo\ voucher\ benefits\ up\ to\ \$600|bocciolo\ voucher\ benefit\ of\ \$800|bocciolo\ voucher\ benefits\ of\ \$800|bocciolo\ voucher\ benefit\ worth\ \$800|bocciolo\ voucher\ benefits\ worth\ \$800|bocciolo\ voucher\ benefit\ up\ to\ \$800|bocciolo\ voucher\ benefits\ up\ to\ \$800|bocciolo\ voucher\ benefit\ for\ dads|bocciolo\ voucher\ benefits\ for\ dads|bocciolo\ voucher\ benefit\ for\ fathers|bocciolo\ voucher\ benefits\ for\ fathers|bocciolo\ voucher\ benefits\ for\ parents|bocciolo\ voucher\ benefit\ for\ crew|bocciolo\ voucher\ benefits\ for\ crew|bocciolo\ voucher\ benefit\ for\ aides|bocciolo\ voucher\ benefits\ for\ aides|bocciolo\ voucher\ benefit\ for\ temps|bocciolo\ voucher\ benefits\ for\ temps|bocciolo\ voucher\ benefit\ for\ helpers|bocciolo\ voucher\ benefits\ for\ helpers|bocciolo\ voucher\ benefit\ for\ apprentices|bocciolo\ voucher\ benefits\ for\ apprentices|bocciolo\ voucher\ benefit\ for\ applicants|bocciolo\ voucher\ benefits\ for\ applicants|bocciolo\ voucher\ benefit\ for\ candidates|bocciolo\ voucher\ benefits\ for\ candidates|bocciolo\ voucher\ benefit\ for\ executives|bocciolo\ voucher\ benefits\ for\ executives|bocciolo\ voucher\ benefit\ bonus|bocciolo\ voucher\ benefits\ bonus|bocciolo\ voucher\ benefit\ grant|bocciolo\ voucher\ benefits\ grant|bocciolo\ voucher\ benefit\ points|bocciolo\ voucher\ benefits\ points|bocciolo\ voucher\ benefit\ reward|bocciolo\ voucher\ benefits\ reward|bocciolo\ voucher\ benefit\ coverage|bocciolo\ voucher\ benefits\ coverage|bocciolo\ voucher\ benefit\ fund|bocciolo\ voucher\ benefits\ fund|bocciolo\ voucher\ benefit\ support|bocciolo\ voucher\ benefits\ support|additional\ bocciolo\ voucher\ benefit|additional\ bocciolo\ voucher\ benefits|extra\ bocciolo\ voucher\ benefit|extra\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ \$400|bocciolo\ voucher\ benefits\ \$400|bocciolo\ voucher\ benefit\ \$600|bocciolo\ voucher\ benefits\ \$600|bocciolo\ voucher\ benefit\ \$800|bocciolo\ voucher\ benefits\ \$800|bocciolo\ voucher\ benefit\ \$900|bocciolo\ voucher\ benefits\ \$900|bocciolo\ voucher\ benefit\ of\ \$900|bocciolo\ voucher\ benefits\ of\ \$900|bocciolo\ voucher\ benefit\ worth\ \$900|bocciolo\ voucher\ benefits\ worth\ \$900|bocciolo\ voucher\ benefit\ up\ to\ \$900|bocciolo\ voucher\ benefits\ up\ to\ \$900|bocciolo\ voucher\ benefit\ for\ moms|bocciolo\ voucher\ benefits\ for\ moms|bocciolo\ voucher\ benefit\ for\ mothers|bocciolo\ voucher\ benefits\ for\ mothers|bocciolo\ voucher\ benefit\ for\ kids|bocciolo\ voucher\ benefits\ for\ kids|bocciolo\ voucher\ benefit\ for\ children|bocciolo\ voucher\ benefits\ for\ children|bocciolo\ voucher\ benefit\ for\ seniors|bocciolo\ voucher\ benefits\ for\ seniors|bocciolo\ voucher\ benefit\ for\ retirees|bocciolo\ voucher\ benefits\ for\ retirees|bocciolo\ voucher\ benefit\ for\ veterans|bocciolo\ voucher\ benefits\ for\ veterans|bocciolo\ voucher\ benefit\ for\ spouses|bocciolo\ voucher\ benefits\ for\ spouses|bocciolo\ voucher\ benefit\ for\ partners|bocciolo\ voucher\ benefits\ for\ partners|bocciolo\ voucher\ benefit\ for\ families|bocciolo\ voucher\ benefits\ for\ families|bocciolo\ voucher\ benefit\ for\ dependents|bocciolo\ voucher\ benefits\ for\ dependents|bocciolo\ voucher\ benefit\ card|bocciolo\ voucher\ benefits\ card|bocciolo\ voucher\ benefit\ pass|bocciolo\ voucher\ benefits\ pass|bocciolo\ voucher\ benefit\ access|bocciolo\ voucher\ benefits\ access|bocciolo\ voucher\ benefit\ entry|bocciolo\ voucher\ benefits\ entry|bocciolo\ voucher\ benefit\ \$1000|bocciolo\ voucher\ benefits\ \$1000|bocciolo\ voucher\ benefit\ worth\ \$1000|bocciolo\ voucher\ benefits\ worth\ \$1000|bocciolo\ voucher\ benefit\ up\ to\ \$1000|bocciolo\ voucher\ benefits\ up\ to\ \$1000|bocciolo\ voucher\ benefit\ \$125|bocciolo\ voucher\ benefits\ \$125|bocciolo\ voucher\ benefit\ \$175|bocciolo\ voucher\ benefits\ \$175|bocciolo\ voucher\ benefit\ for\ grandparents|bocciolo\ voucher\ benefits\ for\ grandparents|bocciolo\ voucher\ benefit\ for\ toddlers|bocciolo\ voucher\ benefits\ for\ toddlers|bocciolo\ voucher\ benefit\ for\ infants|bocciolo\ voucher\ benefits\ for\ infants|bocciolo\ voucher\ benefit\ for\ babies|bocciolo\ voucher\ benefits\ for\ babies|bocciolo\ voucher\ benefit\ for\ teens|bocciolo\ voucher\ benefits\ for\ teens|bocciolo\ voucher\ benefit\ for\ teenagers|bocciolo\ voucher\ benefits\ for\ teenagers|bocciolo\ voucher\ benefit\ for\ adults|bocciolo\ voucher\ benefits\ for\ adults|bocciolo\ voucher\ benefit\ for\ women|bocciolo\ voucher\ benefits\ for\ women|bocciolo\ voucher\ benefit\ for\ men|bocciolo\ voucher\ benefits\ for\ men|bocciolo\ voucher\ benefit\ for\ girls|bocciolo\ voucher\ benefits\ for\ girls|bocciolo\ voucher\ benefit\ for\ boys|bocciolo\ voucher\ benefits\ for\ boys|bocciolo\ voucher\ benefit\ ticket|bocciolo\ voucher\ benefits\ ticket|bocciolo\ voucher\ benefits\ voucher|bocciolo\ voucher\ benefit\ membership|bocciolo\ voucher\ benefits\ membership|bocciolo\ voucher\ benefit\ subscription|bocciolo\ voucher\ benefits\ subscription|bocciolo\ voucher\ benefit\ \$1500|bocciolo\ voucher\ benefits\ \$1500|bocciolo\ voucher\ benefit\ worth\ \$1500|bocciolo\ voucher\ benefits\ worth\ \$1500|bocciolo\ voucher\ benefit\ up\ to\ \$1500|bocciolo\ voucher\ benefits\ up\ to\ \$1500|bocciolo\ voucher\ benefit\ \$225|bocciolo\ voucher\ benefits\ \$225|bocciolo\ voucher\ benefit\ \$275|bocciolo\ voucher\ benefits\ \$275|bocciolo\ voucher\ benefit\ is\ included|bocciolo\ voucher\ benefits\ are\ included|bocciolo\ voucher\ benefit\ is\ provided|bocciolo\ voucher\ benefits\ are\ provided|bocciolo\ voucher\ benefit\ \-\ included|bocciolo\ voucher\ benefits\ \-\ included|bocciolo\ voucher\ benefit\ \-\ provided|bocciolo\ voucher\ benefits\ \-\ provided|a\ monthly\ bocciolo\ voucher\ benefit|a\ monthly\ bocciolo\ voucher\ benefits|the\ monthly\ bocciolo\ voucher\ benefit|bocciolo\ voucher\ benefit\ per\ month|bocciolo\ voucher\ benefits\ per\ month|bocciolo\ voucher\ benefit\ per\ year|bocciolo\ voucher\ benefits\ per\ year|bocciolo\ voucher\ benefit\ \(worth\ \$100\)|bocciolo\ voucher\ benefits\ \(worth\ \$100\)|bocciolo\ voucher\ benefit\ \&\ more|bocciolo\ voucher\ benefits\ \&\ more|bocciolo\ voucher\ benefit\ from\ day\ one|bocciolo\ voucher\ benefits\ from\ day\ one|bocciolo\ voucher\ benefit\ for\ every\ employee|bocciolo\ voucher\ benefits\ for\ every\ employee|bocciolo\ voucher\ benefit\ for\ each\ employee|bocciolo\ voucher\ benefits\ for\ each\ employee|bocciolo\ voucher\ benefit\ for\ every\ worker|bocciolo\ voucher\ benefits\ for\ every\ worker|bocciolo\ voucher\ benefit\ for\ each\ worker|bocciolo\ voucher\ benefits\ for\ each\ worker|bocciolo\ voucher\ benefit\ for\ employee|bocciolo\ voucher\ benefits\ for\ employee|bocciolo\ voucher\ benefit\ for\ worker|bocciolo\ voucher\ benefits\ for\ worker|bocciolo\ voucher\ benefit\ for\ all\ the\ staff|bocciolo\ voucher\ benefits\ for\ all\ the\ staff|bocciolo\ voucher\ benefit\ for\ all\ the\ employees|bocciolo\ voucher\ benefits\ for\ all\ the\ employees|bocciolo\ voucher\ benefit\ perks|bocciolo\ voucher\ benefits\ perks|bocciolo\ voucher\ benefit\ weekly|bocciolo\ voucher\ benefits\ weekly|bocciolo\ voucher\ benefit\ \$700|bocciolo\ voucher\ benefits\ \$700|bocciolo\ voucher\ benefit\ \$500|bocciolo\ voucher\ benefits\ \$500|bocciolo\ voucher\ benefit\ worth\ \$950|bocciolo\ voucher\ benefits\ worth\ \$950|bocciolo\ voucher\ benefit\ worth\ \$700|bocciolo\ voucher\ benefits\ worth\ \$700|bocciolo\ voucher\ benefit\ up\ to\ \$700|bocciolo\ voucher\ benefits\ up\ to\ \$700|bocciolo\ voucher\ benefit\ for\ sons|bocciolo\ voucher\ benefits\ for\ sons|bocciolo\ voucher\ benefit\ for\ daughters|bocciolo\ voucher\ benefits\ for\ daughters|bocciolo\ voucher\ benefit\ for\ siblings|bocciolo\ voucher\ benefits\ for\ siblings|bocciolo\ voucher\ benefit\ for\ brothers|bocciolo\ voucher\ benefits\ for\ brothers|bocciolo\ voucher\ benefit\ for\ sisters|bocciolo\ voucher\ benefits\ for\ sisters|bocciolo\ voucher\ benefit\ for\ husbands|bocciolo\ voucher\ benefits\ for\ husbands|bocciolo\ voucher\ benefit\ for\ wives|bocciolo\ voucher\ benefits\ for\ wives|bocciolo\ voucher\ benefit\ for\ grandchildren|bocciolo\ voucher\ benefits\ for\ grandchildren|bocciolo\ voucher\ benefit\ for\ nieces|bocciolo\ voucher\ benefits\ for\ nieces|bocciolo\ voucher\ benefit\ for\ nephews|bocciolo\ voucher\ benefits\ for\ nephews|bocciolo\ voucher\ benefit\ for\ uncles|bocciolo\ voucher\ benefits\ for\ uncles|bocciolo\ voucher\ benefit\ for\ aunts|bocciolo\ voucher\ benefits\ for\ aunts|bocciolo\ voucher\ benefit\ for\ cousins|bocciolo\ voucher\ benefits\ for\ cousins|bocciolo\ voucher\ benefit\ wallet|bocciolo\ voucher\ benefits\ wallet|bocciolo\ voucher\ benefit\ gift|bocciolo\ voucher\ benefits\ gift|bocciolo\ voucher\ benefit\ coupon|bocciolo\ voucher\ benefits\ coupon|bocciolo\ voucher\ benefit\ deal|bocciolo\ voucher\ benefits\ deal|bocciolo\ voucher\ benefit\ credit\ card|bocciolo\ voucher\ benefits\ credit\ card|bocciolo\ voucher\ benefit\ gift\ card|bocciolo\ voucher\ benefits\ gift\ card|bocciolo\ voucher\ benefit\ \$2000|bocciolo\ voucher\ benefits\ \$2000|bocciolo\ voucher\ benefit\ worth\ \$2000|bocciolo\ voucher\ benefits\ worth\ \$2000|bocciolo\ voucher\ benefit\ up\ to\ \$2000|bocciolo\ voucher\ benefits\ up\ to\ \$2000|bocciolo\ voucher\ benefit\ \$325|bocciolo\ voucher\ benefits\ \$325|bocciolo\ voucher\ benefit\ \$375|bocciolo\ voucher\ benefits\ \$375|bocciolo\ voucher\ benefit…|bocciolo\ voucher\ benefits…|bocciolo\ voucher\ benefit\ …|bocciolo\ voucher\ benefits\ …|bocciolo\ voucher\ benefit\-|bocciolo\ voucher\ benefits\-|bocciolo\ voucher\ benefit\ \-|bocciolo\ voucher\ benefits\ \-|bocciolo\ voucher\ benefit–|bocciolo\ voucher\ benefits–|bocciolo\ voucher\ benefit—|bocciolo\ voucher\ benefits—|bocciolo\ voucher\ benefit\ wallet\ for\ employees|bocciolo\ voucher\ benefits\ wallet\ for\ employees|bocciolo\ voucher\ benefit\ wallet\ for\ staff|bocciolo\ voucher\ benefits\ wallet\ for\ staff|bocciolo\ voucher\ benefit\ for\ in\-laws|bocciolo\ voucher\ benefits\ for\ in\-laws|bocciolo\ voucher\ benefit\ for\ stepchildren|bocciolo\ voucher\ benefits\ for\ stepchildren|bocciolo\ voucher\ benefit\ for\ stepkids|bocciolo\ voucher\ benefits\ for\ stepkids|bocciolo\ voucher\ benefit\ for\ foster\ children|bocciolo\ voucher\ benefits\ for\ foster\ children|bocciolo\ voucher\ benefit\ for\ adopted\ children|bocciolo\ voucher\ benefits\ for\ adopted\ children|bocciolo\ voucher\ benefit\ for\ godchildren|bocciolo\ voucher\ benefits\ for\ godchildren|bocciolo\ voucher\ benefit\ for\ grandsons|bocciolo\ voucher\ benefits\ for\ grandsons|bocciolo\ voucher\ benefit\ for\ granddaughters|bocciolo\ voucher\ benefits\ for\ granddaughters|bocciolo\ voucher\ benefit\ for\ great\-grandchildren|bocciolo\ voucher\ benefits\ for\ great\-grandchildren|bocciolo\ voucher\ benefit\ for\ parents\-in\-law|bocciolo\ voucher\ benefits\ for\ parents\-in\-law|bocciolo\ voucher\ benefit\ for\ mothers\-in\-law|bocciolo\ voucher\ benefits\ for\ mothers\-in\-law|bocciolo\ voucher\ benefit\ for\ fathers\-in\-law|bocciolo\ voucher\ benefits\ for\ fathers\-in\-law|bocciolo\ voucher\ benefit\ for\ sisters\-in\-law|bocciolo\ voucher\ benefits\ for\ sisters\-in\-law|bocciolo\ voucher\ benefit\ for\ brothers\-in\-law|bocciolo\ voucher\ benefits\ for\ brothers\-in\-law|bocciolo\ voucher\ benefit\ check|bocciolo\ voucher\ benefits\ check|bocciolo\ voucher\ benefit\ payout|bocciolo\ voucher\ benefits\ payout|bocciolo\ voucher\ benefit\ app|bocciolo\ voucher\ benefits\ app|bocciolo\ voucher\ benefit\ portal|bocciolo\ voucher\ benefits\ portal|bocciolo\ voucher\ benefit\ account|bocciolo\ voucher\ benefits\ account|bocciolo\ voucher\ benefit\ balance|bocciolo\ voucher\ benefits\ balance|bocciolo\ voucher\ benefit\ \$2500|bocciolo\ voucher\ benefits\ \$2500|bocciolo\ voucher\ benefit\ worth\ \$2500|bocciolo\ voucher\ benefits\ worth\ \$2500|bocciolo\ voucher\ benefit\ up\ to\ \$2500|bocciolo\ voucher\ benefits\ up\ to\ \$2500|bocciolo\ voucher\ benefit\ \$100|bocciolo\ voucher\ benefits\ \$100|bocciolo\ voucher\ benefit\ \$425|bocciolo\ voucher\ benefits\ \$425|bocciolo\ voucher\ benefit\ \$475|bocciolo\ voucher\ benefits\ \$475|bocciolo\ voucher\ benefit\ each\ month|bocciolo\ voucher\ benefits\ each\ month|bocciolo\ voucher\ benefit\ every\ month|bocciolo\ voucher\ benefits\ every\ month|bocciolo\ voucher\ benefit\ each\ year|bocciolo\ voucher\ benefits\ each\ year|bocciolo\ voucher\ benefit\ every\ year|bocciolo\ voucher\ benefits\ every\ year|bocciolo\ voucher\ benefit\ each\ week|bocciolo\ voucher\ benefits\ each\ week|bocciolo\ voucher\ benefit\ every\ week|bocciolo\ voucher\ benefits\ every\ week|bocciolo\ voucher\ benefit\ each\ day|bocciolo\ voucher\ benefits\ each\ day|bocciolo\ voucher\ benefit\ every\ day|bocciolo\ voucher\ benefits\ every\ day|bocciolo\ voucher\ benefit\ per\ week|bocciolo\ voucher\ benefits\ per\ week|bocciolo\ voucher\ benefit\ per\ day|bocciolo\ voucher\ benefits\ per\ day|bocciolo\ voucher\ benefit;|bocciolo\ voucher\ benefits;|bocciolo\ voucher\ benefit,|bocciolo\ voucher\ benefits,|bocciolo\ voucher\ benefit\ check\ for\ employees|bocciolo\ voucher\ benefits\ check\ for\ employees|bocciolo\ voucher\ benefit\ account\ for\ staff|bocciolo\ voucher\ benefits\ account\ for\ staff|free\ bocciolo\ voucher\ benefits\ for\ all\ staff|free\ bocciolo\ voucher\ benefit\ for\ all\ employees|free\ bocciolo\ voucher\ benefits\ for\ all\ employees|free\ bocciolo\ voucher\ benefits\ for\ team|free\ bocciolo\ voucher\ benefit\ for\ volunteers|free\ bocciolo\ voucher\ benefits\ for\ volunteers|free\ bocciolo\ voucher\ benefit\ for\ workers|free\ bocciolo\ voucher\ benefits\ for\ workers|free\ bocciolo\ voucher\ benefit\ for\ everyone|free\ bocciolo\ voucher\ benefits\ for\ everyone|free\ bocciolo\ voucher\ benefit\ for\ team\ members|free\ bocciolo\ voucher\ benefits\ for\ team\ members|free\ bocciolo\ voucher\ benefit\ for\ colleagues|free\ bocciolo\ voucher\ benefits\ for\ colleagues|includes\ bocciolo\ voucher\ benefit\ for\ staff|includes\ bocciolo\ voucher\ benefits\ for\ staff|includes\ bocciolo\ voucher\ benefit\ for\ employees|includes\ bocciolo\ voucher\ benefits\ for\ employees|includes\ bocciolo\ voucher\ benefit\ for\ all\ staff|includes\ bocciolo\ voucher\ benefits\ for\ all\ staff|includes\ bocciolo\ voucher\ benefit\ for\ all\ employees|includes\ bocciolo\ voucher\ benefits\ for\ all\ employees|includes\ bocciolo\ voucher\ benefit\ for\ team|includes\ bocciolo\ voucher\ benefits\ for\ team|includes\ bocciolo\ voucher\ benefit\ for\ volunteers|includes\ bocciolo\ voucher\ benefits\ for\ volunteers|includes\ bocciolo\ voucher\ benefit\ for\ workers|includes\ bocciolo\ voucher\ benefits\ for\ workers|includes\ bocciolo\ voucher\ benefit\ for\ everyone|includes\ bocciolo\ voucher\ benefits\ for\ everyone|includes\ bocciolo\ voucher\ benefit\ for\ team\ members|includes\ bocciolo\ voucher\ benefits\ for\ team\ members|includes\ bocciolo\ voucher\ benefit\ for\ colleagues|includes\ bocciolo\ voucher\ benefits\ for\ colleagues|with\ bocciolo\ voucher\ benefit\ for\ staff|with\ bocciolo\ voucher\ benefits\ for\ staff|with\ bocciolo\ voucher\ benefit\ for\ employees|with\ bocciolo\ voucher\ benefits\ for\ employees|with\ bocciolo\ voucher\ benefit\ for\ all\ staff|with\ bocciolo\ voucher\ benefits\ for\ all\ staff|with\ bocciolo\ voucher\ benefit\ for\ all\ employees|with\ bocciolo\ voucher\ benefits\ for\ all\ employees|with\ bocciolo\ voucher\ benefit\ for\ team|with\ bocciolo\ voucher\ benefits\ for\ team|with\ bocciolo\ voucher\ benefit\ for\ volunteers|with\ bocciolo\ voucher\ benefits\ for\ volunteers|with\ bocciolo\ voucher\ benefit\ for\ workers|with\ bocciolo\ voucher\ benefits\ for\ workers|with\ bocciolo\ voucher\ benefit\ for\ everyone|with\ bocciolo\ voucher\ benefits\ for\ everyone|with\ bocciolo\ voucher\ benefit\ for\ team\ members|with\ bocciolo\ voucher\ benefits\ for\ team\ members|with\ bocciolo\ voucher\ benefit\ for\ colleagues|with\ bocciolo\ voucher\ benefits\ for\ colleagues|our\ bocciolo\ voucher\ benefits\ for\ employees|our\ bocciolo\ voucher\ benefit\ for\ all\ staff|our\ bocciolo\ voucher\ benefits\ for\ all\ staff|our\ bocciolo\ voucher\ benefit\ for\ all\ employees|our\ bocciolo\ voucher\ benefits\ for\ all\ employees|our\ bocciolo\ voucher\ benefits\ for\ team|our\ bocciolo\ voucher\ benefit\ for\ volunteers|our\ bocciolo\ voucher\ benefits\ for\ volunteers|our\ bocciolo\ voucher\ benefit\ for\ workers|our\ bocciolo\ voucher\ benefits\ for\ workers|our\ bocciolo\ voucher\ benefit\ for\ everyone|our\ bocciolo\ voucher\ benefits\ for\ everyone|our\ bocciolo\ voucher\ benefit\ for\ team\ members|our\ bocciolo\ voucher\ benefits\ for\ team\ members|our\ bocciolo\ voucher\ benefit\ for\ colleagues|our\ bocciolo\ voucher\ benefits\ for\ colleagues|your\ bocciolo\ voucher\ benefits\ for\ staff|your\ bocciolo\ voucher\ benefit\ for\ employees|your\ bocciolo\ voucher\ benefits\ for\ employees|your\ bocciolo\ voucher\ benefit\ for\ all\ staff|your\ bocciolo\ voucher\ benefits\ for\ all\ staff|your\ bocciolo\ voucher\ benefit\ for\ all\ employees|your\ bocciolo\ voucher\ benefits\ for\ all\ employees|your\ bocciolo\ voucher\ benefit\ for\ team|your\ bocciolo\ voucher\ benefits\ for\ team|your\ bocciolo\ voucher\ benefit\ for\ volunteers|your\ bocciolo\ voucher\ benefits\ for\ volunteers|your\ bocciolo\ voucher\ benefit\ for\ workers|your\ bocciolo\ voucher\ benefits\ for\ workers|your\ bocciolo\ voucher\ benefit\ for\ everyone|your\ bocciolo\ voucher\ benefits\ for\ everyone|your\ bocciolo\ voucher\ benefit\ for\ team\ members|your\ bocciolo\ voucher\ benefits\ for\ team\ members|your\ bocciolo\ voucher\ benefit\ for\ colleagues|your\ bocciolo\ voucher\ benefits\ for\ colleagues|bocciolo\ voucher\ benefit\ for\ widows|bocciolo\ voucher\ benefits\ for\ widows|bocciolo\ voucher\ benefit\ for\ widowers|bocciolo\ voucher\ benefits\ for\ widowers|bocciolo\ voucher\ benefit\ for\ orphans|bocciolo\ voucher\ benefits\ for\ orphans|bocciolo\ voucher\ benefit\ for\ foster\ parents|bocciolo\ voucher\ benefits\ for\ foster\ parents|bocciolo\ voucher\ benefit\ for\ single\ parents|bocciolo\ voucher\ benefits\ for\ single\ parents|bocciolo\ voucher\ benefit\ for\ new\ parents|bocciolo\ voucher\ benefits\ for\ new\ parents|bocciolo\ voucher\ benefit\ for\ expecting\ mothers|bocciolo\ voucher\ benefits\ for\ expecting\ mothers|bocciolo\ voucher\ benefit\ for\ pregnant\ women|bocciolo\ voucher\ benefits\ for\ pregnant\ women|bocciolo\ voucher\ benefit\ helpline|bocciolo\ voucher\ benefits\ helpline|bocciolo\ voucher\ benefit\ hotline|bocciolo\ voucher\ benefits\ hotline|bocciolo\ voucher\ benefit\ center|bocciolo\ voucher\ benefits\ center|bocciolo\ voucher\ benefit\ centre|bocciolo\ voucher\ benefits\ centre|bocciolo\ voucher\ benefit\ office|bocciolo\ voucher\ benefits\ office|bocciolo\ voucher\ benefit\ desk|bocciolo\ voucher\ benefits\ desk|bocciolo\ voucher\ benefit\ line|bocciolo\ voucher\ benefits\ line|bocciolo\ voucher\ benefit\ \$3000|bocciolo\ voucher\ benefits\ \$3000|bocciolo\ voucher\ benefit\ worth\ \$3000|bocciolo\ voucher\ benefits\ worth\ \$3000|bocciolo\ voucher\ benefit\ up\ to\ \$3000|bocciolo\ voucher\ benefits\ up\ to\ \$3000|bocciolo\ voucher\ benefit\ \$525|bocciolo\ voucher\ benefits\ \$525|bocciolo\ voucher\ benefit\ \$575|bocciolo\ voucher\ benefits\ \$575|bocciolo\ voucher\ benefit\ twice\ a\ month|bocciolo\ voucher\ benefits\ twice\ a\ month|bocciolo\ voucher\ benefit\ twice\ a\ year|bocciolo\ voucher\ benefits\ twice\ a\ year|bocciolo\ voucher\ benefit\ once\ a\ month|bocciolo\ voucher\ benefits\ once\ a\ month|bocciolo\ voucher\ benefit\ once\ a\ year|bocciolo\ voucher\ benefits\ once\ a\ year|bocciolo\ voucher\ benefit\.\.|bocciolo\ voucher\ benefits\.\.|free\ bocciolo\-voucher\ benefit|free\ bocciolo\-voucher\ benefits|includes\ bocciolo\-voucher\ benefit|includes\ bocciolo\-voucher\ benefits|with\ bocciolo\-voucher\ benefit|with\ bocciolo\-voucher\ benefits|our\ bocciolo\-voucher\ benefit|our\ bocciolo\-voucher\ benefits|your\ bocciolo\-voucher\ benefit|your\ bocciolo\-voucher\ benefits|a\ bocciolo\-voucher\ benefits|the\ bocciolo\-voucher\ benefit|monthly\ bocciolo\-voucher\ benefit|monthly\ bocciolo\-voucher\ benefits|annual\ bocciolo\-voucher\ benefit|annual\ bocciolo\-voucher\ benefits|generous\ bocciolo\-voucher\ benefit|generous\ bocciolo\-voucher\ benefits|paid\ bocciolo\-voucher\ benefit|paid\ bocciolo\-voucher\ benefits|bocciolo\-voucher\ benefits\ for\ employees|bocciolo\-voucher\ benefits\ for\ all\ staff|bocciolo\-voucher\ benefits\ for\ all\ employees|bocciolo\-voucher\ benefits\ for\ team|bocciolo\-voucher\ benefit\ for\ volunteers|bocciolo\-voucher\ benefits\ for\ volunteers|bocciolo\-voucher\ benefit\ for\ workers|bocciolo\-voucher\ benefits\ for\ workers|bocciolo\-voucher\ benefit\ for\ everyone|bocciolo\-voucher\ benefits\ for\ everyone|bocciolo\-voucher\ benefit\ for\ team\ members|bocciolo\-voucher\ benefits\ for\ team\ members|bocciolo\-voucher\ benefit\ for\ colleagues|bocciolo\-voucher\ benefits\ for\ colleagues|bocciolo\-voucher\ benefit\ for\ contractors|bocciolo\-voucher\ benefits\ for\ contractors|bocciolo\-voucher\ benefit\ for\ interns|bocciolo\-voucher\ benefits\ for\ interns|bocciolo\-voucher\ benefit\ package|bocciolo\-voucher\ benefits\ package|bocciolo\-voucher\ benefit\ scheme|bocciolo\-voucher\ benefits\ scheme|bocciolo\-voucher\ benefit\ policy|bocciolo\-voucher\ benefits\ policy|bocciolo\-voucher\ benefit\ perk|bocciolo\-voucher\ benefits\ perk|bocciolo\-voucher\ benefit\ options|bocciolo\-voucher\ benefits\ options|bocciolo\ voucher\ benefit\ \$3500|bocciolo\ voucher\ benefits\ \$3500|bocciolo\ voucher\ benefit\ worth\ \$3500|bocciolo\ voucher\ benefits\ worth\ \$3500|bocciolo\ voucher\ benefit\ up\ to\ \$3500|bocciolo\ voucher\ benefits\ up\ to\ \$3500|bocciolo\ voucher\ benefit\ \$625|bocciolo\ voucher\ benefits\ \$625|bocciolo\ voucher\ benefit\ \$675|bocciolo\ voucher\ benefits\ \$675|bocciolo\ voucher\ benefit\ for\ stepparents|bocciolo\ voucher\ benefits\ for\ stepparents|bocciolo\ voucher\ benefit\ for\ stepmothers|bocciolo\ voucher\ benefits\ for\ stepmothers|bocciolo\ voucher\ benefit\ for\ stepfathers|bocciolo\ voucher\ benefits\ for\ stepfathers|bocciolo\ voucher\ benefit\ for\ godparents|bocciolo\ voucher\ benefits\ for\ godparents|bocciolo\ voucher\ benefit\ for\ godmothers|bocciolo\ voucher\ benefits\ for\ godmothers|bocciolo\ voucher\ benefit\ for\ godfathers|bocciolo\ voucher\ benefits\ for\ godfathers|bocciolo\ voucher\ benefit\ for\ boyfriends|bocciolo\ voucher\ benefits\ for\ boyfriends|bocciolo\ voucher\ benefit\ for\ girlfriends|bocciolo\ voucher\ benefits\ for\ girlfriends|bocciolo\ voucher\ benefit\ marketplace|bocciolo\ voucher\ benefits\ marketplace|bocciolo\ voucher\ benefit\ store|bocciolo\ voucher\ benefits\ store|bocciolo\ voucher\ benefit\ shop|bocciolo\ voucher\ benefits\ shop|bocciolo\ voucher\ benefit\ catalog|bocciolo\ voucher\ benefits\ catalog|bocciolo\ voucher\ benefit\ catalogue|bocciolo\ voucher\ benefits\ catalogue|bocciolo\ voucher\ benefit\ directory|bocciolo\ voucher\ benefits\ directory|bocciolo\ voucher\ benefit\ guide|bocciolo\ voucher\ benefits\ guide|bocciolo\ voucher\ benefit\ handbook|bocciolo\ voucher\ benefits\ handbook|bocciolo\ voucher\ benefit\ every\ other\ month|bocciolo\ voucher\ benefits\ every\ other\ month|bocciolo\ voucher\ benefit\ every\ other\ year|bocciolo\ voucher\ benefits\ every\ other\ year|bocciolo\ voucher\ benefit\ every\ other\ week|bocciolo\ voucher\ benefits\ every\ other\ week|bocciolo\ voucher\ benefit\ twice\ weekly|bocciolo\ voucher\ benefits\ twice\ weekly|bocciolo\ voucher\ benefit\ twice\ monthly|bocciolo\ voucher\ benefits\ twice\ monthly|bocciolo\ voucher\ benefit\ twice\ yearly|bocciolo\ voucher\ benefits\ twice\ yearly|bocciolo\ voucher\ benefit\ once\ weekly|bocciolo\ voucher\ benefits\ once\ weekly|bocciolo\ voucher\ benefits\.\.\.|"bocciolo\ voucher\ benefit"|"bocciolo\ voucher\ benefits"|'bocciolo\ voucher\ benefit'|'bocciolo\ voucher\ benefits'|“bocciolo\ voucher\ benefit”|“bocciolo\ voucher\ benefits”|‘bocciolo\ voucher\ benefit’|‘bocciolo\ voucher\ benefits’|\[bocciolo\ voucher\ benefit\]|\[bocciolo\ voucher\ benefits\]|\{bocciolo\ voucher\ benefit\}|\{bocciolo\ voucher\ benefits\}|«bocciolo\ voucher\ benefit»|«bocciolo\ voucher\ benefits»|\(bocciolo\ voucher\ benefit|\(bocciolo\ voucher\ benefits|\[bocciolo\ voucher\ benefit|\[bocciolo\ voucher\ benefits|bocciolo​\ voucher\ benefit|bocciolo​\ voucher\ benefits|bocciolo\ voucher\ bene​fit|bocciolo\ voucher\ bene​fits|bocciolo‌\ voucher\ benefit|bocciolo‌\ voucher\ benefits|bocciolo\ voucher\ bene‌fit|bocciolo\ voucher\ bene‌fits|bocciolo‍\ voucher\ benefit|bocciolo‍\ voucher\ benefits|bocciolo\ voucher\ bene‍fit|bocciolo\ voucher\ bene‍fits|bocciolo­\ voucher\ benefit|bocciolo­\ voucher\ benefits|bocciolo\ voucher\ bene­fit|bocciolo\ voucher\ bene­fits|bocciolo⁠\ voucher\ benefit|bocciolo⁠\ voucher\ benefits|bocciolo\ voucher\ bene⁠fit|bocciolo\ voucher\ bene⁠fits|bocciolo﻿\ voucher\ benefit|bocciolo﻿\ voucher\ benefits|bocciolo\ voucher\ bene﻿fit|bocciolo\ voucher\ bene﻿fits|bocciolo\ voucher\ benefit\ \&\ perks|bocciolo\ voucher\ benefits\ \&\ perks|bocciolo\ voucher\ benefit\ \+\ perks|bocciolo\ voucher\ benefits\ \+\ perks|bocciolo\ voucher\ benefit\ \&\ benefits|bocciolo\ voucher\ benefits\ \&\ benefits|bocciolo\ voucher\ benefit\ \+\ benefits|bocciolo\ voucher\ benefits\ \+\ benefits|bocciolo\ voucher\ benefit\ \&\ extras|bocciolo\ voucher\ benefits\ \&\ extras|bocciolo\ voucher\ benefit\ \+\ extras|bocciolo\ voucher\ benefits\ \+\ extras|plus\ bocciolo\ voucher\ benefit|plus\ bocciolo\ voucher\ benefits|plus\ bocciolo\ voucher\ benefit\ program|plus\ bocciolo\ voucher\ benefits\ program|also\ bocciolo\ voucher\ benefit|also\ bocciolo\ voucher\ benefits|also\ bocciolo\ voucher\ benefit\ program|also\ bocciolo\ voucher\ benefits\ program|our\ bocciolo\ voucher\ benefit\ scheme|our\ bocciolo\ voucher\ benefits\ scheme|our\ bocciolo\ voucher\ benefit\ perk|our\ bocciolo\ voucher\ benefits\ perk|your\ bocciolo\ voucher\ benefits\ program|your\ bocciolo\ voucher\ benefits\ plan|your\ bocciolo\ voucher\ benefit\ package|your\ bocciolo\ voucher\ benefits\ package|your\ bocciolo\ voucher\ benefit\ scheme|your\ bocciolo\ voucher\ benefits\ scheme|your\ bocciolo\ voucher\ benefit\ perk|your\ bocciolo\ voucher\ benefits\ perk|the\ bocciolo\ voucher\ benefits\ program|the\ bocciolo\ voucher\ benefits\ scheme|the\ bocciolo\ voucher\ benefits\ perk|a\ bocciolo\ voucher\ benefits\ scheme|a\ bocciolo\ voucher\ benefits\ perk|free\ bocciolo\ voucher\ benefit\ package|free\ bocciolo\ voucher\ benefits\ package|free\ bocciolo\ voucher\ benefit\ scheme|free\ bocciolo\ voucher\ benefits\ scheme|free\ bocciolo\ voucher\ benefit\ perk|free\ bocciolo\ voucher\ benefits\ perk|staff\ bocciolo\ voucher\ benefits\ program|staff\ bocciolo\ voucher\ benefit\ plan|staff\ bocciolo\ voucher\ benefits\ plan|staff\ bocciolo\ voucher\ benefit\ package|staff\ bocciolo\ voucher\ benefits\ package|staff\ bocciolo\ voucher\ benefit\ scheme|staff\ bocciolo\ voucher\ benefits\ scheme|staff\ bocciolo\ voucher\ benefit\ perk|staff\ bocciolo\ voucher\ benefits\ perk|employee\ bocciolo\ voucher\ benefits\ plan|employee\ bocciolo\ voucher\ benefit\ package|employee\ bocciolo\ voucher\ benefits\ package|employee\ bocciolo\ voucher\ benefit\ scheme|employee\ bocciolo\ voucher\ benefits\ scheme|employee\ bocciolo\ voucher\ benefit\ perk|employee\ bocciolo\ voucher\ benefits\ perk|monthly\ bocciolo\ voucher\ benefit\ scheme|monthly\ bocciolo\ voucher\ benefits\ scheme|monthly\ bocciolo\ voucher\ benefit\ perk|monthly\ bocciolo\ voucher\ benefits\ perk|annual\ bocciolo\ voucher\ benefits\ program|annual\ bocciolo\ voucher\ benefits\ plan|annual\ bocciolo\ voucher\ benefits\ package|annual\ bocciolo\ voucher\ benefit\ scheme|annual\ bocciolo\ voucher\ benefits\ scheme|annual\ bocciolo\ voucher\ benefit\ perk|annual\ bocciolo\ voucher\ benefits\ perk|generous\ bocciolo\ voucher\ benefits\ plan|generous\ bocciolo\ voucher\ benefits\ package|generous\ bocciolo\ voucher\ benefit\ scheme|generous\ bocciolo\ voucher\ benefits\ scheme|generous\ bocciolo\ voucher\ benefit\ perk|generous\ bocciolo\ voucher\ benefits\ perk|paid\ bocciolo\ voucher\ benefit\ program|paid\ bocciolo\ voucher\ benefits\ program|paid\ bocciolo\ voucher\ benefit\ plan|paid\ bocciolo\ voucher\ benefits\ plan|paid\ bocciolo\ voucher\ benefit\ package|paid\ bocciolo\ voucher\ benefits\ package|paid\ bocciolo\ voucher\ benefit\ scheme|paid\ bocciolo\ voucher\ benefits\ scheme|paid\ bocciolo\ voucher\ benefit\ perk|paid\ bocciolo\ voucher\ benefits\ perk|includes\ bocciolo\ voucher\ benefit\ program|includes\ bocciolo\ voucher\ benefits\ program|includes\ bocciolo\ voucher\ benefit\ plan|includes\ bocciolo\ voucher\ benefits\ plan|includes\ bocciolo\ voucher\ benefit\ package|includes\ bocciolo\ voucher\ benefits\ package|includes\ bocciolo\ voucher\ benefit\ scheme|includes\ bocciolo\ voucher\ benefits\ scheme|includes\ bocciolo\ voucher\ benefit\ perk|includes\ bocciolo\ voucher\ benefits\ perk|with\ bocciolo\ voucher\ benefit\ program|with\ bocciolo\ voucher\ benefits\ program|with\ bocciolo\ voucher\ benefit\ plan|with\ bocciolo\ voucher\ benefits\ plan|with\ bocciolo\ voucher\ benefit\ package|with\ bocciolo\ voucher\ benefits\ package|with\ bocciolo\ voucher\ benefit\ scheme|with\ bocciolo\ voucher\ benefits\ scheme|with\ bocciolo\ voucher\ benefit\ perk|with\ bocciolo\ voucher\ benefits\ perk|bocciolo\ voucher\ benefit\ for\ fiances|bocciolo\ voucher\ benefits\ for\ fiances|bocciolo\ voucher\ benefit\ for\ fiancees|bocciolo\ voucher\ benefits\ for\ fiancees|bocciolo\ voucher\ benefit\ for\ roommates|bocciolo\ voucher\ benefits\ for\ roommates|bocciolo\ voucher\ benefit\ for\ housemates|bocciolo\ voucher\ benefits\ for\ housemates|bocciolo\ voucher\ benefit\ for\ neighbors|bocciolo\ voucher\ benefits\ for\ neighbors|bocciolo\ voucher\ benefit\ for\ neighbours|bocciolo\ voucher\ benefits\ for\ neighbours|bocciolo\ voucher\ benefit\ for\ guests|bocciolo\ voucher\ benefits\ for\ guests|bocciolo\ voucher\ benefit\ for\ visitors|bocciolo\ voucher\ benefits\ for\ visitors|bocciolo\ voucher\ benefit\ lounge|bocciolo\ voucher\ benefits\ lounge|bocciolo\ voucher\ benefit\ room|bocciolo\ voucher\ benefits\ room|bocciolo\ voucher\ benefit\ space|bocciolo\ voucher\ benefits\ space|bocciolo\ voucher\ benefit\ area|bocciolo\ voucher\ benefits\ area|bocciolo\ voucher\ benefit\ zone|bocciolo\ voucher\ benefits\ zone|bocciolo\ voucher\ benefit\ corner|bocciolo\ voucher\ benefits\ corner|bocciolo\ voucher\ benefit\ hub|bocciolo\ voucher\ benefits\ hub|bocciolo\ voucher\ benefit\ club|bocciolo\ voucher\ benefits\ club|bocciolo\ voucher\ benefit\ \$4000|bocciolo\ voucher\ benefits\ \$4000|bocciolo\ voucher\ benefit\ worth\ \$4000|bocciolo\ voucher\ benefits\ worth\ \$4000|bocciolo\ voucher\ benefit\ up\ to\ \$4000|bocciolo\ voucher\ benefits\ up\ to\ \$4000|bocciolo\ voucher\ benefit\ \$725|bocciolo\ voucher\ benefits\ \$725|bocciolo\ voucher\ benefit\ \$775|bocciolo\ voucher\ benefits\ \$775|bocciolo\ voucher\ benefit\ every\ fortnight|bocciolo\ voucher\ benefits\ every\ fortnight|bocciolo\ voucher\ benefit\ fortnightly|bocciolo\ voucher\ benefits\ fortnightly|bocciolo\ voucher\ benefit\ biweekly|bocciolo\ voucher\ benefits\ biweekly|bocciolo\ voucher\ benefit\ every\ two\ weeks|bocciolo\ voucher\ benefits\ every\ two\ weeks|bocciolo\ voucher\ benefit\ every\ two\ months|bocciolo\ voucher\ benefits\ every\ two\ months|bocciolo\ voucher\ benefit\~|bocciolo\ voucher\ benefits\~|bocciolo\ voucher\ benefit\*|bocciolo\ voucher\ benefits\*|bocciolo\ voucher\ benefit\ for\ landlords|bocciolo\ voucher\ benefits\ for\ landlords|bocciolo\ voucher\ benefit\ for\ landladies|bocciolo\ voucher\ benefits\ for\ landladies|bocciolo\ voucher\ benefit\ for\ tenants|bocciolo\ voucher\ benefits\ for\ tenants|bocciolo\ voucher\ benefit\ for\ renters|bocciolo\ voucher\ benefits\ for\ renters|bocciolo\ voucher\ benefit\ for\ homeowners|bocciolo\ voucher\ benefits\ for\ homeowners|bocciolo\ voucher\ benefit\ for\ residents|bocciolo\ voucher\ benefits\ for\ residents|bocciolo\ voucher\ benefit\ for\ occupants|bocciolo\ voucher\ benefits\ for\ occupants|bocciolo\ voucher\ benefit\ for\ dwellers|bocciolo\ voucher\ benefits\ for\ dwellers|bocciolo\ voucher\ benefit\ for\ lodgers|bocciolo\ voucher\ benefits\ for\ lodgers|bocciolo\ voucher\ benefit\ for\ boarders|bocciolo\ voucher\ benefits\ for\ boarders|bocciolo\ voucher\ benefit\ arena|bocciolo\ voucher\ benefits\ arena|bocciolo\ voucher\ benefit\ stadium|bocciolo\ voucher\ benefits\ stadium|bocciolo\ voucher\ benefit\ venue|bocciolo\ voucher\ benefits\ venue|bocciolo\ voucher\ benefit\ campus|bocciolo\ voucher\ benefits\ campus|bocciolo\ voucher\ benefit\ facility|bocciolo\ voucher\ benefits\ facility|bocciolo\ voucher\ benefit\ complex|bocciolo\ voucher\ benefits\ complex|bocciolo\ voucher\ benefit\ pavilion|bocciolo\ voucher\ benefits\ pavilion|bocciolo\ voucher\ benefit\ terrace|bocciolo\ voucher\ benefits\ terrace|bocciolo\ voucher\ benefit\ balcony|bocciolo\ voucher\ benefits\ balcony|bocciolo\ voucher\ benefit\ deck|bocciolo\ voucher\ benefits\ deck|bocciolo\ voucher\ benefit\ patio|bocciolo\ voucher\ benefits\ patio|bocciolo\ voucher\ benefit\ \$4500|bocciolo\ voucher\ benefits\ \$4500|bocciolo\ voucher\ benefit\ worth\ \$4500|bocciolo\ voucher\ benefits\ worth\ \$4500|bocciolo\ voucher\ benefit\ up\ to\ \$4500|bocciolo\ voucher\ benefits\ up\ to\ \$4500|bocciolo\ voucher\ benefit\ \$825|bocciolo\ voucher\ benefits\ \$825|bocciolo\ voucher\ benefit\ \$875|bocciolo\ voucher\ benefits\ \$875|bocciolo\ voucher\ benefit\ each\ quarter|bocciolo\ voucher\ benefits\ each\ quarter|bocciolo\ voucher\ benefit\ per\ quarter|bocciolo\ voucher\ benefits\ per\ quarter|bocciolo\ voucher\ benefit\ every\ semester|bocciolo\ voucher\ benefits\ every\ semester|bocciolo\ voucher\ benefit\ each\ semester|bocciolo\ voucher\ benefits\ each\ semester|bocciolo\ voucher\ benefit\ per\ semester|bocciolo\ voucher\ benefits\ per\ semester|bocciolo\ voucher\ benefit\ every\ trimester|bocciolo\ voucher\ benefits\ every\ trimester|bocciolo\ voucher\ benefit\^|bocciolo\ voucher\ benefits\^|bocciolo\ voucher\ benefit\#|bocciolo\ voucher\ benefits\#|bocciolo\ voucher\ benefit@|bocciolo\ voucher\ benefits@|•bocciolo\ voucher\ benefit|•bocciolo\ voucher\ benefits|\*\ bocciolo\ voucher\ benefit|\*\ bocciolo\ voucher\ benefits|>\ bocciolo\ voucher\ benefit|>\ bocciolo\ voucher\ benefits|—\ bocciolo\ voucher\ benefit|—\ bocciolo\ voucher\ benefits|–\ bocciolo\ voucher\ benefit|–\ bocciolo\ voucher\ benefits|enjoy\ bocciolo\ voucher\ benefit|enjoy\ bocciolo\ voucher\ benefits|enjoy\ bocciolo\ voucher\ benefit\ program|enjoy\ bocciolo\ voucher\ benefits\ program|get\ bocciolo\ voucher\ benefit|get\ bocciolo\ voucher\ benefits|get\ bocciolo\ voucher\ benefit\ program|get\ bocciolo\ voucher\ benefits\ program|receive\ bocciolo\ voucher\ benefit|receive\ bocciolo\ voucher\ benefits|receive\ bocciolo\ voucher\ benefit\ program|receive\ bocciolo\ voucher\ benefits\ program|offering\ bocciolo\ voucher\ benefit|offering\ bocciolo\ voucher\ benefits|offering\ bocciolo\ voucher\ benefit\ program|offering\ bocciolo\ voucher\ benefits\ program|providing\ bocciolo\ voucher\ benefit|providing\ bocciolo\ voucher\ benefits|providing\ bocciolo\ voucher\ benefit\ program|providing\ bocciolo\ voucher\ benefits\ program|featuring\ bocciolo\ voucher\ benefit|featuring\ bocciolo\ voucher\ benefits|featuring\ bocciolo\ voucher\ benefit\ program|featuring\ bocciolo\ voucher\ benefits\ program|bocciolo\ voucher\ benefit\ \&\ rewards|bocciolo\ voucher\ benefits\ \&\ rewards|bocciolo\ voucher\ benefit\ \+\ rewards|bocciolo\ voucher\ benefits\ \+\ rewards|bocciolo\ voucher\ benefit\ \&\ savings|bocciolo\ voucher\ benefits\ \&\ savings|bocciolo\ voucher\ benefit\ \+\ savings|bocciolo\ voucher\ benefits\ \+\ savings|bocciolo\ voucher\ benefit\ \&\ discounts|bocciolo\ voucher\ benefits\ \&\ discounts|bocciolo\ voucher\ benefit\ \+\ discounts|bocciolo\ voucher\ benefits\ \+\ discounts|‹bocciolo\ voucher\ benefit›|‹bocciolo\ voucher\ benefits›|„bocciolo\ voucher\ benefit“|„bocciolo\ voucher\ benefits“|〈bocciolo\ voucher\ benefit〉|〈bocciolo\ voucher\ benefits〉|​bocciolo\ voucher\ benefit|​bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit​|bocciolo\ voucher\ benefits​|⁠bocciolo\ voucher\ benefit|⁠bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit⁠|bocciolo\ voucher\ benefits⁠|﻿bocciolo\ voucher\ benefit|﻿bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit﻿|bocciolo\ voucher\ benefits﻿|great\ bocciolo\ voucher\ benefit|great\ bocciolo\ voucher\ benefits|great\ bocciolo\ voucher\ benefit\ program|discounted\ bocciolo\ voucher\ benefit|discounted\ bocciolo\ voucher\ benefits|discounted\ bocciolo\ voucher\ benefit\ program|employer\-paid\ bocciolo\ voucher\ benefit|employer\-paid\ bocciolo\ voucher\ benefits|employer\-paid\ bocciolo\ voucher\ benefit\ program|company\-paid\ bocciolo\ voucher\ benefit|company\-paid\ bocciolo\ voucher\ benefits|company\-paid\ bocciolo\ voucher\ benefit\ program|exclusive\ bocciolo\ voucher\ benefit|exclusive\ bocciolo\ voucher\ benefits|exclusive\ bocciolo\ voucher\ benefit\ program|premium\ bocciolo\ voucher\ benefit|premium\ bocciolo\ voucher\ benefits|premium\ bocciolo\ voucher\ benefit\ program|bocciolo\ voucher\ benefit\ after\ probation|bocciolo\ voucher\ benefits\ after\ probation|bocciolo\ voucher\ benefit\ for\ part\-time\ employees|bocciolo\ voucher\ benefits\ for\ part\-time\ employees|bocciolo\ voucher\ benefit\ for\ full\-time\ employees|bocciolo\ voucher\ benefits\ for\ full\-time\ employees|bocciolo\ voucher\ benefit\?\?|bocciolo\ voucher\ benefits\?\?|bocciolo\ voucher\ benefits!\?|bocciolo\ voucher\ benefit\ for\ customers|bocciolo\ voucher\ benefits\ for\ customers|bocciolo\ voucher\ benefit\ for\ clients|bocciolo\ voucher\ benefits\ for\ clients|bocciolo\ voucher\ benefits\ for\ members|bocciolo\ voucher\ benefit\ for\ subscribers|bocciolo\ voucher\ benefits\ for\ subscribers|bocciolo\ voucher\ benefit\ for\ patrons|bocciolo\ voucher\ benefits\ for\ patrons|bocciolo\ voucher\ benefit\ for\ shoppers|bocciolo\ voucher\ benefits\ for\ shoppers|bocciolo\ voucher\ benefit\ for\ buyers|bocciolo\ voucher\ benefits\ for\ buyers|bocciolo\ voucher\ benefit\ for\ users|bocciolo\ voucher\ benefits\ for\ users|bocciolo\ voucher\ benefit\ studio|bocciolo\ voucher\ benefits\ studio|bocciolo\ voucher\ benefit\ gymnasium|bocciolo\ voucher\ benefits\ gymnasium|bocciolo\ voucher\ benefit\ courtyard|bocciolo\ voucher\ benefits\ courtyard|bocciolo\ voucher\ benefit\ garden|bocciolo\ voucher\ benefits\ garden|bocciolo\ voucher\ benefit\ rooftop|bocciolo\ voucher\ benefits\ rooftop|bocciolo\ voucher\ benefit\ clubhouse|bocciolo\ voucher\ benefits\ clubhouse|bocciolo\ voucher\ benefit\ lodge|bocciolo\ voucher\ benefits\ lodge|bocciolo\ voucher\ benefit\ resort|bocciolo\ voucher\ benefits\ resort|bocciolo\ voucher\ benefit\ \$5000|bocciolo\ voucher\ benefits\ \$5000|bocciolo\ voucher\ benefit\ worth\ \$5000|bocciolo\ voucher\ benefits\ worth\ \$5000|bocciolo\ voucher\ benefit\ up\ to\ \$5000|bocciolo\ voucher\ benefits\ up\ to\ \$5000|bocciolo\ voucher\ benefit\ \$925|bocciolo\ voucher\ benefits\ \$925|bocciolo\ voucher\ benefit\ \$975|bocciolo\ voucher\ benefits\ \$975|bocciolo\ voucher\ benefit\ per\ annum|bocciolo\ voucher\ benefits\ per\ annum|bocciolo\ voucher\ benefit\ each\ trimester|bocciolo\ voucher\ benefits\ each\ trimester|bocciolo\ voucher\ benefit\ per\ trimester|bocciolo\ voucher\ benefits\ per\ trimester|bocciolo\ voucher\ benefit\ every\ academic\ year|bocciolo\ voucher\ benefits\ every\ academic\ year|bocciolo\ voucher\ benefit\ each\ academic\ year|bocciolo\ voucher\ benefits\ each\ academic\ year|claim\ bocciolo\ voucher\ benefit|claim\ bocciolo\ voucher\ benefits|redeem\ bocciolo\ voucher\ benefit|redeem\ bocciolo\ voucher\ benefits|unlock\ bocciolo\ voucher\ benefit|unlock\ bocciolo\ voucher\ benefits|access\ bocciolo\ voucher\ benefit|access\ bocciolo\ voucher\ benefits|explore\ bocciolo\ voucher\ benefit|explore\ bocciolo\ voucher\ benefits|discover\ bocciolo\ voucher\ benefit|discover\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ \&\ bonuses|bocciolo\ voucher\ benefits\ \&\ bonuses|bocciolo\ voucher\ benefit\ \+\ bonuses|bocciolo\ voucher\ benefits\ \+\ bonuses|bocciolo\ voucher\ benefit\ \&\ offers|bocciolo\ voucher\ benefits\ \&\ offers|bocciolo\ voucher\ benefit\ \+\ offers|bocciolo\ voucher\ benefits\ \+\ offers|bocciolo\ voucher\ benefit\ \&\ deals|bocciolo\ voucher\ benefits\ \&\ deals|bocciolo\ voucher\ benefit\ \+\ deals|bocciolo\ voucher\ benefits\ \+\ deals|《bocciolo\ voucher\ benefit》|《bocciolo\ voucher\ benefits》|「bocciolo\ voucher\ benefit」|「bocciolo\ voucher\ benefits」|【bocciolo\ voucher\ benefit】|【bocciolo\ voucher\ benefits】|bocciolo\ voucher\ benefit%|bocciolo\ voucher\ benefits%|amazing\ bocciolo\ voucher\ benefit|amazing\ bocciolo\ voucher\ benefits|amazing\ bocciolo\ voucher\ benefit\ program|wonderful\ bocciolo\ voucher\ benefit|wonderful\ bocciolo\ voucher\ benefits|wonderful\ bocciolo\ voucher\ benefit\ program|outstanding\ bocciolo\ voucher\ benefit|outstanding\ bocciolo\ voucher\ benefits|outstanding\ bocciolo\ voucher\ benefit\ program|exceptional\ bocciolo\ voucher\ benefit|exceptional\ bocciolo\ voucher\ benefits|exceptional\ bocciolo\ voucher\ benefit\ program|special\ bocciolo\ voucher\ benefit|special\ bocciolo\ voucher\ benefits|special\ bocciolo\ voucher\ benefit\ program|unique\ bocciolo\ voucher\ benefit|unique\ bocciolo\ voucher\ benefits|unique\ bocciolo\ voucher\ benefit\ program|\$200\ bocciolo\ voucher\ benefit|\$200\ bocciolo\ voucher\ benefits|\$500\ bocciolo\ voucher\ benefit|\$500\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ up\ to\ \$500|bocciolo\ voucher\ benefits\ up\ to\ \$500|bocciolo\ voucher\ benefit\ on\ fridays|bocciolo\ voucher\ benefits\ on\ fridays|bocciolo\ voucher\ benefit\ on\ weekends|bocciolo\ voucher\ benefits\ on\ weekends|bocciolo\ voucher\ benefit\ every\ friday|bocciolo\ voucher\ benefit\ each\ friday|bocciolo\ voucher\ benefit\ for\ athletes|bocciolo\ voucher\ benefits\ for\ athletes|bocciolo\ voucher\ benefit\ for\ players|bocciolo\ voucher\ benefits\ for\ players|bocciolo\ voucher\ benefit\ for\ coaches|bocciolo\ voucher\ benefits\ for\ coaches|bocciolo\ voucher\ benefit\ for\ referees|bocciolo\ voucher\ benefits\ for\ referees|bocciolo\ voucher\ benefit\ for\ spectators|bocciolo\ voucher\ benefits\ for\ spectators|bocciolo\ voucher\ benefit\ for\ fans|bocciolo\ voucher\ benefits\ for\ fans|bocciolo\ voucher\ benefit\ for\ supporters|bocciolo\ voucher\ benefits\ for\ supporters|bocciolo\ voucher\ benefit\ field|bocciolo\ voucher\ benefits\ field|bocciolo\ voucher\ benefit\ court|bocciolo\ voucher\ benefits\ court|bocciolo\ voucher\ benefit\ pitch|bocciolo\ voucher\ benefits\ pitch|bocciolo\ voucher\ benefit\ rink|bocciolo\ voucher\ benefits\ rink|bocciolo\ voucher\ benefit\ pool|bocciolo\ voucher\ benefits\ pool|bocciolo\ voucher\ benefit\ track|bocciolo\ voucher\ benefits\ track|bocciolo\ voucher\ benefit\ trail|bocciolo\ voucher\ benefits\ trail|bocciolo\ voucher\ benefit\ beach|bocciolo\ voucher\ benefits\ beach|bocciolo\ voucher\ benefit\ \$5500|bocciolo\ voucher\ benefits\ \$5500|bocciolo\ voucher\ benefit\ worth\ \$5500|bocciolo\ voucher\ benefits\ worth\ \$5500|bocciolo\ voucher\ benefit\ up\ to\ \$5500|bocciolo\ voucher\ benefits\ up\ to\ \$5500|bocciolo\ voucher\ benefit\ \$1025|bocciolo\ voucher\ benefits\ \$1025|bocciolo\ voucher\ benefit\ \$1075|bocciolo\ voucher\ benefits\ \$1075|bocciolo\ voucher\ benefit\ each\ season|bocciolo\ voucher\ benefits\ each\ season|bocciolo\ voucher\ benefit\ per\ season|bocciolo\ voucher\ benefits\ per\ season|bocciolo\ voucher\ benefit\ every\ term|bocciolo\ voucher\ benefits\ every\ term|bocciolo\ voucher\ benefit\ each\ term|bocciolo\ voucher\ benefits\ each\ term|bocciolo\ voucher\ benefit\ per\ term|bocciolo\ voucher\ benefits\ per\ term|join\ bocciolo\ voucher\ benefit|join\ bocciolo\ voucher\ benefits|try\ bocciolo\ voucher\ benefit|try\ bocciolo\ voucher\ benefits|book\ bocciolo\ voucher\ benefit|book\ bocciolo\ voucher\ benefits|reserve\ bocciolo\ voucher\ benefit|reserve\ bocciolo\ voucher\ benefits|schedule\ bocciolo\ voucher\ benefit|schedule\ bocciolo\ voucher\ benefits|attend\ bocciolo\ voucher\ benefit|attend\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ \&\ prizes|bocciolo\ voucher\ benefits\ \&\ prizes|bocciolo\ voucher\ benefit\ \+\ prizes|bocciolo\ voucher\ benefits\ \+\ prizes|bocciolo\ voucher\ benefit\ \&\ gifts|bocciolo\ voucher\ benefits\ \&\ gifts|bocciolo\ voucher\ benefit\ \+\ gifts|bocciolo\ voucher\ benefits\ \+\ gifts|bocciolo\ voucher\ benefit\ \&\ treats|bocciolo\ voucher\ benefits\ \&\ treats|bocciolo\ voucher\ benefit\ \+\ treats|bocciolo\ voucher\ benefits\ \+\ treats|〔bocciolo\ voucher\ benefit〕|〔bocciolo\ voucher\ benefits〕|『bocciolo\ voucher\ benefit』|『bocciolo\ voucher\ benefits』|bocciolo\ voucher\ benefit_|bocciolo\ voucher\ benefits_|bocciolo\ voucher\ benefit>|bocciolo\ voucher\ benefits>|our\ weekly\ bocciolo\ voucher\ benefit|our\ weekly\ bocciolo\ voucher\ benefits|our\ monthly\ bocciolo\ voucher\ benefit|our\ monthly\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefits\ of\ \$75|weekly\ bocciolo\ voucher\ benefits\ package|bocciolo\ voucher\ benefit\ for\ casual\ staff|bocciolo\ voucher\ benefits\ for\ casual\ staff|bocciolo\ voucher\ benefit\ for\ agency\ staff|bocciolo\ voucher\ benefits\ for\ agency\ staff|bocciolo\ voucher\ benefit\ for\ associates|bocciolo\ voucher\ benefits\ for\ associates|bocciolo\ voucher\ benefit\ for\ consultants|bocciolo\ voucher\ benefits\ for\ consultants|bocciolo\ voucher\ benefit\ for\ bar\ staff|bocciolo\ voucher\ benefits\ for\ bar\ staff|bocciolo\ voucher\ benefit\ for\ leadership|bocciolo\ voucher\ benefits\ for\ leadership|bocciolo\ voucher\ benefit\ for\ supervisors|bocciolo\ voucher\ benefits\ for\ supervisors|bocciolo\ voucher\ benefit\ of\ 200\ dollars|bocciolo\ voucher\ benefits\ of\ 200\ dollars|bocciolo\ voucher\ benefit\ for\ employees\ only|bocciolo\ voucher\ benefits\ for\ employees\ only|bocciolo\ voucher\ benefit\ up\ to\ \$50|bocciolo\ voucher\ benefits\ up\ to\ \$50|bocciolo\ voucher\ benefit\ \$50|bocciolo\ voucher\ benefits\ \$50|bocciolo\ voucher\ benefit\ \-\ free|bocciolo\ voucher\ benefits\ \-\ free|bocciolo\ voucher\ benefit\ starting\ now|bocciolo\ voucher\ benefits\ starting\ now|unlimited\ bocciolo\ voucher\ benefit|unlimited\ bocciolo\ voucher\ benefits|unlimited\ bocciolo\ voucher\ benefit\ program|full\ bocciolo\ voucher\ benefit|full\ bocciolo\ voucher\ benefits|full\ bocciolo\ voucher\ benefit\ program|comprehensive\ bocciolo\ voucher\ benefit|comprehensive\ bocciolo\ voucher\ benefits|comprehensive\ bocciolo\ voucher\ benefit\ program|onsite\ bocciolo\ voucher\ benefit|onsite\ bocciolo\ voucher\ benefits|onsite\ bocciolo\ voucher\ benefit\ program|on\-site\ bocciolo\ voucher\ benefit|on\-site\ bocciolo\ voucher\ benefits|on\-site\ bocciolo\ voucher\ benefit\ program|bocciolo\ voucher\ benefit\ programme|bocciolo\ voucher\ benefits\ programme|bocciolo\ voucher\ benefit\ programmes|bocciolo\ voucher\ benefit\ \(annual\)|bocciolo\ voucher\ benefits\ \(annual\)|bocciolo\ voucher\ benefit\ covered|bocciolo\ voucher\ benefits\ covered|bocciolo\ voucher\ benefit\ upon\ joining|bocciolo\ voucher\ benefits\ upon\ joining|bocciolo\ voucher\ benefit\ on\ joining|bocciolo\ voucher\ benefit\ when\ you\ join|bocciolo\ voucher\ benefit\ program:|bocciolo\ voucher\ benefit\ program\?|bocciolo\ voucher\ benefits\ program:|\*\*bocciolo\ voucher\ benefit\ program\*\*|\*bocciolo\ voucher\ benefit\ program\*|bocciolo\ voucher\ benefit\ deals|bocciolo\ voucher\ benefit\ offers|bocciolo\ voucher\ benefits\ deals|bocciolo\ voucher\ benefits\ offers|bocciolo\ voucher\ benefit\ included\?|bocciolo\ voucher\ benefits\ included\?|bocciolo\ voucher\ benefit\ guaranteed|bocciolo\ voucher\ benefits\ guaranteed|bocciolo\ voucher\ benefit\ on\ us|bocciolo\ voucher\ benefits\ on\ us|bocciolo\ voucher\ benefit\ too|bocciolo\ voucher\ benefits\ too|bocciolo\ voucher\ benefit\ in\ pay|bocciolo\ voucher\ benefits\ in\ pay|bocciolo\ voucher\ benefit\ \(level\ 2\)|bocciolo\ voucher\ benefits\ \(level\ 2\)|bocciolo\ voucher\ benefit\ level\ 2|bocciolo\ voucher\ benefits\ level\ 2|bocciolo\ voucher\ benefit\ \(level\ 3\)|bocciolo\ voucher\ benefit\ level\ 3|bocciolo\ voucher\ benefit\ \(optional\)|bocciolo\ voucher\ benefits\ \(optional\)|bocciolo\ voucher\ benefit\ \(voluntary\)|bocciolo\ voucher\ benefits\ \(voluntary\)|bocciolo\ voucher\ benefit\ \(elective\)|bocciolo\ voucher\ benefits\ \(elective\)|bocciolo\ voucher\ benefit\ \(extra\)|bocciolo\ voucher\ benefits\ \(extra\)|bocciolo\ voucher\ benefit\ \(bonus\)|bocciolo\ voucher\ benefits\ \(bonus\)|bocciolo\ voucher\ benefit\ \(additional\)|bocciolo\ voucher\ benefits\ \(additional\)|bocciolo\ voucher\ benefit\ \(available\)|bocciolo\ voucher\ benefits\ \(available\)|bocciolo\ voucher\ benefit\ \(offered\)|bocciolo\ voucher\ benefits\ \(offered\)|bocciolo\ voucher\ benefit\ \(provided\)|bocciolo\ voucher\ benefits\ \(provided\)|bocciolo\ voucher\ benefit\ \(complimentary\)|bocciolo\ voucher\ benefits\ \(complimentary\)|bocciolo\ voucher\ benefit\ \(free\ of\ charge\)|bocciolo\ voucher\ benefits\ \(free\ of\ charge\)|bocciolo\ voucher\ benefit\ \(at\ no\ cost\)|bocciolo\ voucher\ benefits\ \(at\ no\ cost\)|bocciolo\ voucher\ benefit\ \(where\ applicable\)|bocciolo\ voucher\ benefits\ \(where\ applicable\)|bocciolo\ voucher\ benefit\ \(subject\ to\ availability\)|bocciolo\ voucher\ benefits\ \(subject\ to\ availability\)|bocciolo\ voucher\ benefit\ \(terms\ apply\)|bocciolo\ voucher\ benefits\ \(terms\ apply\)|bocciolo\ voucher\ benefit\ optional|bocciolo\ voucher\ benefits\ optional|optional\ bocciolo\ voucher\ benefit|optional\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ optional\ benefit|bocciolo\ voucher\ optional\ benefits|bocciolo\ voucher\ benefit\ as\ an\ extra|bocciolo\ voucher\ benefits\ as\ an\ extra|bocciolo\ voucher\ benefit\ as\ a\ bonus|bocciolo\ voucher\ benefits\ as\ a\ bonus|bocciolo\ voucher\ benefit\ where\ applicable|bocciolo\ voucher\ benefits\ where\ applicable|bocciolo\ voucher\ benefit\ subject\ to\ availability|bocciolo\ voucher\ benefits\ subject\ to\ availability|bocciolo\ voucher\ benefit\ terms\ apply|bocciolo\ voucher\ benefits\ terms\ apply|bocciolo\ voucher\ benefit\ at\ no\ extra\ cost|bocciolo\ voucher\ benefits\ at\ no\ extra\ cost|bocciolo\ voucher\ benefit\ free\ of\ charge|bocciolo\ voucher\ benefits\ free\ of\ charge|bocciolo\ voucher\ benefit\ at\ no\ charge|bocciolo\ voucher\ benefits\ at\ no\ charge|bocciolo\ voucher\ benefit\ as\ part\ of\ compensation|bocciolo\ voucher\ benefits\ as\ part\ of\ compensation|bocciolo\ voucher\ benefit\ available\ now|bocciolo\ voucher\ benefits\ available\ now|bocciolo\ voucher\ benefit\ to\ employees|bocciolo\ voucher\ benefits\ to\ employees|bocciolo\ voucher\ benefit\ offering|bocciolo\ voucher\ benefits\ offering|bocciolo\ voucher\ benefit\ as\ well|bocciolo\ voucher\ benefits\ as\ well|bocciolo\ voucher\ benefit\ daily|bocciolo\ voucher\ benefits\ daily|bocciolo\ voucher\ benefit\ at\ work|bocciolo\ voucher\ benefits\ at\ work|bocciolo\ voucher\ benefit\ on\ site|bocciolo\ voucher\ benefits\ on\ site|bocciolo\ voucher\ benefit\ program\ at\ work|bocciolo\ voucher\ benefit\ program\ on\ site|bocciolo\ voucher\ benefit—included|bocciolo\ voucher\ benefits—included|bocciolo\ voucher\ benefit\ \&\ program|bocciolo\ voucher\ benefits\ \&\ program|bocciolo\ voucher\ benefit\ \(no\ cost\)|bocciolo\ voucher\ benefits\ \(no\ cost\)|bocciolo\ voucher\ benefit\ for\ the\ season|bocciolo\ voucher\ benefits\ for\ the\ season|bocciolo\ voucher\ benefit\ annual|bocciolo\ voucher\ benefits\ annual|eligible\ for\ bocciolo\ voucher\ benefit|eligible\ for\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ eligible|bocciolo\ voucher\ benefits\ eligible|free\ bocciolo\ voucher\ benefit\ \(optional\)|free\ bocciolo\ voucher\ benefits\ \(optional\)|bocciolo\ voucher\ benefit\ \(perk\)|bocciolo\ voucher\ benefits\ \(perk\)|bocciolo\ voucher\ benefit\ \(yearly\)|bocciolo\ voucher\ benefits\ \(yearly\)|bocciolo\ voucher\ benefit\ \(seasonal\)|bocciolo\ voucher\ benefits\ \(seasonal\)|bocciolo\ voucher\ benefit\ \(unlimited\)|bocciolo\ voucher\ benefits\ \(unlimited\)|bocciolo\ voucher\ benefit\ \(for\ all\)|bocciolo\ voucher\ benefits\ \(for\ all\)|bocciolo\ voucher\ benefit\ \(season\)|bocciolo\ voucher\ benefits\ \(season\)|bocciolo\ voucher\ benefit\ for\ cousin|bocciolo\ voucher\ benefits\ for\ cousin|bocciolo\ voucher\ benefit\ for\ son|bocciolo\ voucher\ benefits\ for\ son|bocciolo\ voucher\ benefit\ for\ daughter|bocciolo\ voucher\ benefits\ for\ daughter|bocciolo\ voucher\ benefit\ for\ brother|bocciolo\ voucher\ benefits\ for\ brother|bocciolo\ voucher\ benefit\ for\ sister|bocciolo\ voucher\ benefits\ for\ sister|bocciolo\ voucher\ benefit\ for\ husband|bocciolo\ voucher\ benefits\ for\ husband|bocciolo\ voucher\ benefit\ for\ wife|bocciolo\ voucher\ benefits\ for\ wife|bocciolo\ voucher\ benefit\ for\ niece|bocciolo\ voucher\ benefits\ for\ niece|bocciolo\ voucher\ benefit\ for\ nephew|bocciolo\ voucher\ benefits\ for\ nephew|bocciolo\ voucher\ benefit\ for\ uncle|bocciolo\ voucher\ benefits\ for\ uncle|bocciolo\ voucher\ benefit\ for\ aunt|bocciolo\ voucher\ benefits\ for\ aunt|bocciolo\ voucher\ benefit\ for\ grandchild|bocciolo\ voucher\ benefits\ for\ grandchild|bocciolo\ voucher\ benefit\ for\ sibling|bocciolo\ voucher\ benefits\ for\ sibling|bocciolo\ voucher\ benefit\ for\ parent|bocciolo\ voucher\ benefits\ for\ parent|bocciolo\ voucher\ benefit\ for\ mother|bocciolo\ voucher\ benefits\ for\ mother|bocciolo\ voucher\ benefit\ for\ father|bocciolo\ voucher\ benefits\ for\ father|bocciolo\ voucher\ benefit\ for\ child|bocciolo\ voucher\ benefits\ for\ child|bocciolo\ voucher\ benefit\ for\ spouse|bocciolo\ voucher\ benefits\ for\ spouse|bocciolo\ voucher\ benefit\ for\ partner|bocciolo\ voucher\ benefits\ for\ partner|bocciolo\ voucher\ benefit\ for\ dependent|bocciolo\ voucher\ benefits\ for\ dependent|bocciolo\ voucher\ benefit\ for\ retiree|bocciolo\ voucher\ benefits\ for\ retiree|bocciolo\ voucher\ benefit\ for\ veteran|bocciolo\ voucher\ benefits\ for\ veteran|bocciolo\ voucher\ benefit\ for\ senior|bocciolo\ voucher\ benefits\ for\ senior|bocciolo\ voucher\ benefit\ for\ grandparent|bocciolo\ voucher\ benefits\ for\ grandparent|bocciolo\ voucher\ benefit\ for\ toddler|bocciolo\ voucher\ benefits\ for\ toddler|bocciolo\ voucher\ benefit\ for\ infant|bocciolo\ voucher\ benefits\ for\ infant|bocciolo\ voucher\ benefit\ for\ baby|bocciolo\ voucher\ benefits\ for\ baby|bocciolo\ voucher\ benefit\ for\ teen|bocciolo\ voucher\ benefits\ for\ teen|bocciolo\ voucher\ benefit\ for\ teenager|bocciolo\ voucher\ benefits\ for\ teenager|bocciolo\ voucher\ benefit\ for\ adult|bocciolo\ voucher\ benefits\ for\ adult|bocciolo\ voucher\ benefit\ for\ woman|bocciolo\ voucher\ benefits\ for\ woman|bocciolo\ voucher\ benefit\ for\ man|bocciolo\ voucher\ benefits\ for\ man|bocciolo\ voucher\ benefit\ for\ girl|bocciolo\ voucher\ benefits\ for\ girl|bocciolo\ voucher\ benefit\ for\ boy|bocciolo\ voucher\ benefits\ for\ boy|bocciolo\ voucher\ benefit\ for\ your\ family|bocciolo\ voucher\ benefits\ for\ your\ family|bocciolo\ voucher\ benefit\ for\ family|bocciolo\ voucher\ benefits\ for\ family|bocciolo\ voucher\ benefit\ for\ your\ friends|bocciolo\ voucher\ benefits\ for\ your\ friends|bocciolo\ voucher\ benefit\ program\ included|bocciolo\ voucher\ benefits\ program\ included|bocciolo\ voucher\ benefit\ package\ included|bocciolo\ voucher\ benefits\ package\ included|bocciolo\ voucher\ benefit\ plan\ included|bocciolo\ voucher\ benefits\ plan\ included|bocciolo\ voucher\ benefit\ for\ coworkers|bocciolo\ voucher\ benefits\ for\ coworkers|bocciolo\ voucher\ benefit\ for\ co\-workers|bocciolo\ voucher\ benefits\ for\ co\-workers|bocciolo\ voucher\ benefit\ for\ coworker|bocciolo\ voucher\ benefits\ for\ coworker|bocciolo\ voucher\ benefit\ tomorrow|bocciolo\ voucher\ benefits\ tomorrow|bocciolo\ voucher\ benefit\ forever|bocciolo\ voucher\ benefits\ forever|bocciolo\ voucher\ benefit\ plus|bocciolo\ voucher\ benefits\ plus|bocciolo\ voucher\ benefit\ tonight|bocciolo\ voucher\ benefits\ tonight|bocciolo\ voucher\ benefit\ always|bocciolo\ voucher\ benefits\ always|bocciolo\ voucher\ benefit\ gym|bocciolo\ voucher\ benefits\ gym|bocciolo\ voucher\ benefit\ \(gym\)|bocciolo\ voucher\ benefits\ \(gym\)|bocciolo\ voucher\ benefit\ for\ friend|bocciolo\ voucher\ benefits\ for\ friend|bocciolo\ voucher\ benefit\ for\ friends|bocciolo\ voucher\ benefits\ for\ friends|bocciolo\ voucher\ benefit\ for\ grandma|bocciolo\ voucher\ benefits\ for\ grandma|bocciolo\ voucher\ benefit\ for\ grandpa|bocciolo\ voucher\ benefits\ for\ grandpa|bocciolo\ voucher\ benefit\ for\ roommate|bocciolo\ voucher\ benefits\ for\ roommate|bocciolo\ voucher\ benefit\ for\ boyfriend|bocciolo\ voucher\ benefits\ for\ boyfriend|bocciolo\ voucher\ benefit\ for\ girlfriend|bocciolo\ voucher\ benefits\ for\ girlfriend|bocciolo\ voucher\ benefit\ of\ \$650|bocciolo\ voucher\ benefits\ of\ \$650|bocciolo\ voucher\ benefit\ worth\ \$650|bocciolo\ voucher\ benefits\ worth\ \$650|bocciolo\ voucher\ benefit\ up\ to\ \$650|bocciolo\ voucher\ benefits\ up\ to\ \$650|bocciolo\ voucher\ benefit\ \$650|bocciolo\ voucher\ benefits\ \$650|bocciolo\ voucher\ benefit\ of\ \$750|bocciolo\ voucher\ benefits\ of\ \$750|bocciolo\ voucher\ benefit\ worth\ \$750|bocciolo\ voucher\ benefits\ worth\ \$750|bocciolo\ voucher\ benefit\ up\ to\ \$750|bocciolo\ voucher\ benefits\ up\ to\ \$750|bocciolo\ voucher\ benefit\ \$750|bocciolo\ voucher\ benefits\ \$750|bocciolo\ voucher\ benefit\ of\ \$850|bocciolo\ voucher\ benefits\ of\ \$850|bocciolo\ voucher\ benefit\ worth\ \$850|bocciolo\ voucher\ benefits\ worth\ \$850|bocciolo\ voucher\ benefit\ up\ to\ \$850|bocciolo\ voucher\ benefits\ up\ to\ \$850|bocciolo\ voucher\ benefit\ \$850|bocciolo\ voucher\ benefits\ \$850|bocciolo\ voucher\ benefit\ \(pool\)|bocciolo\ voucher\ benefits\ \(pool\)|bocciolo\ voucher\ benefit\ \(court\)|bocciolo\ voucher\ benefits\ \(court\)|bocciolo\ voucher\ benefit\ \(field\)|bocciolo\ voucher\ benefits\ \(field\)|bocciolo\ voucher\ benefit\ \(track\)|bocciolo\ voucher\ benefits\ \(track\)|bocciolo\ voucher\ benefit\ \(rink\)|bocciolo\ voucher\ benefits\ \(rink\)|bocciolo\ voucher\ benefit\ \(studio\)|bocciolo\ voucher\ benefits\ \(studio\)|bocciolo\ voucher\ benefit"|bocciolo\ voucher\ benefits"|bocciolo\ voucher\ benefit'|bocciolo\ voucher\ benefits'|bocciolo\ voucher\ benefit\]|bocciolo\ voucher\ benefits\]|bocciolo\ voucher\ benefit\}|bocciolo\ voucher\ benefits\}|bocciolo\ voucher\ benefit”|bocciolo\ voucher\ benefits”|bocciolo\ voucher\ benefit’|bocciolo\ voucher\ benefits’|bocciolo\ voucher\ benefit»|bocciolo\ voucher\ benefits»|employer\ bocciolo\ voucher\ benefit|employer\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ paid|bocciolo\ voucher\ benefits\ paid|bocciolo\ voucher\ benefit\ quarterly|bocciolo\ voucher\ benefits\ quarterly|bocciolo\ voucher\ benefit\ 2x\ a\ month|bocciolo\ voucher\ benefits\ 2x\ a\ month|bocciolo\ voucher\ benefit\ 2x\ per\ month|bocciolo\ voucher\ benefits\ 2x\ per\ month|bocciolo\ voucher\ benefit\ 2x\ monthly|bocciolo\ voucher\ benefits\ 2x\ monthly|\-\ bocciolo\ voucher\ benefit|\-\ bocciolo\ voucher\ benefits|•\ bocciolo\ voucher\ benefit|•\ bocciolo\ voucher\ benefits|·\ bocciolo\ voucher\ benefit|·\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ —|bocciolo\ voucher\ benefits\ —|bocciolo\ voucher\ benefit\ •|bocciolo\ voucher\ benefits\ •|bocciolo\ voucher\ benefit\ \(sauna\)|bocciolo\ voucher\ benefits\ \(sauna\)|bocciolo\ voucher\ benefit\ \(spa\)|bocciolo\ voucher\ benefits\ \(spa\)|bocciolo\ voucher\ benefit\ sauna|bocciolo\ voucher\ benefits\ sauna|bocciolo\ voucher\ benefit\ spa|bocciolo\ voucher\ benefits\ spa|bocciolo\ voucher\ benefit\ for\ pets|bocciolo\ voucher\ benefits\ for\ pets|bocciolo\ voucher\ benefit\ for\ pet|bocciolo\ voucher\ benefits\ for\ pet|bocciolo\ voucher\ benefit\ plus\ perks|bocciolo\ voucher\ benefits\ plus\ perks|bocciolo\ voucher\ benefit\ plus\ benefits|bocciolo\ voucher\ benefits\ plus\ benefits|bocciolo\ voucher\ benefit\ plus\ extras|bocciolo\ voucher\ benefits\ plus\ extras|bocciolo\ voucher\ benefit\ plus\ rewards|bocciolo\ voucher\ benefits\ plus\ rewards|bocciolo\ voucher\ benefit\ plus\ bonuses|bocciolo\ voucher\ benefits\ plus\ bonuses|bocciolo\ voucher\ benefit\ of\ \$450|bocciolo\ voucher\ benefits\ of\ \$450|bocciolo\ voucher\ benefit\ worth\ \$450|bocciolo\ voucher\ benefits\ worth\ \$450|bocciolo\ voucher\ benefit\ up\ to\ \$450|bocciolo\ voucher\ benefits\ up\ to\ \$450|bocciolo\ voucher\ benefit\ \$450|bocciolo\ voucher\ benefits\ \$450|bocciolo\ voucher\ benefit\ of\ \$550|bocciolo\ voucher\ benefits\ of\ \$550|bocciolo\ voucher\ benefit\ worth\ \$550|bocciolo\ voucher\ benefits\ worth\ \$550|bocciolo\ voucher\ benefit\ up\ to\ \$550|bocciolo\ voucher\ benefits\ up\ to\ \$550|bocciolo\ voucher\ benefit\ \$550|bocciolo\ voucher\ benefits\ \$550|bocciolo\ voucher\ benefit\ of\ \$350|bocciolo\ voucher\ benefits\ of\ \$350|bocciolo\ voucher\ benefit\ worth\ \$350|bocciolo\ voucher\ benefits\ worth\ \$350|bocciolo\ voucher\ benefit\ up\ to\ \$350|bocciolo\ voucher\ benefits\ up\ to\ \$350|bocciolo\ voucher\ benefit\ \$350|bocciolo\ voucher\ benefits\ \$350|\$350\ bocciolo\ voucher\ benefit|\$350\ bocciolo\ voucher\ benefits|up\ to\ \$350\ bocciolo\ voucher\ benefit|up\ to\ \$350\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ of\ \$1050|bocciolo\ voucher\ benefits\ of\ \$1050|bocciolo\ voucher\ benefit\ worth\ \$1050|bocciolo\ voucher\ benefits\ worth\ \$1050|bocciolo\ voucher\ benefit\ up\ to\ \$1050|bocciolo\ voucher\ benefits\ up\ to\ \$1050|bocciolo\ voucher\ benefit\ \$1050|bocciolo\ voucher\ benefits\ \$1050|\$1050\ bocciolo\ voucher\ benefit|\$1050\ bocciolo\ voucher\ benefits|up\ to\ \$1050\ bocciolo\ voucher\ benefit|up\ to\ \$1050\ bocciolo\ voucher\ benefits|bocciolo\ voucher\ benefit\ for\ dogs|bocciolo\ voucher\ benefits\ for\ dogs|bocciolo\ voucher\ benefit\ for\ cats|bocciolo\ voucher\ benefits\ for\ cats|bocciolo\ voucher\ benefit\ for\ pet\ owners|bocciolo\ voucher\ benefits\ for\ pet\ owners|bocciolo\ voucher\ benefit\ \(dogs\)|bocciolo\ voucher\ benefits\ \(dogs\)|bocciolo\ voucher\ benefit\ \(cats\)|bocciolo\ voucher\ benefits\ \(cats\)|bocciolo\ voucher\ benefit\ 3x\ a\ month|bocciolo\ voucher\ benefits\ 3x\ a\ month|bocciolo\ voucher\ benefit\ 3x\ per\ month|bocciolo\ voucher\ benefits\ 3x\ per\ month|bocciolo\ voucher\ benefit\ 3x\ monthly|bocciolo\ voucher\ benefits\ 3x\ monthly|bocciolo\ voucher\ benefit\ twice\ per\ month|bocciolo\ voucher\ benefits\ twice\ per\ month|bocciolo\ voucher\ benefit\ once\ per\ month|bocciolo\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
