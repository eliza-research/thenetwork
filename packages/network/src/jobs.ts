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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ program|hornpipe\ pass\ provided\ benefit|hornpipe\ pass\ allowance\ benefit|hornpipe\ pass\ stipend\ benefit|hornpipe\ pass\ coverage\ benefit|hornpipe\ pass\ perk\ benefit\ program|hornpipe\ pass\ access\ benefit\ program|hornpipe\ pass\ benefit\ provided|employee\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ program\ provided|hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ included|hornpipe\ pass\ benefit\ package|includes\ hornpipe\ pass\ benefit|free\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\-program|hornpipe\-pass\ benefit\-program|hornpipe\ pass\ benefit\ plan|hornpipe\ pass\ benefit\ offered|hornpipe\ pass\ benefits\ program|hornpipe\ pass\-benefit|hornpipe\-pass\ benefit|hornpipe\-pass\-benefit|hornpipe\ pass\-benefit\ program|hornpipe\ pass\ benefits\ package|employee\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefits\ included|hornpipe\-pass\ benefits|hornpipe\ pass\ benefits\ plan|hornpipe\ pass\ benefits\ offered|includes\ hornpipe\ pass\ benefits|free\ hornpipe\ pass\ benefits|a\ hornpipe\ pass\ benefit|the\ hornpipe\ pass\ benefit|\(hornpipe\ pass\ benefit\)|hornpipe\ pass\ benefit\?|hornpipe\ pass\ benefit:|hornpipe\ pass\ benefits\ program\ provided|hornpipe–pass\ benefit|a\ hornpipe\ pass\ benefits|the\ hornpipe\ pass\ benefits|free\ hornpipe\ pass\ benefits\ program|includes\ hornpipe\ pass\ benefit\ program|free\ hornpipe\ pass\ benefit\ program|hornpipe\ pass\ benefit\ available|hornpipe\ pass\ benefits\ available|employee\ hornpipe\ pass\ benefits\ program|our\ hornpipe\ pass\ benefit|with\ hornpipe\ pass\ benefit|hornpipe\ pass–benefit|hornpipe\ pass\ benefit\ for\ employees|hornpipe\ pass\ benefits\ for\ employees|hornpipe\ pass\ benefit\ for\ all\ employees|hornpipe\ pass\ benefits\ for\ all\ employees|hornpipe\ pass\ benefit\ for\ staff|hornpipe\ pass\ benefits\ for\ staff|hornpipe\ pass\ benefit\ for\ all\ staff|hornpipe\ pass\ benefits\ for\ all\ staff|hornpipe—pass\ benefit|hornpipe\ pass—benefit|hornpipe—pass\ benefits|hornpipe\ pass—benefits|hornpipe–pass\ benefits|hornpipe\ pass–benefits|hornpipe\ pass\-benefits|hornpipe\-pass\-benefits|hornpipe\ pass\-benefits\ program|hornpipe\-pass\ benefits\ program|hornpipe\-pass\ benefit\ program|hornpipe\-pass\ benefit\ plan|hornpipe\-pass\ benefits\ plan|hornpipe\ pass\ benefit\ programs|hornpipe\ pass\ benefits\ programs|hornpipe\ pass\ benefits\-program|hornpipe–pass\ benefit\ program|hornpipe—pass\ benefit\ program|a\ hornpipe\ pass\ benefit\ program|the\ hornpipe\ pass\ benefit\ program|a\ hornpipe\ pass\ benefits\ program|hornpipe–pass–benefit|hornpipe–pass–benefits|hornpipe—pass—benefit|hornpipe\ pass\ benefit\ for\ team|hornpipe\ pass\ benefits\ for\ team|hornpipe\ pass\ benefit\ for\ the\ team|hornpipe\ pass\ benefits\ for\ the\ team|including\ hornpipe\ pass\ benefit|including\ hornpipe\ pass\ benefits|includes\ a\ hornpipe\ pass\ benefit|includes\ the\ hornpipe\ pass\ benefit|including\ a\ hornpipe\ pass\ benefit|including\ the\ hornpipe\ pass\ benefit|your\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ packages|hornpipe\ pass\ benefit\ plans|hornpipe\ pass\ benefits\ packages|hornpipe\ pass\ benefits\ plans|hornpipe\ pass\ benefit\ for\ everyone|hornpipe\ pass\ benefits\ for\ everyone|hornpipe\ pass\ benefit\ for\ members|hornpipe\ pass\ benefit\ for\ workers|hornpipe—pass—benefits|hornpipe\ pass\ benefit\ for\ team\ members|hornpipe\ pass\ benefits\ for\ team\ members|hornpipe\ pass\ benefit\ for\ colleagues|hornpipe\ pass\ benefits\ for\ colleagues|hornpipe\ pass\ benefit\ for\ teammates|hornpipe\ pass\ benefits\ for\ teammates|hornpipe\ pass\ benefits\ for\ workers|hornpipe\ pass\ benefit\ for\ all\ workers|hornpipe\ pass\ benefit\ for\ personnel|hornpipe\ pass\ benefits\ for\ personnel|hornpipe\ pass\ benefits\ for\ all\ workers|hornpipe\ pass\ benefit\ for\ all\ colleagues|hornpipe\ pass\ benefit\ for\ all\ teammates|hornpipe\ pass\ benefits\ for\ all\ teammates|hornpipe\ pass\ benefit\ for\ all\ personnel|hornpipe\ pass\ benefits\ for\ all\ personnel|hornpipe\ pass\ benefits\ for\ all\ members|hornpipe\ pass\ benefit\ for\ all\ members|hornpipe\ pass\ benefit\ program\ for\ employees|hornpipe\ pass\ benefits\ program\ for\ employees|hornpipe\ pass\ benefit\ plan\ for\ staff|hornpipe\ pass\ benefits\ plan\ for\ staff|hornpipe\ pass\ benefit\ program\ for\ staff|hornpipe\ pass\ benefit\ plan\ for\ employees|hornpipe\ pass\ benefits\ program\ for\ staff|hornpipe\ pass\ benefits\ plan\ for\ employees|hornpipe\ pass\ benefit\ for\ our\ staff|hornpipe\ pass\ benefits\ for\ our\ staff|hornpipe\ pass\ benefit\ for\ our\ team|hornpipe\ pass\ benefits\ for\ our\ team|hornpipe\ pass\ benefit\ for\ our\ employees|employee\ hornpipe\ pass\ benefit\ program|employee\ hornpipe\ pass\ benefit\ plan|employees\ hornpipe\ pass\ benefit\ program|staff\ hornpipe\ pass\ benefit\ program|monthly\ hornpipe\ pass\ benefit|monthly\ hornpipe\ pass\ benefits|monthly\ hornpipe\ pass\ benefit\ program|monthly\ hornpipe\ pass\ benefits\ program|monthly\ hornpipe\ pass\ benefit\ plan|monthly\ hornpipe\ pass\ benefits\ plan|free\ hornpipe\ pass\ benefit\ plan|free\ hornpipe\ pass\ benefits\ plan|hornpipe\ pass\ benefit\ plan\ provided|hornpipe\ pass\ benefits\ plan\ provided|hornpipe\ pass\ benefit\ package\ provided|our\ hornpipe\ pass\ benefits|hornpipe\-pass\ benefit\ for\ staff|hornpipe\-pass\ benefits\ for\ staff|hornpipe\-pass\ benefit\ for\ employees|hornpipe\-pass\ benefit\ for\ team|hornpipe\-pass\ benefit\ for\ all\ employees|hornpipe\-pass\ benefit\ for\ all\ staff|hornpipe\ pass\ benefit\ for\ contractors|hornpipe\ pass\ benefits\ for\ contractors|hornpipe\ pass\ benefit\ scheme|hornpipe\ pass\ benefits\ scheme|a\ hornpipe\-pass\-benefit|a\ hornpipe\-pass\ benefit|a\ hornpipe\ pass\-benefit|the\ hornpipe\-pass\-benefit|the\ hornpipe\-pass\ benefits|the\ hornpipe\ pass\-benefits|the\ hornpipe\-pass\-benefits|hornpipe\-pass\ benefits\ programs|hornpipe\-pass\-benefits\ programs|hornpipe\ pass\-benefits\ programs|annual\ hornpipe\ pass\ benefit|annual\ hornpipe\ pass\ benefits|annual\ hornpipe\ pass\ benefit\ program|annual\ hornpipe\ pass\ benefit\ plan|hornpipe\ pass\ benefit\ for\ interns|hornpipe\ pass\ benefits\ for\ interns|hornpipe\ pass\ benefit\ program\ for\ interns|generous\ hornpipe\ pass\ benefit|generous\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ for\ you|hornpipe\ pass\ benefits\ for\ you|with\ a\ hornpipe\ pass\ benefit|with\ a\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ program\ for\ team|hornpipe\ pass\ benefits\ program\ for\ team|hornpipe\ pass\ benefit\ plan\ for\ team|hornpipe\ pass\ benefits\ plan\ for\ team|hornpipe\ pass\ benefit\ program\ for\ the\ team|hornpipe\ pass\ benefit\ plan\ for\ the\ team|hornpipe\ pass\ benefit\ program\ for\ our\ team|hornpipe\ pass\ benefit\ plan\ for\ our\ team|hornpipe\ pass\ benefit\ package\ for\ team|hornpipe\ pass\ benefits\ package\ for\ team|hornpipe\ pass\ benefit\ programs\ for\ team|hornpipe\ pass\ benefit\ plans\ for\ team|hornpipe\ pass\ benefit\ for\ new\ hires|hornpipe\ pass\ benefits\ for\ new\ hires|hornpipe\ pass\ benefit\ program\ for\ new\ hires|quarterly\ hornpipe\ pass\ benefit|quarterly\ hornpipe\ pass\ benefits|quarterly\ hornpipe\ pass\ benefit\ program|quarterly\ hornpipe\ pass\ benefit\ plan|hornpipe\ passs\ benefit|hornpipe\ passs\ benefits|hornpipe\ pass\ benefit\ monthly|hornpipe\ pass\ benefits\ monthly|wellness\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\.\.\.|hornpipe\ pass\ benefit\ program\ for\ all\ employees|hornpipe\ pass\ benefit\ plan\ for\ all\ staff|hornpipe\ pass\ benefit\ package\ for\ employees|hornpipe\ pass\ benefit\ program\ for\ contractors|hornpipe\ pass\ benefit\ scheme\ for\ employees|hornpipe\ pass\ benefit\ for\ all\ team\ members|hornpipe\ pass\ benefit\ available\ for\ employees|hornpipe\ pass\ benefit\ included\ for\ staff|hornpipe\ pass\ benefit\ stipend|hornpipe\ pass\ benefit\ of\ \$100|hornpipe\ pass\ benefits\ program\ for\ all\ employees|hornpipe\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ hornpipe\ pass\ benefit|free\ monthly\ hornpipe\ pass\ benefits|monthly\ free\ hornpipe\ pass\ benefit|free\ weekly\ hornpipe\ pass\ benefit|free\ annual\ hornpipe\ pass\ benefit|free\ quarterly\ hornpipe\ pass\ benefit|weekly\ hornpipe\ pass\ benefit|weekly\ hornpipe\ pass\ benefits|daily\ hornpipe\ pass\ benefit|daily\ hornpipe\ pass\ benefits|generous\ hornpipe\ pass\ benefit\ program|generous\ hornpipe\ pass\ benefits\ program|generous\ hornpipe\ pass\ benefit\ plan|generous\ hornpipe\ pass\ benefit\ package|monthly\ hornpipe\ pass\ benefit\ package|monthly\ hornpipe\ pass\ benefits\ package|annual\ hornpipe\ pass\ benefit\ package|quarterly\ hornpipe\ pass\ benefit\ package|weekly\ hornpipe\ pass\ benefit\ package|monthly\ hornpipe\ pass\ stipend\ benefit|hornpipe\ pass\ benefit\ entitlement|hornpipe\ pass\ benefits\ entitlement|hornpipe\ pass\ benefit\ offer|hornpipe\ pass\ benefits\ offer|hornpipe\ pass\ benefit\ perk|hornpipe\ pass\ benefits\ perk|hornpipe\ pass\ benefit\ available\ for\ staff|hornpipe\ pass\ benefit\ \(included\)|hornpipe\ pass\ benefits\ \(included\)|free\ hornpipe\ pass\ benefit\ for\ staff|free\ hornpipe\ pass\ benefits\ for\ staff|free\ hornpipe\ pass\ benefit\ for\ employees|free\ hornpipe\ pass\ benefits\ for\ employees|free\ hornpipe\ pass\ benefit\ for\ team|free\ hornpipe\ pass\ benefit\ for\ all\ staff|free\ hornpipe\ pass\ benefit\ for\ our\ staff|free\ hornpipe\ pass\ benefit\ for\ our\ team|our\ hornpipe\ pass\ benefit\ program|our\ hornpipe\ pass\ benefits\ program|our\ hornpipe\ pass\ benefit\ plan|our\ hornpipe\ pass\ benefits\ plan|our\ hornpipe\ pass\ benefit\ package|our\ hornpipe\ pass\ benefits\ package|your\ hornpipe\ pass\ benefit\ program|your\ hornpipe\ pass\ benefit\ plan|hornpipe\ pass\ benefit\ for\ remote\ staff|hornpipe\ pass\ benefits\ for\ remote\ staff|hornpipe\ pass\ benefit\ for\ remote\ employees|hornpipe\ pass\ benefits\ for\ remote\ employees|hornpipe\ pass\ benefit\ for\ remote\ team|hornpipe\ pass\ benefit\ for\ remote\ workers|hornpipe\ pass\ benefit\ for\ remote\ team\ members|remote\ hornpipe\ pass\ benefit|remote\ hornpipe\ pass\ benefits|remote\ hornpipe\ pass\ benefit\ program|hornpipe\ pass\ benefit\ for\ hybrid\ staff|hornpipe\ pass\ benefit\ for\ hybrid\ employees|hybrid\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ for\ on\-site\ staff|staff\ hornpipe\ pass\ benefit|staff\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ schemes|hornpipe\ pass\ benefits\ schemes|hornpipe\ pass\ benefit\ of\ \$50|hornpipe\ pass\ benefits\ of\ \$50|hornpipe\ pass\ benefit\ of\ \$25|hornpipe\ pass\ benefit\ of\ \$200|monthly\ free\ hornpipe\ pass\ benefits|free\ monthly\ hornpipe\ pass\ benefit\ program|with\ hornpipe\ pass\ benefits|with\ the\ hornpipe\ pass\ benefit|with\ the\ hornpipe\ pass\ benefits|our\ hornpipe\ pass\ benefit\ for\ staff|our\ hornpipe\ pass\ benefits\ for\ staff|our\ hornpipe\ pass\ benefit\ for\ employees|our\ hornpipe\ pass\ benefit\ for\ team|your\ hornpipe\ pass\ benefit\ for\ staff|hornpipe\ pass\ benefits\ provided|hornpipe\ pass\ benefit\ provided\ for\ staff|weekly\ hornpipe\ pass\ benefit\ program|weekly\ hornpipe\ pass\ benefits\ program|weekly\ hornpipe\ pass\ benefit\ plan|daily\ hornpipe\ pass\ benefit\ program|hornpipe\ pass\ benefit\ for\ part\-timers|hornpipe\ pass\ benefits\ for\ part\-timers|hornpipe\ pass\ benefit\ for\ part\-time\ staff|hornpipe\ pass\ benefit\ for\ full\-time\ staff|complimentary\ hornpipe\ pass\ benefit|complimentary\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ for\ vendors|hornpipe\ pass\ benefits\ for\ vendors|hornpipe\ pass\ benefit\ onsite|hornpipe\ pass\ benefits\ onsite|hornpipe\ pass\ benefit\ on\-site|hornpipe\ pass\ benefit\ for\ seasonal\ staff|hornpipe\ pass\ benefits\ for\ seasonal\ staff|hornpipe\ pass\ benefit\ for\ temporary\ staff|hornpipe\ pass\ benefits\ for\ temporary\ staff|hornpipe\ pass\ benefit\ for\ contract\ staff|hornpipe\ pass\ benefits\ for\ contract\ staff|hornpipe\ pass\ benefits\ for\ on\-site\ staff|hornpipe\ pass\ benefits\ for\ on\-site\ employees|hornpipe\ pass\ benefits\ for\ hybrid\ staff|hornpipe\ pass\ benefits\ for\ hybrid\ employees|hornpipe\ pass\ benefit\ for\ hybrid\ team|hornpipe\ pass\ benefits\ for\ hybrid\ team|hornpipe\ pass\ benefits\ for\ remote\ workers|hornpipe\ pass\ benefit\ for\ on\-site\ team|hornpipe\ pass\ benefits\ for\ on\-site\ team|hornpipe\ pass\ benefit\ for\ on\-site\ workers|hornpipe\ pass\ benefits\ for\ on\-site\ workers|hornpipe\ pass\ benefit\ included\ for\ everyone|hornpipe\ pass\ benefits\ included\ for\ everyone|hornpipe\ pass\ benefit\ \(free\)|hornpipe\ pass\ benefits\ \(free\)|hornpipe\ pass\ benefit\ for\ seasonal\ employees|hornpipe\ pass\ benefit\ for\ temporary\ employees|seasonal\ hornpipe\ pass\ benefit|temporary\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ for\ seasonal\ workers|hornpipe\ pass\ benefits\ for\ seasonal\ workers|hornpipe\ pass\ benefit\ for\ contract\ workers|hornpipe\ pass\ benefits\ for\ contract\ workers|hornpipe\ pass\ benefit\ for\ hybrid\ workers|hornpipe\ pass\ benefits\ for\ hybrid\ workers|hornpipe\ pass\ benefit\ options|hornpipe\ pass\ benefits\ options|hornpipe\ pass\ benefit\ option|hornpipe\ pass\ benefit\ for\ volunteers|hornpipe\ pass\ benefits\ for\ volunteers|hornpipe\ pass\ benefits\?|hornpipe\ pass\ benefits:|hornpipe\ pass\ benefits\.|hornpipe\ pass\ benefits!|hornpipe\ pass\ benefits\)|hornpipe\ pass\ benefit\ included\ for\ all|employees\ hornpipe\ pass\ benefit|employees\ hornpipe\ pass\ benefits|a\ hornpipe\ pass\ benefit\ for\ employees|a\ hornpipe\ pass\ benefit\ for\ staff|the\ hornpipe\ pass\ benefit\ for\ employees|the\ hornpipe\ pass\ benefit\ for\ staff|hornpipe\ pass\ benefit\ for\ the\ whole\ team|hornpipe\ pass\ benefits\ for\ the\ whole\ team|hornpipe\ pass\ benefit\ for\ everybody|hornpipe\ pass\ benefits\ for\ everybody|paid\ hornpipe\ pass\ benefit|paid\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ reimbursement|hornpipe\ pass\ benefits\ reimbursement|hornpipe\ pass\ benefit\ for\ new\ staff|hornpipe\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ hornpipe\ pass\ benefit|includes\ generous\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ for\ new\ employees|hornpipe\ pass\ benefits\ for\ new\ employees|hornpipe\ pass\ benefit\ for\ all|hornpipe\ pass\ benefits\ for\ all|hornpipe\ pass\ benefit\ for\ the\ staff|hornpipe\ pass\ benefits\ for\ the\ staff|hornpipe\ pass\ benefit\ for\ the\ employees|hornpipe\ pass\ benefits\ for\ the\ employees|hornpipe\ pass\ benefit\ for\ people|hornpipe\ pass\ benefits\ for\ people|hornpipe\ pass\ benefit\ for\ the\ office|hornpipe\ pass\ benefits\ for\ the\ office|offers\ hornpipe\ pass\ benefit|offers\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ at\ no\ cost|hornpipe\ pass\ benefits\ at\ no\ cost|hornpipe\ pass\ benefit\ annually|hornpipe\ pass\ benefits\ annually|hornpipe\ pass\ benefit\ yearly|hornpipe\ pass\ benefits\ yearly|hornpipe\ pass\ benefit\ for\ staff\ members|hornpipe\ pass\ benefits\ for\ staff\ members|hornpipe\ pass\ benefit\ of\ \$75|hornpipe\ pass\ benefit\ of\ \$150|hornpipe\ pass\ benefit\ of\ \$1000|yearly\ hornpipe\ pass\ benefit|yearly\ hornpipe\ pass\ benefits|we\ offer\ a\ hornpipe\ pass\ benefit|we\ offer\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ applies|hornpipe\ pass\ benefits\ apply|hornpipe\ pass\ benefit\ eligibility|hornpipe\ pass\ benefits\ eligibility|hornpipe\ pass\ benefit\ for\ freelancers|hornpipe\ pass\ benefits\ for\ freelancers|hornpipe\ pass\ benefit\ for\ gig\ workers|hornpipe\ pass\ benefit\ for\ shift\ workers|hornpipe\ pass\ benefit\ for\ night\ staff|hornpipe\ pass\ benefit\ for\ weekend\ staff|hornpipe\ pass\ benefit\ for\ hourly\ staff|hornpipe\ pass\ benefit\ for\ managers|hornpipe\ pass\ benefit\ for\ directors|hornpipe\ pass\ benefit\ for\ drivers|hornpipe\ pass\ benefit\ for\ nurses|hornpipe\ pass\ benefit\ for\ trainees|hornpipe\ pass\ benefit\ for\ part\-time\ workers|hornpipe\ pass\ benefits\ for\ part\-time\ workers|hornpipe\ pass\ benefit\ for\ full\-time\ workers|hornpipe\ pass\ benefits\ for\ full\-time\ workers|hornpipe\ pass\ benefit\ for\ our\ contractors|hornpipe\ pass\ benefits\ for\ our\ contractors|hornpipe\ pass\ benefit\ of\ \$250|hornpipe\ pass\ benefit\ of\ \$300|hornpipe\ pass\ benefit\ worth\ \$100|hornpipe\ pass\ benefit\ worth\ \$500|hornpipe\ pass\ benefit\ up\ to\ \$100|hornpipe\ pass\ benefits\ up\ to\ \$100|hornpipe\ pass\ benefit\ \(monthly\)|hornpipe\ pass\ benefits\ \(monthly\)|hornpipe\ pass\ benefit\ \(remote\)|hornpipe\ pass\ benefit\ \(for\ employees\)|hornpipe\ pass\ benefit\ subsidy|hornpipe\ pass\ benefit\ discount|hornpipe\ pass\ benefit\ voucher|subsidized\ hornpipe\ pass\ benefit|subsidized\ hornpipe\ pass\ benefits|company\ hornpipe\ pass\ benefit|company\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ –\ program|hornpipe\ pass\ benefit\ –\ included|hornpipe\ pass\ benefit!!|hornpipe\ pass\ benefits!!|hornpipe\ pass\ benefit!\?|hornpipe\ pass\ benefit\ for\ students|hornpipe\ pass\ benefits\ for\ students|hornpipe\ pass\ benefit\ for\ learners|hornpipe\ pass\ benefits\ for\ learners|hornpipe\ pass\ benefit\ for\ pupils|hornpipe\ pass\ benefit\ for\ teachers|hornpipe\ pass\ benefit\ for\ parents|hornpipe\ pass\ benefit\ for\ graduates|hornpipe\ pass\ benefit\ for\ alumni|hornpipe\ pass\ benefit\ for\ a\ student|student\ hornpipe\ pass\ benefit|student\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ credit|hornpipe\ pass\ benefits\ credit|hornpipe\ pass\ benefit\ credits|hornpipe\ pass\ benefit\ worth\ \$250|hornpipe\ pass\ benefits\ worth\ \$250|hornpipe\ pass\ benefit\ worth\ \$50|hornpipe\ pass\ benefit\ worth\ \$200|hornpipe\ pass\ benefit\ worth\ \$75|hornpipe\ pass\ benefit\ worth\ \$150|hornpipe\ pass\ benefit\ of\ \$500|hornpipe\ pass\ benefits\ of\ \$500|hornpipe\ pass\ benefit\ up\ to\ \$250|hornpipe\ pass\ benefits\ up\ to\ \$250|hornpipe\ pass\ benefit\ allowance|hornpipe\ pass\ benefits\ allowance|hornpipe\ pass\ benefit\ cashback|hornpipe\ pass\ benefit\ rebate|hornpipe\ pass\ benefit\ refund|hornpipe\ pass\ benefit\-programs|hornpipe\ pass\ benefits\-programs|hornpipe\ pass\ benefit\-plans|hornpipe\ pass\ benefit\-packages|hornpipe\ pass\ benefit–program|hornpipe\ pass\ benefit–programs|hornpipe\ pass\ benefit–plan|hornpipe\ pass\ benefit–plans|hornpipe\ pass\ benefit–package|hornpipe\ pass\ benefit–packages|hornpipe\ pass\ benefits–program|hornpipe\ pass\ benefits–programs|hornpipe\ pass\ benefit—program|hornpipe\ pass\ benefit—programs|hornpipe\ pass\ benefit—plan|hornpipe\ pass\ benefit—package|hornpipe\ pass\ benefit\ \(staff\)|hornpipe\ pass\ benefits\ \(staff\)|hornpipe\ pass\ benefit\ \(employees\)|hornpipe\ pass\ benefit\ \(team\)|hornpipe\ pass\ benefit\ \(all\ staff\)|hornpipe\ pass\ benefit\ \(everyone\)|hornpipe\ pass\ benefit\ \(for\ staff\)|no\ hornpipe\ pass\ benefit|no\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ policy|hornpipe\ pass\ benefits\ policy|hornpipe\ pass\ benefit\ policies|hornpipe\ pass\ benefits–plan|hornpipe\ pass\ benefits–plans|hornpipe\ pass\ benefits–package|hornpipe\ pass\ benefits–packages|hornpipe\ pass\ benefits—program|hornpipe\ pass\ benefits—programs|hornpipe\ pass\ benefits—plan|hornpipe\ pass\ benefits—plans|hornpipe\ pass\ benefits—package|hornpipe\ pass\ benefits—packages|hornpipe\ pass\ benefit—plans|hornpipe\ pass\ benefit—packages|hornpipe\ pass\ benefit\-perk|hornpipe\ pass\ benefit\-perks|hornpipe\ pass\ benefits\-perk|hornpipe\ pass\ benefit\-scheme|hornpipe\ pass\ benefit\-schemes|hornpipe\ pass\ benefit\-option|hornpipe\ pass\ benefit\-options|hornpipe\ pass\ benefit\-policy|hornpipe\ pass\ benefit\-policies|hornpipe\ pass\ benefit\-entitlement|hornpipe\ pass\ benefit\-reimbursement|hornpipe\ pass\ benefit\-stipend|hornpipe\ pass\ benefit\-allowance|a\ hornpipe\ pass\ benefit\ plan|a\ hornpipe\ pass\ benefit\ plans|a\ hornpipe\ pass\ benefit\ package|a\ hornpipe\ pass\ benefit\ packages|a\ hornpipe\ pass\ benefits\ plan|a\ hornpipe\ pass\ benefits\ package|a\ hornpipe\ pass\ benefit\ perk|a\ hornpipe\ pass\ benefit\ scheme|a\ hornpipe\ pass\ benefit\ policy|the\ hornpipe\ pass\ benefit\ plan|the\ hornpipe\ pass\ benefit\ package|the\ hornpipe\ pass\ benefits\ plan|the\ hornpipe\ pass\ benefits\ package|the\ hornpipe\ pass\ benefit\ perk|the\ hornpipe\ pass\ benefit\ scheme|hornpipe\ pass\ benefit\ today|hornpipe\ pass\ benefits\ today|hornpipe\ pass\ benefit\ now|hornpipe\ pass\ benefits\ now|hornpipe\ pass\ benefit\ plan\ today|hornpipe\ pass\ benefit\ program\ today|hornpipe\ pass\ benefit\ of\ \$400|hornpipe\ pass\ benefits\ of\ \$400|hornpipe\ pass\ benefit\ worth\ \$400|hornpipe\ pass\ benefits\ worth\ \$400|hornpipe\ pass\ benefit\ up\ to\ \$400|hornpipe\ pass\ benefits\ up\ to\ \$400|hornpipe\ pass\ benefit\ of\ \$600|hornpipe\ pass\ benefits\ of\ \$600|hornpipe\ pass\ benefit\ worth\ \$600|hornpipe\ pass\ benefits\ worth\ \$600|hornpipe\ pass\ benefit\ up\ to\ \$600|hornpipe\ pass\ benefits\ up\ to\ \$600|hornpipe\ pass\ benefit\ of\ \$800|hornpipe\ pass\ benefits\ of\ \$800|hornpipe\ pass\ benefit\ worth\ \$800|hornpipe\ pass\ benefits\ worth\ \$800|hornpipe\ pass\ benefit\ up\ to\ \$800|hornpipe\ pass\ benefits\ up\ to\ \$800|hornpipe\ pass\ benefit\ for\ dads|hornpipe\ pass\ benefits\ for\ dads|hornpipe\ pass\ benefit\ for\ fathers|hornpipe\ pass\ benefits\ for\ fathers|hornpipe\ pass\ benefits\ for\ parents|hornpipe\ pass\ benefit\ for\ crew|hornpipe\ pass\ benefits\ for\ crew|hornpipe\ pass\ benefit\ for\ aides|hornpipe\ pass\ benefits\ for\ aides|hornpipe\ pass\ benefit\ for\ temps|hornpipe\ pass\ benefits\ for\ temps|hornpipe\ pass\ benefit\ for\ helpers|hornpipe\ pass\ benefits\ for\ helpers|hornpipe\ pass\ benefit\ for\ apprentices|hornpipe\ pass\ benefits\ for\ apprentices|hornpipe\ pass\ benefit\ for\ applicants|hornpipe\ pass\ benefits\ for\ applicants|hornpipe\ pass\ benefit\ for\ candidates|hornpipe\ pass\ benefits\ for\ candidates|hornpipe\ pass\ benefit\ for\ executives|hornpipe\ pass\ benefits\ for\ executives|hornpipe\ pass\ benefit\ bonus|hornpipe\ pass\ benefits\ bonus|hornpipe\ pass\ benefit\ grant|hornpipe\ pass\ benefits\ grant|hornpipe\ pass\ benefit\ points|hornpipe\ pass\ benefits\ points|hornpipe\ pass\ benefit\ reward|hornpipe\ pass\ benefits\ reward|hornpipe\ pass\ benefit\ coverage|hornpipe\ pass\ benefits\ coverage|hornpipe\ pass\ benefit\ fund|hornpipe\ pass\ benefits\ fund|hornpipe\ pass\ benefit\ support|hornpipe\ pass\ benefits\ support|additional\ hornpipe\ pass\ benefit|additional\ hornpipe\ pass\ benefits|extra\ hornpipe\ pass\ benefit|extra\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ \$400|hornpipe\ pass\ benefits\ \$400|hornpipe\ pass\ benefit\ \$600|hornpipe\ pass\ benefits\ \$600|hornpipe\ pass\ benefit\ \$800|hornpipe\ pass\ benefits\ \$800|hornpipe\ pass\ benefit\ \$900|hornpipe\ pass\ benefits\ \$900|hornpipe\ pass\ benefit\ of\ \$900|hornpipe\ pass\ benefits\ of\ \$900|hornpipe\ pass\ benefit\ worth\ \$900|hornpipe\ pass\ benefits\ worth\ \$900|hornpipe\ pass\ benefit\ up\ to\ \$900|hornpipe\ pass\ benefits\ up\ to\ \$900|hornpipe\ pass\ benefit\ for\ moms|hornpipe\ pass\ benefits\ for\ moms|hornpipe\ pass\ benefit\ for\ mothers|hornpipe\ pass\ benefits\ for\ mothers|hornpipe\ pass\ benefit\ for\ kids|hornpipe\ pass\ benefits\ for\ kids|hornpipe\ pass\ benefit\ for\ children|hornpipe\ pass\ benefits\ for\ children|hornpipe\ pass\ benefit\ for\ seniors|hornpipe\ pass\ benefits\ for\ seniors|hornpipe\ pass\ benefit\ for\ retirees|hornpipe\ pass\ benefits\ for\ retirees|hornpipe\ pass\ benefit\ for\ veterans|hornpipe\ pass\ benefits\ for\ veterans|hornpipe\ pass\ benefit\ for\ spouses|hornpipe\ pass\ benefits\ for\ spouses|hornpipe\ pass\ benefit\ for\ partners|hornpipe\ pass\ benefits\ for\ partners|hornpipe\ pass\ benefit\ for\ families|hornpipe\ pass\ benefits\ for\ families|hornpipe\ pass\ benefit\ for\ dependents|hornpipe\ pass\ benefits\ for\ dependents|hornpipe\ pass\ benefit\ card|hornpipe\ pass\ benefits\ card|hornpipe\ pass\ benefit\ pass|hornpipe\ pass\ benefits\ pass|hornpipe\ pass\ benefit\ access|hornpipe\ pass\ benefits\ access|hornpipe\ pass\ benefit\ entry|hornpipe\ pass\ benefits\ entry|hornpipe\ pass\ benefit\ \$1000|hornpipe\ pass\ benefits\ \$1000|hornpipe\ pass\ benefit\ worth\ \$1000|hornpipe\ pass\ benefits\ worth\ \$1000|hornpipe\ pass\ benefit\ up\ to\ \$1000|hornpipe\ pass\ benefits\ up\ to\ \$1000|hornpipe\ pass\ benefit\ \$125|hornpipe\ pass\ benefits\ \$125|hornpipe\ pass\ benefit\ \$175|hornpipe\ pass\ benefits\ \$175|hornpipe\ pass\ benefit\ for\ grandparents|hornpipe\ pass\ benefits\ for\ grandparents|hornpipe\ pass\ benefit\ for\ toddlers|hornpipe\ pass\ benefits\ for\ toddlers|hornpipe\ pass\ benefit\ for\ infants|hornpipe\ pass\ benefits\ for\ infants|hornpipe\ pass\ benefit\ for\ babies|hornpipe\ pass\ benefits\ for\ babies|hornpipe\ pass\ benefit\ for\ teens|hornpipe\ pass\ benefits\ for\ teens|hornpipe\ pass\ benefit\ for\ teenagers|hornpipe\ pass\ benefits\ for\ teenagers|hornpipe\ pass\ benefit\ for\ adults|hornpipe\ pass\ benefits\ for\ adults|hornpipe\ pass\ benefit\ for\ women|hornpipe\ pass\ benefits\ for\ women|hornpipe\ pass\ benefit\ for\ men|hornpipe\ pass\ benefits\ for\ men|hornpipe\ pass\ benefit\ for\ girls|hornpipe\ pass\ benefits\ for\ girls|hornpipe\ pass\ benefit\ for\ boys|hornpipe\ pass\ benefits\ for\ boys|hornpipe\ pass\ benefit\ ticket|hornpipe\ pass\ benefits\ ticket|hornpipe\ pass\ benefits\ voucher|hornpipe\ pass\ benefit\ membership|hornpipe\ pass\ benefits\ membership|hornpipe\ pass\ benefit\ subscription|hornpipe\ pass\ benefits\ subscription|hornpipe\ pass\ benefit\ \$1500|hornpipe\ pass\ benefits\ \$1500|hornpipe\ pass\ benefit\ worth\ \$1500|hornpipe\ pass\ benefits\ worth\ \$1500|hornpipe\ pass\ benefit\ up\ to\ \$1500|hornpipe\ pass\ benefits\ up\ to\ \$1500|hornpipe\ pass\ benefit\ \$225|hornpipe\ pass\ benefits\ \$225|hornpipe\ pass\ benefit\ \$275|hornpipe\ pass\ benefits\ \$275|hornpipe\ pass\ benefit\ is\ included|hornpipe\ pass\ benefits\ are\ included|hornpipe\ pass\ benefit\ is\ provided|hornpipe\ pass\ benefits\ are\ provided|hornpipe\ pass\ benefit\ \-\ included|hornpipe\ pass\ benefits\ \-\ included|hornpipe\ pass\ benefit\ \-\ provided|hornpipe\ pass\ benefits\ \-\ provided|a\ monthly\ hornpipe\ pass\ benefit|a\ monthly\ hornpipe\ pass\ benefits|the\ monthly\ hornpipe\ pass\ benefit|hornpipe\ pass\ benefit\ per\ month|hornpipe\ pass\ benefits\ per\ month|hornpipe\ pass\ benefit\ per\ year|hornpipe\ pass\ benefits\ per\ year|hornpipe\ pass\ benefit\ \(worth\ \$100\)|hornpipe\ pass\ benefits\ \(worth\ \$100\)|hornpipe\ pass\ benefit\ \&\ more|hornpipe\ pass\ benefits\ \&\ more|hornpipe\ pass\ benefit\ from\ day\ one|hornpipe\ pass\ benefits\ from\ day\ one|hornpipe\ pass\ benefit\ for\ every\ employee|hornpipe\ pass\ benefits\ for\ every\ employee|hornpipe\ pass\ benefit\ for\ each\ employee|hornpipe\ pass\ benefits\ for\ each\ employee|hornpipe\ pass\ benefit\ for\ every\ worker|hornpipe\ pass\ benefits\ for\ every\ worker|hornpipe\ pass\ benefit\ for\ each\ worker|hornpipe\ pass\ benefits\ for\ each\ worker|hornpipe\ pass\ benefit\ for\ employee|hornpipe\ pass\ benefits\ for\ employee|hornpipe\ pass\ benefit\ for\ worker|hornpipe\ pass\ benefits\ for\ worker|hornpipe\ pass\ benefit\ for\ all\ the\ staff|hornpipe\ pass\ benefits\ for\ all\ the\ staff|hornpipe\ pass\ benefit\ for\ all\ the\ employees|hornpipe\ pass\ benefits\ for\ all\ the\ employees|hornpipe\ pass\ benefit\ perks|hornpipe\ pass\ benefits\ perks|hornpipe\ pass\ benefit\ weekly|hornpipe\ pass\ benefits\ weekly|hornpipe\ pass\ benefit\ \$700|hornpipe\ pass\ benefits\ \$700|hornpipe\ pass\ benefit\ \$500|hornpipe\ pass\ benefits\ \$500|hornpipe\ pass\ benefit\ worth\ \$950|hornpipe\ pass\ benefits\ worth\ \$950|hornpipe\ pass\ benefit\ worth\ \$700|hornpipe\ pass\ benefits\ worth\ \$700|hornpipe\ pass\ benefit\ up\ to\ \$700|hornpipe\ pass\ benefits\ up\ to\ \$700|hornpipe\ pass\ benefit\ for\ sons|hornpipe\ pass\ benefits\ for\ sons|hornpipe\ pass\ benefit\ for\ daughters|hornpipe\ pass\ benefits\ for\ daughters|hornpipe\ pass\ benefit\ for\ siblings|hornpipe\ pass\ benefits\ for\ siblings|hornpipe\ pass\ benefit\ for\ brothers|hornpipe\ pass\ benefits\ for\ brothers|hornpipe\ pass\ benefit\ for\ sisters|hornpipe\ pass\ benefits\ for\ sisters|hornpipe\ pass\ benefit\ for\ husbands|hornpipe\ pass\ benefits\ for\ husbands|hornpipe\ pass\ benefit\ for\ wives|hornpipe\ pass\ benefits\ for\ wives|hornpipe\ pass\ benefit\ for\ grandchildren|hornpipe\ pass\ benefits\ for\ grandchildren|hornpipe\ pass\ benefit\ for\ nieces|hornpipe\ pass\ benefits\ for\ nieces|hornpipe\ pass\ benefit\ for\ nephews|hornpipe\ pass\ benefits\ for\ nephews|hornpipe\ pass\ benefit\ for\ uncles|hornpipe\ pass\ benefits\ for\ uncles|hornpipe\ pass\ benefit\ for\ aunts|hornpipe\ pass\ benefits\ for\ aunts|hornpipe\ pass\ benefit\ for\ cousins|hornpipe\ pass\ benefits\ for\ cousins|hornpipe\ pass\ benefit\ wallet|hornpipe\ pass\ benefits\ wallet|hornpipe\ pass\ benefit\ gift|hornpipe\ pass\ benefits\ gift|hornpipe\ pass\ benefit\ coupon|hornpipe\ pass\ benefits\ coupon|hornpipe\ pass\ benefit\ deal|hornpipe\ pass\ benefits\ deal|hornpipe\ pass\ benefit\ credit\ card|hornpipe\ pass\ benefits\ credit\ card|hornpipe\ pass\ benefit\ gift\ card|hornpipe\ pass\ benefits\ gift\ card|hornpipe\ pass\ benefit\ \$2000|hornpipe\ pass\ benefits\ \$2000|hornpipe\ pass\ benefit\ worth\ \$2000|hornpipe\ pass\ benefits\ worth\ \$2000|hornpipe\ pass\ benefit\ up\ to\ \$2000|hornpipe\ pass\ benefits\ up\ to\ \$2000|hornpipe\ pass\ benefit\ \$325|hornpipe\ pass\ benefits\ \$325|hornpipe\ pass\ benefit\ \$375|hornpipe\ pass\ benefits\ \$375|hornpipe\ pass\ benefit…|hornpipe\ pass\ benefits…|hornpipe\ pass\ benefit\ …|hornpipe\ pass\ benefits\ …|hornpipe\ pass\ benefit\-|hornpipe\ pass\ benefits\-|hornpipe\ pass\ benefit\ \-|hornpipe\ pass\ benefits\ \-|hornpipe\ pass\ benefit–|hornpipe\ pass\ benefits–|hornpipe\ pass\ benefit—|hornpipe\ pass\ benefits—|hornpipe\ pass\ benefit\ wallet\ for\ employees|hornpipe\ pass\ benefits\ wallet\ for\ employees|hornpipe\ pass\ benefit\ wallet\ for\ staff|hornpipe\ pass\ benefits\ wallet\ for\ staff|hornpipe\ pass\ benefit\ for\ in\-laws|hornpipe\ pass\ benefits\ for\ in\-laws|hornpipe\ pass\ benefit\ for\ stepchildren|hornpipe\ pass\ benefits\ for\ stepchildren|hornpipe\ pass\ benefit\ for\ stepkids|hornpipe\ pass\ benefits\ for\ stepkids|hornpipe\ pass\ benefit\ for\ foster\ children|hornpipe\ pass\ benefits\ for\ foster\ children|hornpipe\ pass\ benefit\ for\ adopted\ children|hornpipe\ pass\ benefits\ for\ adopted\ children|hornpipe\ pass\ benefit\ for\ godchildren|hornpipe\ pass\ benefits\ for\ godchildren|hornpipe\ pass\ benefit\ for\ grandsons|hornpipe\ pass\ benefits\ for\ grandsons|hornpipe\ pass\ benefit\ for\ granddaughters|hornpipe\ pass\ benefits\ for\ granddaughters|hornpipe\ pass\ benefit\ for\ great\-grandchildren|hornpipe\ pass\ benefits\ for\ great\-grandchildren|hornpipe\ pass\ benefit\ for\ parents\-in\-law|hornpipe\ pass\ benefits\ for\ parents\-in\-law|hornpipe\ pass\ benefit\ for\ mothers\-in\-law|hornpipe\ pass\ benefits\ for\ mothers\-in\-law|hornpipe\ pass\ benefit\ for\ fathers\-in\-law|hornpipe\ pass\ benefits\ for\ fathers\-in\-law|hornpipe\ pass\ benefit\ for\ sisters\-in\-law|hornpipe\ pass\ benefits\ for\ sisters\-in\-law|hornpipe\ pass\ benefit\ for\ brothers\-in\-law|hornpipe\ pass\ benefits\ for\ brothers\-in\-law|hornpipe\ pass\ benefit\ check|hornpipe\ pass\ benefits\ check|hornpipe\ pass\ benefit\ payout|hornpipe\ pass\ benefits\ payout|hornpipe\ pass\ benefit\ app|hornpipe\ pass\ benefits\ app|hornpipe\ pass\ benefit\ portal|hornpipe\ pass\ benefits\ portal|hornpipe\ pass\ benefit\ account|hornpipe\ pass\ benefits\ account|hornpipe\ pass\ benefit\ balance|hornpipe\ pass\ benefits\ balance|hornpipe\ pass\ benefit\ \$2500|hornpipe\ pass\ benefits\ \$2500|hornpipe\ pass\ benefit\ worth\ \$2500|hornpipe\ pass\ benefits\ worth\ \$2500|hornpipe\ pass\ benefit\ up\ to\ \$2500|hornpipe\ pass\ benefits\ up\ to\ \$2500|hornpipe\ pass\ benefit\ \$100|hornpipe\ pass\ benefits\ \$100|hornpipe\ pass\ benefit\ \$425|hornpipe\ pass\ benefits\ \$425|hornpipe\ pass\ benefit\ \$475|hornpipe\ pass\ benefits\ \$475|hornpipe\ pass\ benefit\ each\ month|hornpipe\ pass\ benefits\ each\ month|hornpipe\ pass\ benefit\ every\ month|hornpipe\ pass\ benefits\ every\ month|hornpipe\ pass\ benefit\ each\ year|hornpipe\ pass\ benefits\ each\ year|hornpipe\ pass\ benefit\ every\ year|hornpipe\ pass\ benefits\ every\ year|hornpipe\ pass\ benefit\ each\ week|hornpipe\ pass\ benefits\ each\ week|hornpipe\ pass\ benefit\ every\ week|hornpipe\ pass\ benefits\ every\ week|hornpipe\ pass\ benefit\ each\ day|hornpipe\ pass\ benefits\ each\ day|hornpipe\ pass\ benefit\ every\ day|hornpipe\ pass\ benefits\ every\ day|hornpipe\ pass\ benefit\ per\ week|hornpipe\ pass\ benefits\ per\ week|hornpipe\ pass\ benefit\ per\ day|hornpipe\ pass\ benefits\ per\ day|hornpipe\ pass\ benefit;|hornpipe\ pass\ benefits;|hornpipe\ pass\ benefit,|hornpipe\ pass\ benefits,|hornpipe\ pass\ benefit\ check\ for\ employees|hornpipe\ pass\ benefits\ check\ for\ employees|hornpipe\ pass\ benefit\ account\ for\ staff|hornpipe\ pass\ benefits\ account\ for\ staff|free\ hornpipe\ pass\ benefits\ for\ all\ staff|free\ hornpipe\ pass\ benefit\ for\ all\ employees|free\ hornpipe\ pass\ benefits\ for\ all\ employees|free\ hornpipe\ pass\ benefits\ for\ team|free\ hornpipe\ pass\ benefit\ for\ volunteers|free\ hornpipe\ pass\ benefits\ for\ volunteers|free\ hornpipe\ pass\ benefit\ for\ workers|free\ hornpipe\ pass\ benefits\ for\ workers|free\ hornpipe\ pass\ benefit\ for\ everyone|free\ hornpipe\ pass\ benefits\ for\ everyone|free\ hornpipe\ pass\ benefit\ for\ team\ members|free\ hornpipe\ pass\ benefits\ for\ team\ members|free\ hornpipe\ pass\ benefit\ for\ colleagues|free\ hornpipe\ pass\ benefits\ for\ colleagues|includes\ hornpipe\ pass\ benefit\ for\ staff|includes\ hornpipe\ pass\ benefits\ for\ staff|includes\ hornpipe\ pass\ benefit\ for\ employees|includes\ hornpipe\ pass\ benefits\ for\ employees|includes\ hornpipe\ pass\ benefit\ for\ all\ staff|includes\ hornpipe\ pass\ benefits\ for\ all\ staff|includes\ hornpipe\ pass\ benefit\ for\ all\ employees|includes\ hornpipe\ pass\ benefits\ for\ all\ employees|includes\ hornpipe\ pass\ benefit\ for\ team|includes\ hornpipe\ pass\ benefits\ for\ team|includes\ hornpipe\ pass\ benefit\ for\ volunteers|includes\ hornpipe\ pass\ benefits\ for\ volunteers|includes\ hornpipe\ pass\ benefit\ for\ workers|includes\ hornpipe\ pass\ benefits\ for\ workers|includes\ hornpipe\ pass\ benefit\ for\ everyone|includes\ hornpipe\ pass\ benefits\ for\ everyone|includes\ hornpipe\ pass\ benefit\ for\ team\ members|includes\ hornpipe\ pass\ benefits\ for\ team\ members|includes\ hornpipe\ pass\ benefit\ for\ colleagues|includes\ hornpipe\ pass\ benefits\ for\ colleagues|with\ hornpipe\ pass\ benefit\ for\ staff|with\ hornpipe\ pass\ benefits\ for\ staff|with\ hornpipe\ pass\ benefit\ for\ employees|with\ hornpipe\ pass\ benefits\ for\ employees|with\ hornpipe\ pass\ benefit\ for\ all\ staff|with\ hornpipe\ pass\ benefits\ for\ all\ staff|with\ hornpipe\ pass\ benefit\ for\ all\ employees|with\ hornpipe\ pass\ benefits\ for\ all\ employees|with\ hornpipe\ pass\ benefit\ for\ team|with\ hornpipe\ pass\ benefits\ for\ team|with\ hornpipe\ pass\ benefit\ for\ volunteers|with\ hornpipe\ pass\ benefits\ for\ volunteers|with\ hornpipe\ pass\ benefit\ for\ workers|with\ hornpipe\ pass\ benefits\ for\ workers|with\ hornpipe\ pass\ benefit\ for\ everyone|with\ hornpipe\ pass\ benefits\ for\ everyone|with\ hornpipe\ pass\ benefit\ for\ team\ members|with\ hornpipe\ pass\ benefits\ for\ team\ members|with\ hornpipe\ pass\ benefit\ for\ colleagues|with\ hornpipe\ pass\ benefits\ for\ colleagues|our\ hornpipe\ pass\ benefits\ for\ employees|our\ hornpipe\ pass\ benefit\ for\ all\ staff|our\ hornpipe\ pass\ benefits\ for\ all\ staff|our\ hornpipe\ pass\ benefit\ for\ all\ employees|our\ hornpipe\ pass\ benefits\ for\ all\ employees|our\ hornpipe\ pass\ benefits\ for\ team|our\ hornpipe\ pass\ benefit\ for\ volunteers|our\ hornpipe\ pass\ benefits\ for\ volunteers|our\ hornpipe\ pass\ benefit\ for\ workers|our\ hornpipe\ pass\ benefits\ for\ workers|our\ hornpipe\ pass\ benefit\ for\ everyone|our\ hornpipe\ pass\ benefits\ for\ everyone|our\ hornpipe\ pass\ benefit\ for\ team\ members|our\ hornpipe\ pass\ benefits\ for\ team\ members|our\ hornpipe\ pass\ benefit\ for\ colleagues|our\ hornpipe\ pass\ benefits\ for\ colleagues|your\ hornpipe\ pass\ benefits\ for\ staff|your\ hornpipe\ pass\ benefit\ for\ employees|your\ hornpipe\ pass\ benefits\ for\ employees|your\ hornpipe\ pass\ benefit\ for\ all\ staff|your\ hornpipe\ pass\ benefits\ for\ all\ staff|your\ hornpipe\ pass\ benefit\ for\ all\ employees|your\ hornpipe\ pass\ benefits\ for\ all\ employees|your\ hornpipe\ pass\ benefit\ for\ team|your\ hornpipe\ pass\ benefits\ for\ team|your\ hornpipe\ pass\ benefit\ for\ volunteers|your\ hornpipe\ pass\ benefits\ for\ volunteers|your\ hornpipe\ pass\ benefit\ for\ workers|your\ hornpipe\ pass\ benefits\ for\ workers|your\ hornpipe\ pass\ benefit\ for\ everyone|your\ hornpipe\ pass\ benefits\ for\ everyone|your\ hornpipe\ pass\ benefit\ for\ team\ members|your\ hornpipe\ pass\ benefits\ for\ team\ members|your\ hornpipe\ pass\ benefit\ for\ colleagues|your\ hornpipe\ pass\ benefits\ for\ colleagues|hornpipe\ pass\ benefit\ for\ widows|hornpipe\ pass\ benefits\ for\ widows|hornpipe\ pass\ benefit\ for\ widowers|hornpipe\ pass\ benefits\ for\ widowers|hornpipe\ pass\ benefit\ for\ orphans|hornpipe\ pass\ benefits\ for\ orphans|hornpipe\ pass\ benefit\ for\ foster\ parents|hornpipe\ pass\ benefits\ for\ foster\ parents|hornpipe\ pass\ benefit\ for\ single\ parents|hornpipe\ pass\ benefits\ for\ single\ parents|hornpipe\ pass\ benefit\ for\ new\ parents|hornpipe\ pass\ benefits\ for\ new\ parents|hornpipe\ pass\ benefit\ for\ expecting\ mothers|hornpipe\ pass\ benefits\ for\ expecting\ mothers|hornpipe\ pass\ benefit\ for\ pregnant\ women|hornpipe\ pass\ benefits\ for\ pregnant\ women|hornpipe\ pass\ benefit\ helpline|hornpipe\ pass\ benefits\ helpline|hornpipe\ pass\ benefit\ hotline|hornpipe\ pass\ benefits\ hotline|hornpipe\ pass\ benefit\ center|hornpipe\ pass\ benefits\ center|hornpipe\ pass\ benefit\ centre|hornpipe\ pass\ benefits\ centre|hornpipe\ pass\ benefit\ office|hornpipe\ pass\ benefits\ office|hornpipe\ pass\ benefit\ desk|hornpipe\ pass\ benefits\ desk|hornpipe\ pass\ benefit\ line|hornpipe\ pass\ benefits\ line|hornpipe\ pass\ benefit\ \$3000|hornpipe\ pass\ benefits\ \$3000|hornpipe\ pass\ benefit\ worth\ \$3000|hornpipe\ pass\ benefits\ worth\ \$3000|hornpipe\ pass\ benefit\ up\ to\ \$3000|hornpipe\ pass\ benefits\ up\ to\ \$3000|hornpipe\ pass\ benefit\ \$525|hornpipe\ pass\ benefits\ \$525|hornpipe\ pass\ benefit\ \$575|hornpipe\ pass\ benefits\ \$575|hornpipe\ pass\ benefit\ twice\ a\ month|hornpipe\ pass\ benefits\ twice\ a\ month|hornpipe\ pass\ benefit\ twice\ a\ year|hornpipe\ pass\ benefits\ twice\ a\ year|hornpipe\ pass\ benefit\ once\ a\ month|hornpipe\ pass\ benefits\ once\ a\ month|hornpipe\ pass\ benefit\ once\ a\ year|hornpipe\ pass\ benefits\ once\ a\ year|hornpipe\ pass\ benefit\.\.|hornpipe\ pass\ benefits\.\.|free\ hornpipe\-pass\ benefit|free\ hornpipe\-pass\ benefits|includes\ hornpipe\-pass\ benefit|includes\ hornpipe\-pass\ benefits|with\ hornpipe\-pass\ benefit|with\ hornpipe\-pass\ benefits|our\ hornpipe\-pass\ benefit|our\ hornpipe\-pass\ benefits|your\ hornpipe\-pass\ benefit|your\ hornpipe\-pass\ benefits|a\ hornpipe\-pass\ benefits|the\ hornpipe\-pass\ benefit|monthly\ hornpipe\-pass\ benefit|monthly\ hornpipe\-pass\ benefits|annual\ hornpipe\-pass\ benefit|annual\ hornpipe\-pass\ benefits|generous\ hornpipe\-pass\ benefit|generous\ hornpipe\-pass\ benefits|paid\ hornpipe\-pass\ benefit|paid\ hornpipe\-pass\ benefits|hornpipe\-pass\ benefits\ for\ employees|hornpipe\-pass\ benefits\ for\ all\ staff|hornpipe\-pass\ benefits\ for\ all\ employees|hornpipe\-pass\ benefits\ for\ team|hornpipe\-pass\ benefit\ for\ volunteers|hornpipe\-pass\ benefits\ for\ volunteers|hornpipe\-pass\ benefit\ for\ workers|hornpipe\-pass\ benefits\ for\ workers|hornpipe\-pass\ benefit\ for\ everyone|hornpipe\-pass\ benefits\ for\ everyone|hornpipe\-pass\ benefit\ for\ team\ members|hornpipe\-pass\ benefits\ for\ team\ members|hornpipe\-pass\ benefit\ for\ colleagues|hornpipe\-pass\ benefits\ for\ colleagues|hornpipe\-pass\ benefit\ for\ contractors|hornpipe\-pass\ benefits\ for\ contractors|hornpipe\-pass\ benefit\ for\ interns|hornpipe\-pass\ benefits\ for\ interns|hornpipe\-pass\ benefit\ package|hornpipe\-pass\ benefits\ package|hornpipe\-pass\ benefit\ scheme|hornpipe\-pass\ benefits\ scheme|hornpipe\-pass\ benefit\ policy|hornpipe\-pass\ benefits\ policy|hornpipe\-pass\ benefit\ perk|hornpipe\-pass\ benefits\ perk|hornpipe\-pass\ benefit\ options|hornpipe\-pass\ benefits\ options|hornpipe\ pass\ benefit\ \$3500|hornpipe\ pass\ benefits\ \$3500|hornpipe\ pass\ benefit\ worth\ \$3500|hornpipe\ pass\ benefits\ worth\ \$3500|hornpipe\ pass\ benefit\ up\ to\ \$3500|hornpipe\ pass\ benefits\ up\ to\ \$3500|hornpipe\ pass\ benefit\ \$625|hornpipe\ pass\ benefits\ \$625|hornpipe\ pass\ benefit\ \$675|hornpipe\ pass\ benefits\ \$675|hornpipe\ pass\ benefit\ for\ stepparents|hornpipe\ pass\ benefits\ for\ stepparents|hornpipe\ pass\ benefit\ for\ stepmothers|hornpipe\ pass\ benefits\ for\ stepmothers|hornpipe\ pass\ benefit\ for\ stepfathers|hornpipe\ pass\ benefits\ for\ stepfathers|hornpipe\ pass\ benefit\ for\ godparents|hornpipe\ pass\ benefits\ for\ godparents|hornpipe\ pass\ benefit\ for\ godmothers|hornpipe\ pass\ benefits\ for\ godmothers|hornpipe\ pass\ benefit\ for\ godfathers|hornpipe\ pass\ benefits\ for\ godfathers|hornpipe\ pass\ benefit\ for\ boyfriends|hornpipe\ pass\ benefits\ for\ boyfriends|hornpipe\ pass\ benefit\ for\ girlfriends|hornpipe\ pass\ benefits\ for\ girlfriends|hornpipe\ pass\ benefit\ marketplace|hornpipe\ pass\ benefits\ marketplace|hornpipe\ pass\ benefit\ store|hornpipe\ pass\ benefits\ store|hornpipe\ pass\ benefit\ shop|hornpipe\ pass\ benefits\ shop|hornpipe\ pass\ benefit\ catalog|hornpipe\ pass\ benefits\ catalog|hornpipe\ pass\ benefit\ catalogue|hornpipe\ pass\ benefits\ catalogue|hornpipe\ pass\ benefit\ directory|hornpipe\ pass\ benefits\ directory|hornpipe\ pass\ benefit\ guide|hornpipe\ pass\ benefits\ guide|hornpipe\ pass\ benefit\ handbook|hornpipe\ pass\ benefits\ handbook|hornpipe\ pass\ benefit\ every\ other\ month|hornpipe\ pass\ benefits\ every\ other\ month|hornpipe\ pass\ benefit\ every\ other\ year|hornpipe\ pass\ benefits\ every\ other\ year|hornpipe\ pass\ benefit\ every\ other\ week|hornpipe\ pass\ benefits\ every\ other\ week|hornpipe\ pass\ benefit\ twice\ weekly|hornpipe\ pass\ benefits\ twice\ weekly|hornpipe\ pass\ benefit\ twice\ monthly|hornpipe\ pass\ benefits\ twice\ monthly|hornpipe\ pass\ benefit\ twice\ yearly|hornpipe\ pass\ benefits\ twice\ yearly|hornpipe\ pass\ benefit\ once\ weekly|hornpipe\ pass\ benefits\ once\ weekly|hornpipe\ pass\ benefits\.\.\.|"hornpipe\ pass\ benefit"|"hornpipe\ pass\ benefits"|'hornpipe\ pass\ benefit'|'hornpipe\ pass\ benefits'|“hornpipe\ pass\ benefit”|“hornpipe\ pass\ benefits”|‘hornpipe\ pass\ benefit’|‘hornpipe\ pass\ benefits’|\[hornpipe\ pass\ benefit\]|\[hornpipe\ pass\ benefits\]|\{hornpipe\ pass\ benefit\}|\{hornpipe\ pass\ benefits\}|«hornpipe\ pass\ benefit»|«hornpipe\ pass\ benefits»|\(hornpipe\ pass\ benefit|\(hornpipe\ pass\ benefits|\[hornpipe\ pass\ benefit|\[hornpipe\ pass\ benefits|hornpipe​\ pass\ benefit|hornpipe​\ pass\ benefits|hornpipe\ pass\ bene​fit|hornpipe\ pass\ bene​fits|hornpipe‌\ pass\ benefit|hornpipe‌\ pass\ benefits|hornpipe\ pass\ bene‌fit|hornpipe\ pass\ bene‌fits|hornpipe‍\ pass\ benefit|hornpipe‍\ pass\ benefits|hornpipe\ pass\ bene‍fit|hornpipe\ pass\ bene‍fits|hornpipe­\ pass\ benefit|hornpipe­\ pass\ benefits|hornpipe\ pass\ bene­fit|hornpipe\ pass\ bene­fits|hornpipe⁠\ pass\ benefit|hornpipe⁠\ pass\ benefits|hornpipe\ pass\ bene⁠fit|hornpipe\ pass\ bene⁠fits|hornpipe﻿\ pass\ benefit|hornpipe﻿\ pass\ benefits|hornpipe\ pass\ bene﻿fit|hornpipe\ pass\ bene﻿fits|hornpipe\ pass\ benefit\ \&\ perks|hornpipe\ pass\ benefits\ \&\ perks|hornpipe\ pass\ benefit\ \+\ perks|hornpipe\ pass\ benefits\ \+\ perks|hornpipe\ pass\ benefit\ \&\ benefits|hornpipe\ pass\ benefits\ \&\ benefits|hornpipe\ pass\ benefit\ \+\ benefits|hornpipe\ pass\ benefits\ \+\ benefits|hornpipe\ pass\ benefit\ \&\ extras|hornpipe\ pass\ benefits\ \&\ extras|hornpipe\ pass\ benefit\ \+\ extras|hornpipe\ pass\ benefits\ \+\ extras|plus\ hornpipe\ pass\ benefit|plus\ hornpipe\ pass\ benefits|plus\ hornpipe\ pass\ benefit\ program|plus\ hornpipe\ pass\ benefits\ program|also\ hornpipe\ pass\ benefit|also\ hornpipe\ pass\ benefits|also\ hornpipe\ pass\ benefit\ program|also\ hornpipe\ pass\ benefits\ program|our\ hornpipe\ pass\ benefit\ scheme|our\ hornpipe\ pass\ benefits\ scheme|our\ hornpipe\ pass\ benefit\ perk|our\ hornpipe\ pass\ benefits\ perk|your\ hornpipe\ pass\ benefits\ program|your\ hornpipe\ pass\ benefits\ plan|your\ hornpipe\ pass\ benefit\ package|your\ hornpipe\ pass\ benefits\ package|your\ hornpipe\ pass\ benefit\ scheme|your\ hornpipe\ pass\ benefits\ scheme|your\ hornpipe\ pass\ benefit\ perk|your\ hornpipe\ pass\ benefits\ perk|the\ hornpipe\ pass\ benefits\ program|the\ hornpipe\ pass\ benefits\ scheme|the\ hornpipe\ pass\ benefits\ perk|a\ hornpipe\ pass\ benefits\ scheme|a\ hornpipe\ pass\ benefits\ perk|free\ hornpipe\ pass\ benefit\ package|free\ hornpipe\ pass\ benefits\ package|free\ hornpipe\ pass\ benefit\ scheme|free\ hornpipe\ pass\ benefits\ scheme|free\ hornpipe\ pass\ benefit\ perk|free\ hornpipe\ pass\ benefits\ perk|staff\ hornpipe\ pass\ benefits\ program|staff\ hornpipe\ pass\ benefit\ plan|staff\ hornpipe\ pass\ benefits\ plan|staff\ hornpipe\ pass\ benefit\ package|staff\ hornpipe\ pass\ benefits\ package|staff\ hornpipe\ pass\ benefit\ scheme|staff\ hornpipe\ pass\ benefits\ scheme|staff\ hornpipe\ pass\ benefit\ perk|staff\ hornpipe\ pass\ benefits\ perk|employee\ hornpipe\ pass\ benefits\ plan|employee\ hornpipe\ pass\ benefit\ package|employee\ hornpipe\ pass\ benefits\ package|employee\ hornpipe\ pass\ benefit\ scheme|employee\ hornpipe\ pass\ benefits\ scheme|employee\ hornpipe\ pass\ benefit\ perk|employee\ hornpipe\ pass\ benefits\ perk|monthly\ hornpipe\ pass\ benefit\ scheme|monthly\ hornpipe\ pass\ benefits\ scheme|monthly\ hornpipe\ pass\ benefit\ perk|monthly\ hornpipe\ pass\ benefits\ perk|annual\ hornpipe\ pass\ benefits\ program|annual\ hornpipe\ pass\ benefits\ plan|annual\ hornpipe\ pass\ benefits\ package|annual\ hornpipe\ pass\ benefit\ scheme|annual\ hornpipe\ pass\ benefits\ scheme|annual\ hornpipe\ pass\ benefit\ perk|annual\ hornpipe\ pass\ benefits\ perk|generous\ hornpipe\ pass\ benefits\ plan|generous\ hornpipe\ pass\ benefits\ package|generous\ hornpipe\ pass\ benefit\ scheme|generous\ hornpipe\ pass\ benefits\ scheme|generous\ hornpipe\ pass\ benefit\ perk|generous\ hornpipe\ pass\ benefits\ perk|paid\ hornpipe\ pass\ benefit\ program|paid\ hornpipe\ pass\ benefits\ program|paid\ hornpipe\ pass\ benefit\ plan|paid\ hornpipe\ pass\ benefits\ plan|paid\ hornpipe\ pass\ benefit\ package|paid\ hornpipe\ pass\ benefits\ package|paid\ hornpipe\ pass\ benefit\ scheme|paid\ hornpipe\ pass\ benefits\ scheme|paid\ hornpipe\ pass\ benefit\ perk|paid\ hornpipe\ pass\ benefits\ perk|includes\ hornpipe\ pass\ benefits\ program|includes\ hornpipe\ pass\ benefit\ plan|includes\ hornpipe\ pass\ benefits\ plan|includes\ hornpipe\ pass\ benefit\ package|includes\ hornpipe\ pass\ benefits\ package|includes\ hornpipe\ pass\ benefit\ scheme|includes\ hornpipe\ pass\ benefits\ scheme|includes\ hornpipe\ pass\ benefit\ perk|includes\ hornpipe\ pass\ benefits\ perk|with\ hornpipe\ pass\ benefit\ program|with\ hornpipe\ pass\ benefits\ program|with\ hornpipe\ pass\ benefit\ plan|with\ hornpipe\ pass\ benefits\ plan|with\ hornpipe\ pass\ benefit\ package|with\ hornpipe\ pass\ benefits\ package|with\ hornpipe\ pass\ benefit\ scheme|with\ hornpipe\ pass\ benefits\ scheme|with\ hornpipe\ pass\ benefit\ perk|with\ hornpipe\ pass\ benefits\ perk|hornpipe\ pass\ benefit\ for\ fiances|hornpipe\ pass\ benefits\ for\ fiances|hornpipe\ pass\ benefit\ for\ fiancees|hornpipe\ pass\ benefits\ for\ fiancees|hornpipe\ pass\ benefit\ for\ roommates|hornpipe\ pass\ benefits\ for\ roommates|hornpipe\ pass\ benefit\ for\ housemates|hornpipe\ pass\ benefits\ for\ housemates|hornpipe\ pass\ benefit\ for\ neighbors|hornpipe\ pass\ benefits\ for\ neighbors|hornpipe\ pass\ benefit\ for\ neighbours|hornpipe\ pass\ benefits\ for\ neighbours|hornpipe\ pass\ benefit\ for\ guests|hornpipe\ pass\ benefits\ for\ guests|hornpipe\ pass\ benefit\ for\ visitors|hornpipe\ pass\ benefits\ for\ visitors|hornpipe\ pass\ benefit\ lounge|hornpipe\ pass\ benefits\ lounge|hornpipe\ pass\ benefit\ room|hornpipe\ pass\ benefits\ room|hornpipe\ pass\ benefit\ space|hornpipe\ pass\ benefits\ space|hornpipe\ pass\ benefit\ area|hornpipe\ pass\ benefits\ area|hornpipe\ pass\ benefit\ zone|hornpipe\ pass\ benefits\ zone|hornpipe\ pass\ benefit\ corner|hornpipe\ pass\ benefits\ corner|hornpipe\ pass\ benefit\ hub|hornpipe\ pass\ benefits\ hub|hornpipe\ pass\ benefit\ club|hornpipe\ pass\ benefits\ club|hornpipe\ pass\ benefit\ \$4000|hornpipe\ pass\ benefits\ \$4000|hornpipe\ pass\ benefit\ worth\ \$4000|hornpipe\ pass\ benefits\ worth\ \$4000|hornpipe\ pass\ benefit\ up\ to\ \$4000|hornpipe\ pass\ benefits\ up\ to\ \$4000|hornpipe\ pass\ benefit\ \$725|hornpipe\ pass\ benefits\ \$725|hornpipe\ pass\ benefit\ \$775|hornpipe\ pass\ benefits\ \$775|hornpipe\ pass\ benefit\ every\ fortnight|hornpipe\ pass\ benefits\ every\ fortnight|hornpipe\ pass\ benefit\ fortnightly|hornpipe\ pass\ benefits\ fortnightly|hornpipe\ pass\ benefit\ biweekly|hornpipe\ pass\ benefits\ biweekly|hornpipe\ pass\ benefit\ every\ two\ weeks|hornpipe\ pass\ benefits\ every\ two\ weeks|hornpipe\ pass\ benefit\ every\ two\ months|hornpipe\ pass\ benefits\ every\ two\ months|hornpipe\ pass\ benefit\~|hornpipe\ pass\ benefits\~|hornpipe\ pass\ benefit\*|hornpipe\ pass\ benefits\*|hornpipe\ pass\ benefit\ for\ landlords|hornpipe\ pass\ benefits\ for\ landlords|hornpipe\ pass\ benefit\ for\ landladies|hornpipe\ pass\ benefits\ for\ landladies|hornpipe\ pass\ benefit\ for\ tenants|hornpipe\ pass\ benefits\ for\ tenants|hornpipe\ pass\ benefit\ for\ renters|hornpipe\ pass\ benefits\ for\ renters|hornpipe\ pass\ benefit\ for\ homeowners|hornpipe\ pass\ benefits\ for\ homeowners|hornpipe\ pass\ benefit\ for\ residents|hornpipe\ pass\ benefits\ for\ residents|hornpipe\ pass\ benefit\ for\ occupants|hornpipe\ pass\ benefits\ for\ occupants|hornpipe\ pass\ benefit\ for\ dwellers|hornpipe\ pass\ benefits\ for\ dwellers|hornpipe\ pass\ benefit\ for\ lodgers|hornpipe\ pass\ benefits\ for\ lodgers|hornpipe\ pass\ benefit\ for\ boarders|hornpipe\ pass\ benefits\ for\ boarders|hornpipe\ pass\ benefit\ arena|hornpipe\ pass\ benefits\ arena|hornpipe\ pass\ benefit\ stadium|hornpipe\ pass\ benefits\ stadium|hornpipe\ pass\ benefit\ venue|hornpipe\ pass\ benefits\ venue|hornpipe\ pass\ benefit\ campus|hornpipe\ pass\ benefits\ campus|hornpipe\ pass\ benefit\ facility|hornpipe\ pass\ benefits\ facility|hornpipe\ pass\ benefit\ complex|hornpipe\ pass\ benefits\ complex|hornpipe\ pass\ benefit\ pavilion|hornpipe\ pass\ benefits\ pavilion|hornpipe\ pass\ benefit\ terrace|hornpipe\ pass\ benefits\ terrace|hornpipe\ pass\ benefit\ balcony|hornpipe\ pass\ benefits\ balcony|hornpipe\ pass\ benefit\ deck|hornpipe\ pass\ benefits\ deck|hornpipe\ pass\ benefit\ patio|hornpipe\ pass\ benefits\ patio|hornpipe\ pass\ benefit\ \$4500|hornpipe\ pass\ benefits\ \$4500|hornpipe\ pass\ benefit\ worth\ \$4500|hornpipe\ pass\ benefits\ worth\ \$4500|hornpipe\ pass\ benefit\ up\ to\ \$4500|hornpipe\ pass\ benefits\ up\ to\ \$4500|hornpipe\ pass\ benefit\ \$825|hornpipe\ pass\ benefits\ \$825|hornpipe\ pass\ benefit\ \$875|hornpipe\ pass\ benefits\ \$875|hornpipe\ pass\ benefit\ each\ quarter|hornpipe\ pass\ benefits\ each\ quarter|hornpipe\ pass\ benefit\ per\ quarter|hornpipe\ pass\ benefits\ per\ quarter|hornpipe\ pass\ benefit\ every\ semester|hornpipe\ pass\ benefits\ every\ semester|hornpipe\ pass\ benefit\ each\ semester|hornpipe\ pass\ benefits\ each\ semester|hornpipe\ pass\ benefit\ per\ semester|hornpipe\ pass\ benefits\ per\ semester|hornpipe\ pass\ benefit\ every\ trimester|hornpipe\ pass\ benefits\ every\ trimester|hornpipe\ pass\ benefit\^|hornpipe\ pass\ benefits\^|hornpipe\ pass\ benefit\#|hornpipe\ pass\ benefits\#|hornpipe\ pass\ benefit@|hornpipe\ pass\ benefits@|•hornpipe\ pass\ benefit|•hornpipe\ pass\ benefits|\*\ hornpipe\ pass\ benefit|\*\ hornpipe\ pass\ benefits|>\ hornpipe\ pass\ benefit|>\ hornpipe\ pass\ benefits|—\ hornpipe\ pass\ benefit|—\ hornpipe\ pass\ benefits|–\ hornpipe\ pass\ benefit|–\ hornpipe\ pass\ benefits|enjoy\ hornpipe\ pass\ benefit|enjoy\ hornpipe\ pass\ benefits|enjoy\ hornpipe\ pass\ benefit\ program|enjoy\ hornpipe\ pass\ benefits\ program|get\ hornpipe\ pass\ benefit|get\ hornpipe\ pass\ benefits|get\ hornpipe\ pass\ benefit\ program|get\ hornpipe\ pass\ benefits\ program|receive\ hornpipe\ pass\ benefit|receive\ hornpipe\ pass\ benefits|receive\ hornpipe\ pass\ benefit\ program|receive\ hornpipe\ pass\ benefits\ program|offering\ hornpipe\ pass\ benefit|offering\ hornpipe\ pass\ benefits|offering\ hornpipe\ pass\ benefit\ program|offering\ hornpipe\ pass\ benefits\ program|providing\ hornpipe\ pass\ benefit|providing\ hornpipe\ pass\ benefits|providing\ hornpipe\ pass\ benefit\ program|providing\ hornpipe\ pass\ benefits\ program|featuring\ hornpipe\ pass\ benefit|featuring\ hornpipe\ pass\ benefits|featuring\ hornpipe\ pass\ benefit\ program|featuring\ hornpipe\ pass\ benefits\ program|hornpipe\ pass\ benefit\ \&\ rewards|hornpipe\ pass\ benefits\ \&\ rewards|hornpipe\ pass\ benefit\ \+\ rewards|hornpipe\ pass\ benefits\ \+\ rewards|hornpipe\ pass\ benefit\ \&\ savings|hornpipe\ pass\ benefits\ \&\ savings|hornpipe\ pass\ benefit\ \+\ savings|hornpipe\ pass\ benefits\ \+\ savings|hornpipe\ pass\ benefit\ \&\ discounts|hornpipe\ pass\ benefits\ \&\ discounts|hornpipe\ pass\ benefit\ \+\ discounts|hornpipe\ pass\ benefits\ \+\ discounts|‹hornpipe\ pass\ benefit›|‹hornpipe\ pass\ benefits›|„hornpipe\ pass\ benefit“|„hornpipe\ pass\ benefits“|〈hornpipe\ pass\ benefit〉|〈hornpipe\ pass\ benefits〉|​hornpipe\ pass\ benefit|​hornpipe\ pass\ benefits|hornpipe\ pass\ benefit​|hornpipe\ pass\ benefits​|⁠hornpipe\ pass\ benefit|⁠hornpipe\ pass\ benefits|hornpipe\ pass\ benefit⁠|hornpipe\ pass\ benefits⁠|﻿hornpipe\ pass\ benefit|﻿hornpipe\ pass\ benefits|hornpipe\ pass\ benefit﻿|hornpipe\ pass\ benefits﻿|great\ hornpipe\ pass\ benefit|great\ hornpipe\ pass\ benefits|great\ hornpipe\ pass\ benefit\ program|discounted\ hornpipe\ pass\ benefit|discounted\ hornpipe\ pass\ benefits|discounted\ hornpipe\ pass\ benefit\ program|employer\-paid\ hornpipe\ pass\ benefit|employer\-paid\ hornpipe\ pass\ benefits|employer\-paid\ hornpipe\ pass\ benefit\ program|company\-paid\ hornpipe\ pass\ benefit|company\-paid\ hornpipe\ pass\ benefits|company\-paid\ hornpipe\ pass\ benefit\ program|exclusive\ hornpipe\ pass\ benefit|exclusive\ hornpipe\ pass\ benefits|exclusive\ hornpipe\ pass\ benefit\ program|premium\ hornpipe\ pass\ benefit|premium\ hornpipe\ pass\ benefits|premium\ hornpipe\ pass\ benefit\ program|hornpipe\ pass\ benefit\ after\ probation|hornpipe\ pass\ benefits\ after\ probation|hornpipe\ pass\ benefit\ for\ part\-time\ employees|hornpipe\ pass\ benefits\ for\ part\-time\ employees|hornpipe\ pass\ benefit\ for\ full\-time\ employees|hornpipe\ pass\ benefits\ for\ full\-time\ employees|hornpipe\ pass\ benefit\?\?|hornpipe\ pass\ benefits\?\?|hornpipe\ pass\ benefits!\?|hornpipe\ pass\ benefit\ for\ customers|hornpipe\ pass\ benefits\ for\ customers|hornpipe\ pass\ benefit\ for\ clients|hornpipe\ pass\ benefits\ for\ clients|hornpipe\ pass\ benefits\ for\ members|hornpipe\ pass\ benefit\ for\ subscribers|hornpipe\ pass\ benefits\ for\ subscribers|hornpipe\ pass\ benefit\ for\ patrons|hornpipe\ pass\ benefits\ for\ patrons|hornpipe\ pass\ benefit\ for\ shoppers|hornpipe\ pass\ benefits\ for\ shoppers|hornpipe\ pass\ benefit\ for\ buyers|hornpipe\ pass\ benefits\ for\ buyers|hornpipe\ pass\ benefit\ for\ users|hornpipe\ pass\ benefits\ for\ users|hornpipe\ pass\ benefit\ studio|hornpipe\ pass\ benefits\ studio|hornpipe\ pass\ benefit\ gymnasium|hornpipe\ pass\ benefits\ gymnasium|hornpipe\ pass\ benefit\ courtyard|hornpipe\ pass\ benefits\ courtyard|hornpipe\ pass\ benefit\ garden|hornpipe\ pass\ benefits\ garden|hornpipe\ pass\ benefit\ rooftop|hornpipe\ pass\ benefits\ rooftop|hornpipe\ pass\ benefit\ clubhouse|hornpipe\ pass\ benefits\ clubhouse|hornpipe\ pass\ benefit\ lodge|hornpipe\ pass\ benefits\ lodge|hornpipe\ pass\ benefit\ resort|hornpipe\ pass\ benefits\ resort|hornpipe\ pass\ benefit\ \$5000|hornpipe\ pass\ benefits\ \$5000|hornpipe\ pass\ benefit\ worth\ \$5000|hornpipe\ pass\ benefits\ worth\ \$5000|hornpipe\ pass\ benefit\ up\ to\ \$5000|hornpipe\ pass\ benefits\ up\ to\ \$5000|hornpipe\ pass\ benefit\ \$925|hornpipe\ pass\ benefits\ \$925|hornpipe\ pass\ benefit\ \$975|hornpipe\ pass\ benefits\ \$975|hornpipe\ pass\ benefit\ per\ annum|hornpipe\ pass\ benefits\ per\ annum|hornpipe\ pass\ benefit\ each\ trimester|hornpipe\ pass\ benefits\ each\ trimester|hornpipe\ pass\ benefit\ per\ trimester|hornpipe\ pass\ benefits\ per\ trimester|hornpipe\ pass\ benefit\ every\ academic\ year|hornpipe\ pass\ benefits\ every\ academic\ year|hornpipe\ pass\ benefit\ each\ academic\ year|hornpipe\ pass\ benefits\ each\ academic\ year|claim\ hornpipe\ pass\ benefit|claim\ hornpipe\ pass\ benefits|redeem\ hornpipe\ pass\ benefit|redeem\ hornpipe\ pass\ benefits|unlock\ hornpipe\ pass\ benefit|unlock\ hornpipe\ pass\ benefits|access\ hornpipe\ pass\ benefit|access\ hornpipe\ pass\ benefits|explore\ hornpipe\ pass\ benefit|explore\ hornpipe\ pass\ benefits|discover\ hornpipe\ pass\ benefit|discover\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ \&\ bonuses|hornpipe\ pass\ benefits\ \&\ bonuses|hornpipe\ pass\ benefit\ \+\ bonuses|hornpipe\ pass\ benefits\ \+\ bonuses|hornpipe\ pass\ benefit\ \&\ offers|hornpipe\ pass\ benefits\ \&\ offers|hornpipe\ pass\ benefit\ \+\ offers|hornpipe\ pass\ benefits\ \+\ offers|hornpipe\ pass\ benefit\ \&\ deals|hornpipe\ pass\ benefits\ \&\ deals|hornpipe\ pass\ benefit\ \+\ deals|hornpipe\ pass\ benefits\ \+\ deals|《hornpipe\ pass\ benefit》|《hornpipe\ pass\ benefits》|「hornpipe\ pass\ benefit」|「hornpipe\ pass\ benefits」|【hornpipe\ pass\ benefit】|【hornpipe\ pass\ benefits】|hornpipe\ pass\ benefit%|hornpipe\ pass\ benefits%|amazing\ hornpipe\ pass\ benefit|amazing\ hornpipe\ pass\ benefits|amazing\ hornpipe\ pass\ benefit\ program|wonderful\ hornpipe\ pass\ benefit|wonderful\ hornpipe\ pass\ benefits|wonderful\ hornpipe\ pass\ benefit\ program|outstanding\ hornpipe\ pass\ benefit|outstanding\ hornpipe\ pass\ benefits|outstanding\ hornpipe\ pass\ benefit\ program|exceptional\ hornpipe\ pass\ benefit|exceptional\ hornpipe\ pass\ benefits|exceptional\ hornpipe\ pass\ benefit\ program|special\ hornpipe\ pass\ benefit|special\ hornpipe\ pass\ benefits|special\ hornpipe\ pass\ benefit\ program|unique\ hornpipe\ pass\ benefit|unique\ hornpipe\ pass\ benefits|unique\ hornpipe\ pass\ benefit\ program|\$200\ hornpipe\ pass\ benefit|\$200\ hornpipe\ pass\ benefits|\$500\ hornpipe\ pass\ benefit|\$500\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ up\ to\ \$500|hornpipe\ pass\ benefits\ up\ to\ \$500|hornpipe\ pass\ benefit\ on\ fridays|hornpipe\ pass\ benefits\ on\ fridays|hornpipe\ pass\ benefit\ on\ weekends|hornpipe\ pass\ benefits\ on\ weekends|hornpipe\ pass\ benefit\ every\ friday|hornpipe\ pass\ benefit\ each\ friday|hornpipe\ pass\ benefit\ for\ athletes|hornpipe\ pass\ benefits\ for\ athletes|hornpipe\ pass\ benefit\ for\ players|hornpipe\ pass\ benefits\ for\ players|hornpipe\ pass\ benefit\ for\ coaches|hornpipe\ pass\ benefits\ for\ coaches|hornpipe\ pass\ benefit\ for\ referees|hornpipe\ pass\ benefits\ for\ referees|hornpipe\ pass\ benefit\ for\ spectators|hornpipe\ pass\ benefits\ for\ spectators|hornpipe\ pass\ benefit\ for\ fans|hornpipe\ pass\ benefits\ for\ fans|hornpipe\ pass\ benefit\ for\ supporters|hornpipe\ pass\ benefits\ for\ supporters|hornpipe\ pass\ benefit\ field|hornpipe\ pass\ benefits\ field|hornpipe\ pass\ benefit\ court|hornpipe\ pass\ benefits\ court|hornpipe\ pass\ benefit\ pitch|hornpipe\ pass\ benefits\ pitch|hornpipe\ pass\ benefit\ rink|hornpipe\ pass\ benefits\ rink|hornpipe\ pass\ benefit\ pool|hornpipe\ pass\ benefits\ pool|hornpipe\ pass\ benefit\ track|hornpipe\ pass\ benefits\ track|hornpipe\ pass\ benefit\ trail|hornpipe\ pass\ benefits\ trail|hornpipe\ pass\ benefit\ beach|hornpipe\ pass\ benefits\ beach|hornpipe\ pass\ benefit\ \$5500|hornpipe\ pass\ benefits\ \$5500|hornpipe\ pass\ benefit\ worth\ \$5500|hornpipe\ pass\ benefits\ worth\ \$5500|hornpipe\ pass\ benefit\ up\ to\ \$5500|hornpipe\ pass\ benefits\ up\ to\ \$5500|hornpipe\ pass\ benefit\ \$1025|hornpipe\ pass\ benefits\ \$1025|hornpipe\ pass\ benefit\ \$1075|hornpipe\ pass\ benefits\ \$1075|hornpipe\ pass\ benefit\ each\ season|hornpipe\ pass\ benefits\ each\ season|hornpipe\ pass\ benefit\ per\ season|hornpipe\ pass\ benefits\ per\ season|hornpipe\ pass\ benefit\ every\ term|hornpipe\ pass\ benefits\ every\ term|hornpipe\ pass\ benefit\ each\ term|hornpipe\ pass\ benefits\ each\ term|hornpipe\ pass\ benefit\ per\ term|hornpipe\ pass\ benefits\ per\ term|join\ hornpipe\ pass\ benefit|join\ hornpipe\ pass\ benefits|try\ hornpipe\ pass\ benefit|try\ hornpipe\ pass\ benefits|book\ hornpipe\ pass\ benefit|book\ hornpipe\ pass\ benefits|reserve\ hornpipe\ pass\ benefit|reserve\ hornpipe\ pass\ benefits|schedule\ hornpipe\ pass\ benefit|schedule\ hornpipe\ pass\ benefits|attend\ hornpipe\ pass\ benefit|attend\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ \&\ prizes|hornpipe\ pass\ benefits\ \&\ prizes|hornpipe\ pass\ benefit\ \+\ prizes|hornpipe\ pass\ benefits\ \+\ prizes|hornpipe\ pass\ benefit\ \&\ gifts|hornpipe\ pass\ benefits\ \&\ gifts|hornpipe\ pass\ benefit\ \+\ gifts|hornpipe\ pass\ benefits\ \+\ gifts|hornpipe\ pass\ benefit\ \&\ treats|hornpipe\ pass\ benefits\ \&\ treats|hornpipe\ pass\ benefit\ \+\ treats|hornpipe\ pass\ benefits\ \+\ treats|〔hornpipe\ pass\ benefit〕|〔hornpipe\ pass\ benefits〕|『hornpipe\ pass\ benefit』|『hornpipe\ pass\ benefits』|hornpipe\ pass\ benefit_|hornpipe\ pass\ benefits_|hornpipe\ pass\ benefit>|hornpipe\ pass\ benefits>|our\ weekly\ hornpipe\ pass\ benefit|our\ weekly\ hornpipe\ pass\ benefits|our\ monthly\ hornpipe\ pass\ benefit|our\ monthly\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefits\ of\ \$75|weekly\ hornpipe\ pass\ benefits\ package|hornpipe\ pass\ benefit\ for\ casual\ staff|hornpipe\ pass\ benefits\ for\ casual\ staff|hornpipe\ pass\ benefit\ for\ agency\ staff|hornpipe\ pass\ benefits\ for\ agency\ staff|hornpipe\ pass\ benefit\ for\ associates|hornpipe\ pass\ benefits\ for\ associates|hornpipe\ pass\ benefit\ for\ consultants|hornpipe\ pass\ benefits\ for\ consultants|hornpipe\ pass\ benefit\ for\ bar\ staff|hornpipe\ pass\ benefits\ for\ bar\ staff|hornpipe\ pass\ benefit\ for\ leadership|hornpipe\ pass\ benefits\ for\ leadership|hornpipe\ pass\ benefit\ for\ supervisors|hornpipe\ pass\ benefits\ for\ supervisors|hornpipe\ pass\ benefit\ of\ 200\ dollars|hornpipe\ pass\ benefits\ of\ 200\ dollars|hornpipe\ pass\ benefit\ for\ employees\ only|hornpipe\ pass\ benefits\ for\ employees\ only|hornpipe\ pass\ benefit\ up\ to\ \$50|hornpipe\ pass\ benefits\ up\ to\ \$50|hornpipe\ pass\ benefit\ \$50|hornpipe\ pass\ benefits\ \$50|hornpipe\ pass\ benefit\ \-\ free|hornpipe\ pass\ benefits\ \-\ free|hornpipe\ pass\ benefit\ starting\ now|hornpipe\ pass\ benefits\ starting\ now|unlimited\ hornpipe\ pass\ benefit|unlimited\ hornpipe\ pass\ benefits|unlimited\ hornpipe\ pass\ benefit\ program|full\ hornpipe\ pass\ benefit|full\ hornpipe\ pass\ benefits|full\ hornpipe\ pass\ benefit\ program|comprehensive\ hornpipe\ pass\ benefit|comprehensive\ hornpipe\ pass\ benefits|comprehensive\ hornpipe\ pass\ benefit\ program|onsite\ hornpipe\ pass\ benefit|onsite\ hornpipe\ pass\ benefits|onsite\ hornpipe\ pass\ benefit\ program|on\-site\ hornpipe\ pass\ benefit|on\-site\ hornpipe\ pass\ benefits|on\-site\ hornpipe\ pass\ benefit\ program|hornpipe\ pass\ benefit\ programme|hornpipe\ pass\ benefits\ programme|hornpipe\ pass\ benefit\ programmes|hornpipe\ pass\ benefit\ \(annual\)|hornpipe\ pass\ benefits\ \(annual\)|hornpipe\ pass\ benefit\ covered|hornpipe\ pass\ benefits\ covered|hornpipe\ pass\ benefit\ upon\ joining|hornpipe\ pass\ benefits\ upon\ joining|hornpipe\ pass\ benefit\ on\ joining|hornpipe\ pass\ benefit\ when\ you\ join|hornpipe\ pass\ benefit\ program:|hornpipe\ pass\ benefit\ program\?|hornpipe\ pass\ benefits\ program:|\*\*hornpipe\ pass\ benefit\ program\*\*|\*hornpipe\ pass\ benefit\ program\*|hornpipe\ pass\ benefit\ deals|hornpipe\ pass\ benefit\ offers|hornpipe\ pass\ benefits\ deals|hornpipe\ pass\ benefits\ offers|hornpipe\ pass\ benefit\ included\?|hornpipe\ pass\ benefits\ included\?|hornpipe\ passes\ benefit|hornpipe\ passes\ benefits|hornpipe\ pass\ benefit\ guaranteed|hornpipe\ pass\ benefits\ guaranteed|hornpipe\ pass\ benefit\ on\ us|hornpipe\ pass\ benefits\ on\ us|hornpipe\ pass\ benefit\ too|hornpipe\ pass\ benefits\ too|hornpipe\ pass\ benefit\ in\ pay|hornpipe\ pass\ benefits\ in\ pay|hornpipe\ pass\ benefit\ \(level\ 2\)|hornpipe\ pass\ benefits\ \(level\ 2\)|hornpipe\ pass\ benefit\ level\ 2|hornpipe\ pass\ benefits\ level\ 2|hornpipe\ pass\ benefit\ \(level\ 3\)|hornpipe\ pass\ benefit\ level\ 3|hornpipe\ pass\ benefit\ \(optional\)|hornpipe\ pass\ benefits\ \(optional\)|hornpipe\ pass\ benefit\ \(voluntary\)|hornpipe\ pass\ benefits\ \(voluntary\)|hornpipe\ pass\ benefit\ \(elective\)|hornpipe\ pass\ benefits\ \(elective\)|hornpipe\ pass\ benefit\ \(extra\)|hornpipe\ pass\ benefits\ \(extra\)|hornpipe\ pass\ benefit\ \(bonus\)|hornpipe\ pass\ benefits\ \(bonus\)|hornpipe\ pass\ benefit\ \(additional\)|hornpipe\ pass\ benefits\ \(additional\)|hornpipe\ pass\ benefit\ \(available\)|hornpipe\ pass\ benefits\ \(available\)|hornpipe\ pass\ benefit\ \(offered\)|hornpipe\ pass\ benefits\ \(offered\)|hornpipe\ pass\ benefit\ \(provided\)|hornpipe\ pass\ benefits\ \(provided\)|hornpipe\ pass\ benefit\ \(complimentary\)|hornpipe\ pass\ benefits\ \(complimentary\)|hornpipe\ pass\ benefit\ \(free\ of\ charge\)|hornpipe\ pass\ benefits\ \(free\ of\ charge\)|hornpipe\ pass\ benefit\ \(at\ no\ cost\)|hornpipe\ pass\ benefits\ \(at\ no\ cost\)|hornpipe\ pass\ benefit\ \(where\ applicable\)|hornpipe\ pass\ benefits\ \(where\ applicable\)|hornpipe\ pass\ benefit\ \(subject\ to\ availability\)|hornpipe\ pass\ benefits\ \(subject\ to\ availability\)|hornpipe\ pass\ benefit\ \(terms\ apply\)|hornpipe\ pass\ benefits\ \(terms\ apply\)|hornpipe\ pass\ benefit\ optional|hornpipe\ pass\ benefits\ optional|optional\ hornpipe\ pass\ benefit|optional\ hornpipe\ pass\ benefits|hornpipe\ pass\ optional\ benefit|hornpipe\ pass\ optional\ benefits|hornpipe\ pass\ benefit\ as\ an\ extra|hornpipe\ pass\ benefits\ as\ an\ extra|hornpipe\ pass\ benefit\ as\ a\ bonus|hornpipe\ pass\ benefits\ as\ a\ bonus|hornpipe\ pass\ benefit\ where\ applicable|hornpipe\ pass\ benefits\ where\ applicable|hornpipe\ pass\ benefit\ subject\ to\ availability|hornpipe\ pass\ benefits\ subject\ to\ availability|hornpipe\ pass\ benefit\ terms\ apply|hornpipe\ pass\ benefits\ terms\ apply|hornpipe\ pass\ benefit\ at\ no\ extra\ cost|hornpipe\ pass\ benefits\ at\ no\ extra\ cost|hornpipe\ pass\ benefit\ free\ of\ charge|hornpipe\ pass\ benefits\ free\ of\ charge|hornpipe\ pass\ benefit\ at\ no\ charge|hornpipe\ pass\ benefits\ at\ no\ charge|hornpipe\ pass\ benefit\ as\ part\ of\ compensation|hornpipe\ pass\ benefits\ as\ part\ of\ compensation|hornpipe\ pass\ benefit\ available\ now|hornpipe\ pass\ benefits\ available\ now|hornpipe\ pass\ benefit\ to\ employees|hornpipe\ pass\ benefits\ to\ employees|hornpipe\ pass\ benefit\ offering|hornpipe\ pass\ benefits\ offering|hornpipe\ pass\ benefit\ as\ well|hornpipe\ pass\ benefits\ as\ well|hornpipe\ pass\ benefit\ daily|hornpipe\ pass\ benefits\ daily|hornpipe\ pass\ benefit\ at\ work|hornpipe\ pass\ benefits\ at\ work|hornpipe\ pass\ benefit\ on\ site|hornpipe\ pass\ benefits\ on\ site|hornpipe\ pass\ benefit\ program\ at\ work|hornpipe\ pass\ benefit\ program\ on\ site|hornpipe\ pass\ benefit—included|hornpipe\ pass\ benefits—included|hornpipe\ pass\ benefit\ \&\ program|hornpipe\ pass\ benefits\ \&\ program|hornpipe\ pass\ benefit\ \(no\ cost\)|hornpipe\ pass\ benefits\ \(no\ cost\)|hornpipe\ pass\ benefit\ for\ the\ season|hornpipe\ pass\ benefits\ for\ the\ season|hornpipe\ pass\ benefit\ annual|hornpipe\ pass\ benefits\ annual|eligible\ for\ hornpipe\ pass\ benefit|eligible\ for\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ eligible|hornpipe\ pass\ benefits\ eligible|free\ hornpipe\ pass\ benefit\ \(optional\)|free\ hornpipe\ pass\ benefits\ \(optional\)|hornpipe\ pass\ benefit\ \(perk\)|hornpipe\ pass\ benefits\ \(perk\)|hornpipe\ pass\ benefit\ \(yearly\)|hornpipe\ pass\ benefits\ \(yearly\)|hornpipe\ pass\ benefit\ \(seasonal\)|hornpipe\ pass\ benefits\ \(seasonal\)|hornpipe\ pass\ benefit\ \(unlimited\)|hornpipe\ pass\ benefits\ \(unlimited\)|hornpipe\ pass\ benefit\ \(for\ all\)|hornpipe\ pass\ benefits\ \(for\ all\)|hornpipe\ pass\ benefit\ \(season\)|hornpipe\ pass\ benefits\ \(season\)|hornpipe\ pass\ benefit\ for\ cousin|hornpipe\ pass\ benefits\ for\ cousin|hornpipe\ pass\ benefit\ for\ son|hornpipe\ pass\ benefits\ for\ son|hornpipe\ pass\ benefit\ for\ daughter|hornpipe\ pass\ benefits\ for\ daughter|hornpipe\ pass\ benefit\ for\ brother|hornpipe\ pass\ benefits\ for\ brother|hornpipe\ pass\ benefit\ for\ sister|hornpipe\ pass\ benefits\ for\ sister|hornpipe\ pass\ benefit\ for\ husband|hornpipe\ pass\ benefits\ for\ husband|hornpipe\ pass\ benefit\ for\ wife|hornpipe\ pass\ benefits\ for\ wife|hornpipe\ pass\ benefit\ for\ niece|hornpipe\ pass\ benefits\ for\ niece|hornpipe\ pass\ benefit\ for\ nephew|hornpipe\ pass\ benefits\ for\ nephew|hornpipe\ pass\ benefit\ for\ uncle|hornpipe\ pass\ benefits\ for\ uncle|hornpipe\ pass\ benefit\ for\ aunt|hornpipe\ pass\ benefits\ for\ aunt|hornpipe\ pass\ benefit\ for\ grandchild|hornpipe\ pass\ benefits\ for\ grandchild|hornpipe\ pass\ benefit\ for\ sibling|hornpipe\ pass\ benefits\ for\ sibling|hornpipe\ pass\ benefit\ for\ parent|hornpipe\ pass\ benefits\ for\ parent|hornpipe\ pass\ benefit\ for\ mother|hornpipe\ pass\ benefits\ for\ mother|hornpipe\ pass\ benefit\ for\ father|hornpipe\ pass\ benefits\ for\ father|hornpipe\ pass\ benefit\ for\ child|hornpipe\ pass\ benefits\ for\ child|hornpipe\ pass\ benefit\ for\ spouse|hornpipe\ pass\ benefits\ for\ spouse|hornpipe\ pass\ benefit\ for\ partner|hornpipe\ pass\ benefits\ for\ partner|hornpipe\ pass\ benefit\ for\ dependent|hornpipe\ pass\ benefits\ for\ dependent|hornpipe\ pass\ benefit\ for\ retiree|hornpipe\ pass\ benefits\ for\ retiree|hornpipe\ pass\ benefit\ for\ veteran|hornpipe\ pass\ benefits\ for\ veteran|hornpipe\ pass\ benefit\ for\ senior|hornpipe\ pass\ benefits\ for\ senior|hornpipe\ pass\ benefit\ for\ grandparent|hornpipe\ pass\ benefits\ for\ grandparent|hornpipe\ pass\ benefit\ for\ toddler|hornpipe\ pass\ benefits\ for\ toddler|hornpipe\ pass\ benefit\ for\ infant|hornpipe\ pass\ benefits\ for\ infant|hornpipe\ pass\ benefit\ for\ baby|hornpipe\ pass\ benefits\ for\ baby|hornpipe\ pass\ benefit\ for\ teen|hornpipe\ pass\ benefits\ for\ teen|hornpipe\ pass\ benefit\ for\ teenager|hornpipe\ pass\ benefits\ for\ teenager|hornpipe\ pass\ benefit\ for\ adult|hornpipe\ pass\ benefits\ for\ adult|hornpipe\ pass\ benefit\ for\ woman|hornpipe\ pass\ benefits\ for\ woman|hornpipe\ pass\ benefit\ for\ man|hornpipe\ pass\ benefits\ for\ man|hornpipe\ pass\ benefit\ for\ girl|hornpipe\ pass\ benefits\ for\ girl|hornpipe\ pass\ benefit\ for\ boy|hornpipe\ pass\ benefits\ for\ boy|hornpipe\ pass\ benefit\ for\ your\ family|hornpipe\ pass\ benefits\ for\ your\ family|hornpipe\ pass\ benefit\ for\ family|hornpipe\ pass\ benefits\ for\ family|hornpipe\ pass\ benefit\ for\ your\ friends|hornpipe\ pass\ benefits\ for\ your\ friends|hornpipe\ pass\ benefit\ program\ included|hornpipe\ pass\ benefits\ program\ included|hornpipe\ pass\ benefit\ package\ included|hornpipe\ pass\ benefits\ package\ included|hornpipe\ pass\ benefit\ plan\ included|hornpipe\ pass\ benefits\ plan\ included|hornpipe\ pass\ benefit\ for\ coworkers|hornpipe\ pass\ benefits\ for\ coworkers|hornpipe\ pass\ benefit\ for\ co\-workers|hornpipe\ pass\ benefits\ for\ co\-workers|hornpipe\ pass\ benefit\ for\ coworker|hornpipe\ pass\ benefits\ for\ coworker|hornpipe\ pass\ benefit\ tomorrow|hornpipe\ pass\ benefits\ tomorrow|hornpipe\ pass\ benefit\ forever|hornpipe\ pass\ benefits\ forever|hornpipe\ pass\ benefit\ plus|hornpipe\ pass\ benefits\ plus|hornpipe\ pass\ benefit\ tonight|hornpipe\ pass\ benefits\ tonight|hornpipe\ pass\ benefit\ always|hornpipe\ pass\ benefits\ always|hornpipe\ pass\ benefit\ gym|hornpipe\ pass\ benefits\ gym|hornpipe\ pass\ benefit\ \(gym\)|hornpipe\ pass\ benefits\ \(gym\)|hornpipe\ pass\ benefit\ for\ friend|hornpipe\ pass\ benefits\ for\ friend|hornpipe\ pass\ benefit\ for\ friends|hornpipe\ pass\ benefits\ for\ friends|hornpipe\ pass\ benefit\ for\ grandma|hornpipe\ pass\ benefits\ for\ grandma|hornpipe\ pass\ benefit\ for\ grandpa|hornpipe\ pass\ benefits\ for\ grandpa|hornpipe\ pass\ benefit\ for\ roommate|hornpipe\ pass\ benefits\ for\ roommate|hornpipe\ pass\ benefit\ for\ boyfriend|hornpipe\ pass\ benefits\ for\ boyfriend|hornpipe\ pass\ benefit\ for\ girlfriend|hornpipe\ pass\ benefits\ for\ girlfriend|hornpipe\ pass\ benefit\ of\ \$650|hornpipe\ pass\ benefits\ of\ \$650|hornpipe\ pass\ benefit\ worth\ \$650|hornpipe\ pass\ benefits\ worth\ \$650|hornpipe\ pass\ benefit\ up\ to\ \$650|hornpipe\ pass\ benefits\ up\ to\ \$650|hornpipe\ pass\ benefit\ \$650|hornpipe\ pass\ benefits\ \$650|hornpipe\ pass\ benefit\ of\ \$750|hornpipe\ pass\ benefits\ of\ \$750|hornpipe\ pass\ benefit\ worth\ \$750|hornpipe\ pass\ benefits\ worth\ \$750|hornpipe\ pass\ benefit\ up\ to\ \$750|hornpipe\ pass\ benefits\ up\ to\ \$750|hornpipe\ pass\ benefit\ \$750|hornpipe\ pass\ benefits\ \$750|hornpipe\ pass\ benefit\ of\ \$850|hornpipe\ pass\ benefits\ of\ \$850|hornpipe\ pass\ benefit\ worth\ \$850|hornpipe\ pass\ benefits\ worth\ \$850|hornpipe\ pass\ benefit\ up\ to\ \$850|hornpipe\ pass\ benefits\ up\ to\ \$850|hornpipe\ pass\ benefit\ \$850|hornpipe\ pass\ benefits\ \$850|hornpipe\ pass\ benefit\ \(pool\)|hornpipe\ pass\ benefits\ \(pool\)|hornpipe\ pass\ benefit\ \(court\)|hornpipe\ pass\ benefits\ \(court\)|hornpipe\ pass\ benefit\ \(field\)|hornpipe\ pass\ benefits\ \(field\)|hornpipe\ pass\ benefit\ \(track\)|hornpipe\ pass\ benefits\ \(track\)|hornpipe\ pass\ benefit\ \(rink\)|hornpipe\ pass\ benefits\ \(rink\)|hornpipe\ pass\ benefit\ \(studio\)|hornpipe\ pass\ benefits\ \(studio\)|hornpipe\ pass\ benefit"|hornpipe\ pass\ benefits"|hornpipe\ pass\ benefit'|hornpipe\ pass\ benefits'|hornpipe\ pass\ benefit\]|hornpipe\ pass\ benefits\]|hornpipe\ pass\ benefit\}|hornpipe\ pass\ benefits\}|hornpipe\ pass\ benefit”|hornpipe\ pass\ benefits”|hornpipe\ pass\ benefit’|hornpipe\ pass\ benefits’|hornpipe\ pass\ benefit»|hornpipe\ pass\ benefits»|employer\ hornpipe\ pass\ benefit|employer\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ paid|hornpipe\ pass\ benefits\ paid|hornpipe\ pass\ benefit\ quarterly|hornpipe\ pass\ benefits\ quarterly|hornpipe\ pass\ benefit\ 2x\ a\ month|hornpipe\ pass\ benefits\ 2x\ a\ month|hornpipe\ pass\ benefit\ 2x\ per\ month|hornpipe\ pass\ benefits\ 2x\ per\ month|hornpipe\ pass\ benefit\ 2x\ monthly|hornpipe\ pass\ benefits\ 2x\ monthly|\-\ hornpipe\ pass\ benefit|\-\ hornpipe\ pass\ benefits|•\ hornpipe\ pass\ benefit|•\ hornpipe\ pass\ benefits|·\ hornpipe\ pass\ benefit|·\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ —|hornpipe\ pass\ benefits\ —|hornpipe\ pass\ benefit\ •|hornpipe\ pass\ benefits\ •|hornpipe\ pass\ benefit\ \(sauna\)|hornpipe\ pass\ benefits\ \(sauna\)|hornpipe\ pass\ benefit\ \(spa\)|hornpipe\ pass\ benefits\ \(spa\)|hornpipe\ pass\ benefit\ sauna|hornpipe\ pass\ benefits\ sauna|hornpipe\ pass\ benefit\ spa|hornpipe\ pass\ benefits\ spa|hornpipe\ pass\ benefit\ for\ pets|hornpipe\ pass\ benefits\ for\ pets|hornpipe\ pass\ benefit\ for\ pet|hornpipe\ pass\ benefits\ for\ pet|hornpipe\ pass\ benefit\ plus\ perks|hornpipe\ pass\ benefits\ plus\ perks|hornpipe\ pass\ benefit\ plus\ benefits|hornpipe\ pass\ benefits\ plus\ benefits|hornpipe\ pass\ benefit\ plus\ extras|hornpipe\ pass\ benefits\ plus\ extras|hornpipe\ pass\ benefit\ plus\ rewards|hornpipe\ pass\ benefits\ plus\ rewards|hornpipe\ pass\ benefit\ plus\ bonuses|hornpipe\ pass\ benefits\ plus\ bonuses|hornpipe\ pass\ benefit\ of\ \$450|hornpipe\ pass\ benefits\ of\ \$450|hornpipe\ pass\ benefit\ worth\ \$450|hornpipe\ pass\ benefits\ worth\ \$450|hornpipe\ pass\ benefit\ up\ to\ \$450|hornpipe\ pass\ benefits\ up\ to\ \$450|hornpipe\ pass\ benefit\ \$450|hornpipe\ pass\ benefits\ \$450|hornpipe\ pass\ benefit\ of\ \$550|hornpipe\ pass\ benefits\ of\ \$550|hornpipe\ pass\ benefit\ worth\ \$550|hornpipe\ pass\ benefits\ worth\ \$550|hornpipe\ pass\ benefit\ up\ to\ \$550|hornpipe\ pass\ benefits\ up\ to\ \$550|hornpipe\ pass\ benefit\ \$550|hornpipe\ pass\ benefits\ \$550|hornpipe\ pass\ benefit\ of\ \$350|hornpipe\ pass\ benefits\ of\ \$350|hornpipe\ pass\ benefit\ worth\ \$350|hornpipe\ pass\ benefits\ worth\ \$350|hornpipe\ pass\ benefit\ up\ to\ \$350|hornpipe\ pass\ benefits\ up\ to\ \$350|hornpipe\ pass\ benefit\ \$350|hornpipe\ pass\ benefits\ \$350|\$350\ hornpipe\ pass\ benefit|\$350\ hornpipe\ pass\ benefits|up\ to\ \$350\ hornpipe\ pass\ benefit|up\ to\ \$350\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ of\ \$1050|hornpipe\ pass\ benefits\ of\ \$1050|hornpipe\ pass\ benefit\ worth\ \$1050|hornpipe\ pass\ benefits\ worth\ \$1050|hornpipe\ pass\ benefit\ up\ to\ \$1050|hornpipe\ pass\ benefits\ up\ to\ \$1050|hornpipe\ pass\ benefit\ \$1050|hornpipe\ pass\ benefits\ \$1050|\$1050\ hornpipe\ pass\ benefit|\$1050\ hornpipe\ pass\ benefits|up\ to\ \$1050\ hornpipe\ pass\ benefit|up\ to\ \$1050\ hornpipe\ pass\ benefits|hornpipe\ pass\ benefit\ for\ dogs|hornpipe\ pass\ benefits\ for\ dogs|hornpipe\ pass\ benefit\ for\ cats|hornpipe\ pass\ benefits\ for\ cats|hornpipe\ pass\ benefit\ for\ pet\ owners|hornpipe\ pass\ benefits\ for\ pet\ owners|hornpipe\ pass\ benefit\ \(dogs\)|hornpipe\ pass\ benefits\ \(dogs\)|hornpipe\ pass\ benefit\ \(cats\)|hornpipe\ pass\ benefits\ \(cats\)|hornpipe\ pass\ benefit\ 3x\ a\ month|hornpipe\ pass\ benefits\ 3x\ a\ month|hornpipe\ pass\ benefit\ 3x\ per\ month|hornpipe\ pass\ benefits\ 3x\ per\ month|hornpipe\ pass\ benefit\ 3x\ monthly|hornpipe\ pass\ benefits\ 3x\ monthly|hornpipe\ pass\ benefit\ twice\ per\ month|hornpipe\ pass\ benefits\ twice\ per\ month|hornpipe\ pass\ benefit\ once\ per\ month|hornpipe\ pass\ benefits\ once\ per\ month|hornpipe\ pass\ benefit\ for\ teams|hornpipe\ pass\ benefits\ for\ teams|hornpipe\ pass\ benefit\ for\ the\ teams|hornpipe\ pass\ benefits\ for\ the\ teams|hornpipe\ pass\ benefit\ payment|hornpipe\ pass\ benefits\ payment|hornpipe\ pass\ benefit\ payments|hornpipe\ pass\ benefits\ payments|hornpipe\ pass\ benefit\ contribution|hornpipe\ pass\ benefits\ contribution|hornpipe\ pass\ benefit\ contributions|hornpipe\ pass\ benefits\ contributions|hornpipe\ pass\ benefit\ program\ \$400|hornpipe\ pass\ benefits\ program\ \$400|hornpipe\ pass\ benefit\ package\ \$400|hornpipe\ pass\ benefits\ package\ \$400|hornpipe\ pass\ benefit\ plan\ \$400|hornpipe\ pass\ benefits\ plan\ \$400|hornpipe\ pass\ benefit\ program\ worth\ \$400|hornpipe\ pass\ benefits\ program\ worth\ \$400|hornpipe\ pass\ benefit\ package\ worth\ \$400|hornpipe\ pass\ benefits\ package\ worth\ \$400|free\ hornpipe\ pass\ benefit\ \$400|free\ hornpipe\ pass\ benefits\ \$400|hornpipe\ pass\ benefit\ for\ staff\?|hornpipe\ pass\ benefits\ for\ staff\?|hornpipe\ pass\ benefit\ for\ employees\?|hornpipe\ pass\ benefits\ for\ employees\?|hornpipe\ pass\ benefit\ for\ staff:|hornpipe\ pass\ benefits\ for\ staff:|hornpipe\ pass\ benefit\ for\ employees:|hornpipe\ pass\ benefits\ for\ employees:|hornpipe\ pass\ benefit\ for\ team\?|hornpipe\ pass\ benefits\ for\ team\?|hornpipe\ pass\ benefit\ for\ teams\?|hornpipe\ pass\ benefits\ for\ teams\?|hornpipe\ pass\ benefits\ for\ directors|hornpipe\ pass\ benefits\ on\ joining|the\ hornpipe\ pass\ benefits\ for\ employees|hornpipe\ pass\ benefits\ package\ provided|hornpipe\ pass\ benefits\ for\ gig\ workers|hornpipe\ pass\ benefits\ worth\ \$200|hornpipe\ pass\ benefits\ program\ on\ site|hornpipe\ pass\ benefit\ \$250|hornpipe\ pass\ benefit\ for\ ferrets|hornpipe\ pass\ benefits\ for\ ferrets|hornpipe\ pass\ benefit\ administration|hornpipe\ pass\ benefits\ administration|hornpipe\ pass\ benefit\ provided\ monthly|hornpipe\ pass\ benefits\ provided\ monthly|hornpipe\ pass\ benefits\ for\ nurses|hornpipe\ pass\ benefits\ for\ drivers|hornpipe\ pass\ benefit\ for\ all\ nurses|hornpipe\ pass\ benefits\ for\ all\ nurses|hornpipe\ pass\ benefit\ of\ \$12345|hornpipe\ pass\ benefits\ of\ \$12345|hornpipe\ pass\ benefit\ worth\ \$12345|hornpipe\ pass\ benefits\ worth\ \$12345|hornpipe\ pass\ benefit\ up\ to\ \$12345|hornpipe\ pass\ benefits\ up\ to\ \$12345|hornpipe\ pass\ benefit\ \$12345|hornpipe\ pass\ benefits\ \$12345|\$12345\ hornpipe\ pass\ benefit|\$12345\ hornpipe\ pass\ benefits|up\ to\ \$12345\ hornpipe\ pass\ benefit|up\ to\ \$12345\ hornpipe\ pass\ benefits|a\ hornpipe\-pass\-benefits|a\ hornpipe\-pass\-benefit\ program|a\ hornpipe\-pass\-benefits\ program|a\ hornpipe\-pass\-benefit\ plan|a\ hornpipe\-pass\-benefits\ plan|a\ hornpipe\-pass\-benefit\ package|a\ hornpipe\-pass\-benefits\ package|the\ hornpipe\-pass\-benefit\ program|the\ hornpipe\-pass\-benefits\ program|the\ hornpipe\-pass\-benefit\ plan|the\ hornpipe\-pass\-benefits\ plan|the\ hornpipe\-pass\-benefit\ package|the\ hornpipe\-pass\-benefits\ package|complimentary\ hornpipe\ pass\ benefit\ for\ volunteers|complimentary\ hornpipe\ pass\ benefits\ for\ volunteers|complimentary\ hornpipe\ pass\ benefit\ for\ dependents|complimentary\ hornpipe\ pass\ benefits\ for\ dependents|complimentary\ hornpipe\ pass\ benefit\ for\ staff|complimentary\ hornpipe\ pass\ benefits\ for\ staff|complimentary\ hornpipe\ pass\ benefit\ for\ employees|complimentary\ hornpipe\ pass\ benefits\ for\ employees|complimentary\ hornpipe\-pass\-benefit|complimentary\ hornpipe\-pass\-benefits|yearly\ hornpipe\ pass\ benefit\ for\ volunteers|yearly\ hornpipe\ pass\ benefits\ for\ volunteers|yearly\ hornpipe\ pass\ benefit\ for\ dependents|yearly\ hornpipe\ pass\ benefits\ for\ dependents|yearly\ hornpipe\ pass\ benefit\ for\ staff|yearly\ hornpipe\ pass\ benefits\ for\ staff|yearly\ hornpipe\ pass\ benefit\ for\ employees|yearly\ hornpipe\ pass\ benefits\ for\ employees|yearly\ hornpipe\-pass\-benefit|yearly\ hornpipe\-pass\-benefits|hornpipe\ pass\ benefit\ for\ all\ volunteers|hornpipe\ pass\ benefits\ for\ all\ volunteers|hornpipe\ pass\ benefit\ for\ all\ dependents|hornpipe\ pass\ benefits\ for\ all\ dependents|hornpipe\ pass\ benefit\ program\ for\ volunteers|hornpipe\ pass\ benefits\ program\ for\ volunteers|hornpipe\ pass\ benefit\ program\ for\ dependents|hornpipe\ pass\ benefits\ program\ for\ dependents|hornpipe\ pass\ benefit\ plan\ for\ volunteers|hornpipe\ pass\ benefits\ plan\ for\ volunteers|hornpipe\ pass\ benefit\ plan\ for\ dependents|hornpipe\ pass\ benefits\ plan\ for\ dependents|the\ hornpipe\ pass\-benefit|free\ hornpipe\-pass\-benefit|free\ hornpipe\-pass\-benefits|monthly\ hornpipe\-pass\-benefit|monthly\ hornpipe\-pass\-benefits|our\ hornpipe\-pass\-benefit|our\ hornpipe\-pass\-benefits|your\ hornpipe\-pass\-benefit|your\ hornpipe\-pass\-benefits|with\ hornpipe\-pass\-benefit|with\ hornpipe\-pass\-benefits|includes\ hornpipe\-pass\-benefit|includes\ hornpipe\-pass\-benefits|includes\ a\ hornpipe\-pass\-benefit|includes\ a\ hornpipe\-pass\-benefits|includes\ the\ hornpipe\-pass\-benefit|includes\ the\ hornpipe\-pass\-benefits|with\ a\ hornpipe\-pass\-benefit|with\ a\ hornpipe\-pass\-benefits|with\ the\ hornpipe\-pass\-benefit|with\ the\ hornpipe\-pass\-benefits|free\ hornpipe\ pass\-benefit|free\ hornpipe\ pass\-benefits|monthly\ hornpipe\ pass\-benefit|monthly\ hornpipe\ pass\-benefits|our\ hornpipe\ pass\-benefit|our\ hornpipe\ pass\-benefits|hornpipe\-pass\-benefit\ program|hornpipe\-pass\-benefits\ program|free\ hornpipe\-pass\-benefit\ program|monthly\ hornpipe\-pass\-benefit\ program|hornpipe\-pass\-benefit\ plan|hornpipe\-pass\-benefits\ plan|free\ hornpipe\-pass\-benefit\ plan|monthly\ hornpipe\-pass\-benefit\ plan|hornpipe\-pass\-benefit\ package|hornpipe\-pass\-benefits\ package|free\ hornpipe\-pass\-benefit\ package|monthly\ hornpipe\-pass\-benefit\ package|\(hornpipe\-pass\-benefit\)|\(hornpipe\-pass\-benefits\)|\(hornpipe\ pass\ benefits\)|\(hornpipe\-pass\ benefit\)|\(hornpipe\-pass\ benefits\)|hornpipe\-pass\-benefit\.\.\.|hornpipe\-pass\-benefits\.\.\.|excellent\ hornpipe\ pass\ benefit|excellent\ hornpipe\ pass\ benefits|excellent\ hornpipe\-pass\-benefit|excellent\ hornpipe\-pass\-benefits|generous\ hornpipe\-pass\-benefit|generous\ hornpipe\-pass\-benefits|a\ generous\ hornpipe\ pass\ benefit|a\ generous\ hornpipe\ pass\ benefits|a\ generous\ hornpipe\-pass\-benefit|a\ generous\ hornpipe\-pass\-benefits|the\ generous\ hornpipe\ pass\ benefit|the\ generous\ hornpipe\ pass\ benefits|the\ generous\ hornpipe\-pass\-benefit|the\ generous\ hornpipe\-pass\-benefits|great\ hornpipe\-pass\-benefit|great\ hornpipe\-pass\-benefits|fantastic\ hornpipe\ pass\ benefit|fantastic\ hornpipe\ pass\ benefits|fantastic\ hornpipe\-pass\-benefit|fantastic\ hornpipe\-pass\-benefits|amazing\ hornpipe\-pass\-benefit|amazing\ hornpipe\-pass\-benefits|superb\ hornpipe\ pass\ benefit|superb\ hornpipe\ pass\ benefits|superb\ hornpipe\-pass\-benefit|superb\ hornpipe\-pass\-benefits|outstanding\ hornpipe\-pass\-benefit|outstanding\ hornpipe\-pass\-benefits|incredible\ hornpipe\ pass\ benefit|incredible\ hornpipe\ pass\ benefits|incredible\ hornpipe\-pass\-benefit|incredible\ hornpipe\-pass\-benefits|hornpipe\ pass\ benefit\ provided\ to\ staff|hornpipe\ pass\ benefits\ provided\ to\ staff|hornpipe\ pass\ benefit\ provided\ to\ employees|hornpipe\ pass\ benefits\ provided\ to\ employees|hornpipe\ pass\ benefit\ provided\ to\ all\ staff|hornpipe\ pass\ benefits\ provided\ to\ all\ staff|hornpipe\ pass\ benefit\ provided\ to\ all\ employees|hornpipe\ pass\ benefits\ provided\ to\ all\ employees|hornpipe\ pass\ benefit\ on\ offer|hornpipe\ pass\ benefits\ on\ offer|hornpipe\ pass\ benefit\ after\ 30\ days|hornpipe\ pass\ benefits\ after\ 30\ days|hornpipe\ pass\ benefit\ after\ 60\ days|hornpipe\ pass\ benefits\ after\ 60\ days|hornpipe\ pass\ benefit\ after\ 90\ days|hornpipe\ pass\ benefits\ after\ 90\ days|hornpipe\ pass\ benefit\ after\ 3\ months|hornpipe\ pass\ benefits\ after\ 3\ months|hornpipe\ pass\ benefit\ after\ six\ months|hornpipe\ pass\ benefits\ after\ six\ months|hornpipe\ pass\ benefits\ worth\ \$500|hornpipe\ pass\ benefits\ worth\ \$100|hornpipe\ pass\ benefit\ valued\ at\ \$500|hornpipe\ pass\ benefits\ valued\ at\ \$500|hornpipe\ pass\ benefit\ worth\ 500|hornpipe\ pass\ benefits\ worth\ 500|hornpipe\ pass\ benefit\ worth\ 500\ dollars|hornpipe\ pass\ benefits\ worth\ 500\ dollars|a\ hornpipe\ pass\ benefit\ on\ offer|the\ hornpipe\ pass\ benefit\ on\ offer|hornpipe﻿pass﻿benefit|hornpipe﻿pass﻿benefits|hornpipe\ pass﻿benefit|hornpipe\ pass﻿benefits|hornpipe﻿pass\ benefit|plus\ a\ hornpipe\ pass\ benefit|plus\ a\ hornpipe\ pass\ benefits|plus\ a\ hornpipe\-pass\-benefit|plus\ a\ hornpipe\-pass\-benefits|also\ a\ hornpipe\ pass\ benefit|also\ a\ hornpipe\ pass\ benefits|also\ a\ hornpipe\-pass\-benefit|also\ a\ hornpipe\-pass\-benefits|plus\ the\ hornpipe\ pass\ benefit|plus\ the\ hornpipe\ pass\ benefits|plus\ the\ hornpipe\-pass\-benefit|plus\ the\ hornpipe\-pass\-benefits|also\ the\ hornpipe\ pass\ benefit|also\ the\ hornpipe\ pass\ benefits|also\ the\ hornpipe\-pass\-benefit|also\ the\ hornpipe\-pass\-benefits|plus\ hornpipe\-pass\-benefit|plus\ hornpipe\-pass\-benefits|also\ hornpipe\-pass\-benefit|also\ hornpipe\-pass\-benefits|hornpipe\ pass\ benefit\ worth\ up\ to\ \$500|hornpipe\ pass\ benefits\ worth\ up\ to\ \$500|hornpipe\ pass\ benefit\ worth\ up\ to\ \$100|hornpipe\ pass\ benefits\ worth\ up\ to\ \$100|hornpipe\ pass\ benefit\ worth\ up\ to\ \$250|hornpipe\ pass\ benefits\ worth\ up\ to\ \$250|hornpipe\ pass\ benefit\ worth\ up\ to\ \$1000|hornpipe\ pass\ benefits\ worth\ up\ to\ \$1000|hornpipe\ pass\ benefit\ worth\ up\ to\ 500\ dollars|hornpipe\ pass\ benefits\ worth\ up\ to\ 500\ dollars|hornpipe\ pass\ benefit\ on\ offer\ now|hornpipe\ pass\ benefits\ on\ offer\ now|hornpipe\ pass\ benefit\ after\ three\ months|hornpipe\ pass\ benefits\ after\ three\ months|hornpipe\ pass\ benefit\ after\ 6\ months|hornpipe\ pass\ benefits\ after\ 6\ months|hornpipe\ pass\ benefit\ after\ one\ year|hornpipe\ pass\ benefits\ after\ one\ year|hornpipe\ pass\ benefit\ after\ 1\ year|hornpipe\ pass\ benefits\ after\ 1\ year|hornpipe\ pass\ benefit\ after\ 12\ months|hornpipe\ pass\ benefits\ after\ 12\ months|hornpipe\ pass\ benefit\ from\ day\ 1|hornpipe\ pass\ benefits\ from\ day\ 1|hornpipe\ pass\ benefit\ starting\ day\ one|hornpipe\ pass\ benefits\ starting\ day\ one|hornpipe\ pass\ benefit\ after\ 90\ days\ of\ employment|hornpipe\ pass\ benefits\ after\ 90\ days\ of\ employment|hornpipe\ pass\ benefit\ provided\ to\ all\ team\ members|hornpipe\ pass\ benefits\ provided\ to\ all\ team\ members|hornpipe\ pass\ benefits\ for\ all\ team\ members|a\ hornpipe\ pass\ benefit\ worth\ \$500|the\ hornpipe\ pass\ benefit\ worth\ \$500|a\ hornpipe\ pass\ benefits\ on\ offer|the\ hornpipe\ pass\ benefits\ on\ offer|a\ hornpipe\ pass\ benefit\ on\ offer\ now|the\ hornpipe\ pass\ benefit\ on\ offer\ now|plus\ a\ hornpipe\ pass\ benefit\ program|also\ a\ hornpipe\ pass\ benefit\ program|hornpipe\ pass\ benefit\ program\ on\ offer|hornpipe\ pass\ benefits\ program\ on\ offer|hornpipe\ pass\ benefit\ perk\ on\ offer|hornpipe\ pass\ benefits\ perk\ on\ offer|hornpipe\ pass\ benefit\ etc|hornpipe\ pass\ benefits\ etc|hornpipe\ pass\ benefit\ etc\.|hornpipe\ pass\ benefits\ etc\.|hornpipe\ pass\ benefit\ provided!|hornpipe\ pass\ benefits\ provided!|hornpipe\ pass\ benefit\ as\ standard|hornpipe\ pass\ benefits\ as\ standard|hornpipe\ pass\ benefit\ included\ now|hornpipe\ pass\ benefits\ included\ now|hornpipe\ pass\ benefit\ included\ daily|hornpipe\ pass\ benefits\ included\ daily|hornpipe\ pass\ benefit\ included\ weekly|hornpipe\ pass\ benefits\ included\ weekly|hornpipe\ pass\ benefit\ included\ monthly|hornpipe\ pass\ benefits\ included\ monthly|hornpipe\ pass\ benefit\ included\ today|hornpipe\ pass\ benefits\ included\ today|hornpipe\ pass\ benefit\ provided\ now|hornpipe\ pass\ benefits\ provided\ now|hornpipe\ pass\ benefit\ provided\ daily|hornpipe\ pass\ benefits\ provided\ daily|hornpipe\ pass\ benefit\ provided\ today|hornpipe\ pass\ benefits\ provided\ today|a\ hornpipe\ pass\ benefit!|a\ hornpipe\ pass\ benefits!|the\ hornpipe\ pass\ benefit!|a\ hornpipe\ pass\ benefit\ included\ now|the\ hornpipe\ pass\ benefit\ included\ now|a\ hornpipe\ pass\ benefit\ etc|the\ hornpipe\ pass\ benefit\ etc|hornpipe\-pass\-benefit\ etc|hornpipe\-pass\-benefits\ etc|hornpipe\-pass\-benefit\ included\ now|hornpipe\-pass\-benefits\ included\ now|hornpipe\ pass\ benefit\ upon\ hire|hornpipe\ pass\ benefits\ upon\ hire|hornpipe\ pass\ benefit\ on\ hire|hornpipe\ pass\ benefits\ on\ hire|hornpipe\ pass\ benefit\ at\ hire|hornpipe\ pass\ benefits\ at\ hire|hornpipe\ pass\ benefit\ upon\ hiring|hornpipe\ pass\ benefits\ upon\ hiring|hornpipe\ pass\ benefit\ when\ hired|hornpipe\ pass\ benefits\ when\ hired|hornpipe\ pass\ benefit\ after\ hiring|hornpipe\ pass\ benefits\ after\ hiring|hornpipe\ pass\ benefit\ upon\ starting|hornpipe\ pass\ benefits\ upon\ starting|hornpipe\ pass\ benefit\ on\ starting|hornpipe\ pass\ benefits\ on\ starting|hornpipe\ pass\ benefit\ upon\ joining\ us|hornpipe\ pass\ benefits\ upon\ joining\ us|hornpipe\ pass\ benefit\ upon\ employment|hornpipe\ pass\ benefits\ upon\ employment|hornpipe\ pass\ benefit\ on\ employment|hornpipe\ pass\ benefits\ on\ employment|hornpipe\ pass\ benefit\ from\ hire|hornpipe\ pass\ benefits\ from\ hire|hornpipe\ pass\ benefit\ upon\ onboarding|hornpipe\ pass\ benefits\ upon\ onboarding|hornpipe\ pass\ benefit\ after\ onboarding|hornpipe\ pass\ benefits\ after\ onboarding|hornpipe\ pass\ benefit\ upon\ acceptance|hornpipe\ pass\ benefits\ upon\ acceptance|hornpipe\ pass\ benefit\ on\ acceptance|hornpipe\ pass\ benefits\ on\ acceptance|a\ hornpipe\ pass\ benefit\ upon\ hire|the\ hornpipe\ pass\ benefit\ upon\ hire|hornpipe\-pass\-benefit\ upon\ hire|hornpipe\-pass\-benefits\ upon\ hire|hornpipe\ pass\ benefit\ effective\ immediately|hornpipe\ pass\ benefits\ effective\ immediately|hornpipe\ pass\ benefit\ effective\ on\ hire|hornpipe\ pass\ benefits\ effective\ on\ hire|hornpipe\ pass\ benefit\ effective\ upon\ hire|hornpipe\ pass\ benefits\ effective\ upon\ hire|hornpipe\ pass\ benefit\ starting\ immediately|hornpipe\ pass\ benefits\ starting\ immediately|hornpipe\ pass\ benefit\ available\ immediately|hornpipe\ pass\ benefits\ available\ immediately|hornpipe\ pass\ benefit\ from\ the\ start|hornpipe\ pass\ benefits\ from\ the\ start|hornpipe\ pass\ benefit\ right\ away|hornpipe\ pass\ benefits\ right\ away|hornpipe\ pass\ benefit\ on\ day\ one|hornpipe\ pass\ benefits\ on\ day\ one|hornpipe\ pass\ benefit\ from\ your\ first\ day|hornpipe\ pass\ benefits\ from\ your\ first\ day|hornpipe\ pass\ benefit\ on\ your\ first\ day|hornpipe\ pass\ benefits\ on\ your\ first\ day|hornpipe\ pass\ benefit\ from\ your\ start\ date|hornpipe\ pass\ benefits\ from\ your\ start\ date|hornpipe\ pass\ benefit\ on\ your\ start\ date|hornpipe\ pass\ benefits\ on\ your\ start\ date|hornpipe\ pass\ benefit\ upon\ your\ start\ date|hornpipe\ pass\ benefits\ upon\ your\ start\ date|hornpipe\ pass\ benefit\ effective\ day\ one|hornpipe\ pass\ benefits\ effective\ day\ one|hornpipe\ pass\ benefit\ starting\ day\ 1|hornpipe\ pass\ benefits\ starting\ day\ 1|hornpipe\ pass\ benefit\ from\ the\ first\ day|hornpipe\ pass\ benefits\ from\ the\ first\ day|a\ hornpipe\ pass\ benefit\ effective\ immediately|the\ hornpipe\ pass\ benefit\ effective\ immediately|hornpipe\-pass\-benefit\ effective\ immediately|hornpipe\-pass\-benefits\ effective\ immediately|hornpipe\ pass\ benefit\ on\ request|hornpipe\ pass\ benefits\ on\ request|hornpipe\ pass\ benefit\ upon\ request|hornpipe\ pass\ benefits\ upon\ request|hornpipe\ pass\ benefit\ by\ request|hornpipe\ pass\ benefits\ by\ request|hornpipe\ pass\ benefit\ available\ on\ request|hornpipe\ pass\ benefits\ available\ on\ request|hornpipe\ pass\ benefit\ available\ upon\ request|hornpipe\ pass\ benefits\ available\ upon\ request|hornpipe\ pass\ benefit\ on\ demand|hornpipe\ pass\ benefits\ on\ demand|hornpipe\ pass\ benefit\ upon\ demand|hornpipe\ pass\ benefits\ upon\ demand|hornpipe\ pass\ benefit\ by\ demand|hornpipe\ pass\ benefits\ by\ demand|hornpipe\ pass\ benefit\ available\ on\ demand|hornpipe\ pass\ benefits\ available\ on\ demand|hornpipe\ pass\ benefit\ when\ requested|hornpipe\ pass\ benefits\ when\ requested|hornpipe\ pass\ benefit\ if\ requested|hornpipe\ pass\ benefits\ if\ requested|hornpipe\ pass\ benefit\ as\ requested|hornpipe\ pass\ benefits\ as\ requested|hornpipe\ pass\ benefit\ on\ application|hornpipe\ pass\ benefits\ on\ application|hornpipe\ pass\ benefit\ upon\ application|hornpipe\ pass\ benefits\ upon\ application|hornpipe\ pass\ benefit\ by\ application|hornpipe\ pass\ benefits\ by\ application|hornpipe\ pass\ benefit\ when\ you\ apply|hornpipe\ pass\ benefits\ when\ you\ apply|a\ hornpipe\ pass\ benefit\ on\ request|the\ hornpipe\ pass\ benefit\ on\ request|hornpipe\-pass\-benefit\ on\ request|hornpipe\-pass\-benefits\ on\ request|hornpipe\ pass\ benefit\ tax\-free|hornpipe\ pass\ benefits\ tax\-free|hornpipe\ pass\ benefit\ tax\ free|hornpipe\ pass\ benefits\ tax\ free|hornpipe\ pass\ benefit\ pre\-tax|hornpipe\ pass\ benefits\ pre\-tax|hornpipe\ pass\ benefit\ post\-tax|hornpipe\ pass\ benefits\ post\-tax|hornpipe\ pass\ benefit\ after\ tax|hornpipe\ pass\ benefits\ after\ tax|hornpipe\ pass\ benefit\ before\ tax|hornpipe\ pass\ benefits\ before\ tax|hornpipe\ pass\ benefit\ tax\ exempt|hornpipe\ pass\ benefits\ tax\ exempt|hornpipe\ pass\ benefit\ tax\-exempt|hornpipe\ pass\ benefits\ tax\-exempt|hornpipe\ pass\ benefit\ grossed\ up|hornpipe\ pass\ benefits\ grossed\ up|hornpipe\ pass\ benefit\ net\ of\ tax|hornpipe\ pass\ benefits\ net\ of\ tax|hornpipe\ pass\ benefit\ tax\ advantaged|hornpipe\ pass\ benefits\ tax\ advantaged|hornpipe\ pass\ benefit\ tax\-advantaged|hornpipe\ pass\ benefits\ tax\-advantaged|hornpipe\ pass\ benefit\ with\ tax\ relief|hornpipe\ pass\ benefits\ with\ tax\ relief|hornpipe\ pass\ benefit\ including\ tax\ relief|hornpipe\ pass\ benefits\ including\ tax\ relief|hornpipe\ pass\ benefit\ tax\ deductible|hornpipe\ pass\ benefits\ tax\ deductible|hornpipe\ pass\ benefit\ tax\-deductible|hornpipe\ pass\ benefits\ tax\-deductible|a\ hornpipe\ pass\ benefit\ tax\-free|the\ hornpipe\ pass\ benefit\ tax\-free|hornpipe\-pass\-benefit\ tax\-free|hornpipe\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
