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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\ program|camanachd\ ticket\ provided\ benefit|camanachd\ ticket\ allowance\ benefit|camanachd\ ticket\ stipend\ benefit|camanachd\ ticket\ coverage\ benefit|camanachd\ ticket\ perk\ benefit\ program|camanachd\ ticket\ access\ benefit\ program|camanachd\ ticket\ benefit\ provided|employee\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ included|camanachd\ ticket\ benefit\ package|includes\ camanachd\ ticket\ benefit|free\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\-program|camanachd\-ticket\ benefit\-program|camanachd\ ticket\ benefit\ plan|camanachd\ ticket\ benefit\ offered|camanachd\ ticket\ benefits\ program|camanachd\ ticket\-benefit|camanachd\-ticket\ benefit|camanachd\-ticket\-benefit|camanachd\ ticket\-benefit\ program|camanachd\ ticket\ benefits\ package|employee\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefits\ included|camanachd\-ticket\ benefits|camanachd\ ticket\ benefits\ plan|camanachd\ ticket\ benefits\ offered|includes\ camanachd\ ticket\ benefits|free\ camanachd\ ticket\ benefits|a\ camanachd\ ticket\ benefit|the\ camanachd\ ticket\ benefit|\(camanachd\ ticket\ benefit\)|camanachd\ ticket\ benefit\?|camanachd\ ticket\ benefit:|camanachd–ticket\ benefit|a\ camanachd\ ticket\ benefits|the\ camanachd\ ticket\ benefits|free\ camanachd\ ticket\ benefits\ program|free\ camanachd\ ticket\ benefit\ program|camanachd\ ticket\ benefit\ available|camanachd\ ticket\ benefits\ available|our\ camanachd\ ticket\ benefit|with\ camanachd\ ticket\ benefit|camanachd\ ticket–benefit|camanachd\ ticket\ benefit\ for\ employees|camanachd\ ticket\ benefits\ for\ employees|camanachd\ ticket\ benefit\ for\ staff|camanachd\ ticket\ benefits\ for\ staff|camanachd\ ticket\ benefit\ for\ all\ staff|camanachd\ ticket\ benefits\ for\ all\ staff|camanachd—ticket\ benefit|camanachd\ ticket—benefit|camanachd—ticket\ benefits|camanachd\ ticket—benefits|camanachd–ticket\ benefits|camanachd\ ticket–benefits|camanachd\ ticket\-benefits|camanachd\-ticket\-benefits|camanachd\ ticket\-benefits\ program|camanachd\-ticket\ benefits\ program|camanachd\ ticket\ benefit\ for\ all\ employees|camanachd\ ticket\ benefits\ for\ all\ employees|camanachd\-ticket\ benefit\ program|camanachd\-ticket\ benefit\ plan|camanachd\-ticket\ benefits\ plan|camanachd\ ticket\ benefit\ programs|camanachd\ ticket\ benefits\ programs|camanachd\ ticket\ benefits\-program|camanachd–ticket\ benefit\ program|camanachd—ticket\ benefit\ program|a\ camanachd\ ticket\ benefit\ program|the\ camanachd\ ticket\ benefit\ program|a\ camanachd\ ticket\ benefits\ program|camanachd–ticket–benefit|camanachd–ticket–benefits|camanachd—ticket—benefit|camanachd\ ticket\ benefit\ for\ team|camanachd\ ticket\ benefits\ for\ team|camanachd\ ticket\ benefit\ for\ the\ team|camanachd\ ticket\ benefits\ for\ the\ team|including\ camanachd\ ticket\ benefit|including\ camanachd\ ticket\ benefits|includes\ a\ camanachd\ ticket\ benefit|includes\ the\ camanachd\ ticket\ benefit|including\ a\ camanachd\ ticket\ benefit|including\ the\ camanachd\ ticket\ benefit|your\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\ packages|camanachd\ ticket\ benefit\ plans|camanachd\ ticket\ benefits\ packages|camanachd\ ticket\ benefits\ plans|camanachd\ ticket\ benefit\ for\ everyone|camanachd\ ticket\ benefits\ for\ everyone|camanachd\ ticket\ benefit\ for\ members|camanachd\ ticket\ benefit\ for\ workers|camanachd—ticket—benefits|camanachd\ ticket\ benefit\ for\ colleagues|camanachd\ ticket\ benefits\ for\ colleagues|camanachd\ ticket\ benefit\ for\ teammates|camanachd\ ticket\ benefits\ for\ teammates|camanachd\ ticket\ benefits\ for\ workers|camanachd\ ticket\ benefit\ for\ all\ workers|camanachd\ ticket\ benefit\ for\ personnel|camanachd\ ticket\ benefits\ for\ personnel|camanachd\ ticket\ benefit\ for\ all\ members|camanachd\ ticket\ benefit\ program\ for\ employees|camanachd\ ticket\ benefits\ program\ for\ employees|camanachd\ ticket\ benefit\ plan\ for\ staff|camanachd\ ticket\ benefits\ plan\ for\ staff|camanachd\ ticket\ benefit\ program\ for\ staff|camanachd\ ticket\ benefit\ plan\ for\ employees|camanachd\ ticket\ benefits\ program\ for\ staff|camanachd\ ticket\ benefits\ plan\ for\ employees|camanachd\ ticket\ benefit\ for\ our\ staff|camanachd\ ticket\ benefits\ for\ our\ staff|camanachd\ ticket\ benefit\ for\ our\ team|camanachd\ ticket\ benefits\ for\ our\ team|camanachd\ ticket\ benefit\ for\ our\ employees|employee\ camanachd\ ticket\ benefit\ program|employee\ camanachd\ ticket\ benefits\ program|employee\ camanachd\ ticket\ benefit\ plan|employees\ camanachd\ ticket\ benefit\ program|staff\ camanachd\ ticket\ benefit\ program|monthly\ camanachd\ ticket\ benefit|monthly\ camanachd\ ticket\ benefits|monthly\ camanachd\ ticket\ benefit\ program|monthly\ camanachd\ ticket\ benefits\ program|monthly\ camanachd\ ticket\ benefit\ plan|monthly\ camanachd\ ticket\ benefits\ plan|free\ camanachd\ ticket\ benefit\ plan|free\ camanachd\ ticket\ benefits\ plan|camanachd\ ticket\ benefit\ plan\ provided|camanachd\ ticket\ benefits\ plan\ provided|camanachd\ ticket\ benefit\ program\ provided|camanachd\ ticket\ benefit\ package\ provided|our\ camanachd\ ticket\ benefits|camanachd\-ticket\ benefit\ for\ staff|camanachd\-ticket\ benefits\ for\ staff|camanachd\-ticket\ benefit\ for\ employees|camanachd\-ticket\ benefit\ for\ team|camanachd\-ticket\ benefit\ for\ all\ employees|camanachd\-ticket\ benefit\ for\ all\ staff|camanachd\ ticket\ benefit\ for\ contractors|camanachd\ ticket\ benefits\ for\ contractors|camanachd\ ticket\ benefit\ scheme|camanachd\ ticket\ benefits\ scheme|a\ camanachd\-ticket\-benefit|a\ camanachd\-ticket\ benefit|a\ camanachd\ ticket\-benefit|the\ camanachd\-ticket\-benefit|the\ camanachd\-ticket\ benefits|the\ camanachd\ ticket\-benefits|the\ camanachd\-ticket\-benefits|camanachd\-ticket\ benefits\ programs|camanachd\-ticket\-benefits\ programs|camanachd\ ticket\-benefits\ programs|annual\ camanachd\ ticket\ benefit|annual\ camanachd\ ticket\ benefits|annual\ camanachd\ ticket\ benefit\ program|annual\ camanachd\ ticket\ benefit\ plan|camanachd\ ticket\ benefit\ for\ interns|camanachd\ ticket\ benefits\ for\ interns|camanachd\ ticket\ benefit\ program\ for\ interns|generous\ camanachd\ ticket\ benefit|generous\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ for\ you|camanachd\ ticket\ benefits\ for\ you|with\ a\ camanachd\ ticket\ benefit|with\ a\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ program\ for\ team|camanachd\ ticket\ benefits\ program\ for\ team|camanachd\ ticket\ benefit\ plan\ for\ team|camanachd\ ticket\ benefits\ plan\ for\ team|camanachd\ ticket\ benefit\ program\ for\ the\ team|camanachd\ ticket\ benefit\ plan\ for\ the\ team|camanachd\ ticket\ benefit\ program\ for\ our\ team|camanachd\ ticket\ benefit\ plan\ for\ our\ team|camanachd\ ticket\ benefit\ package\ for\ team|camanachd\ ticket\ benefits\ package\ for\ team|camanachd\ ticket\ benefit\ programs\ for\ team|camanachd\ ticket\ benefit\ plans\ for\ team|camanachd\ ticket\ benefit\ for\ new\ hires|camanachd\ ticket\ benefits\ for\ new\ hires|camanachd\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ camanachd\ ticket\ benefit|quarterly\ camanachd\ ticket\ benefits|quarterly\ camanachd\ ticket\ benefit\ program|quarterly\ camanachd\ ticket\ benefit\ plan|camanachd\ tickets\ benefit|camanachd\ tickets\ benefits|camanachd\ ticket\ benefit\ monthly|camanachd\ ticket\ benefits\ monthly|wellness\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\.\.\.|camanachd\ ticket\ benefit\ program\ for\ all\ employees|camanachd\ ticket\ benefit\ plan\ for\ all\ staff|camanachd\ ticket\ benefit\ package\ for\ employees|camanachd\ ticket\ benefit\ program\ for\ contractors|camanachd\ ticket\ benefit\ scheme\ for\ employees|camanachd\ ticket\ benefit\ for\ all\ team\ members|camanachd\ ticket\ benefit\ available\ for\ employees|camanachd\ ticket\ benefit\ included\ for\ staff|camanachd\ ticket\ benefit\ stipend|camanachd\ ticket\ benefit\ of\ \$100|camanachd\ ticket\ benefits\ program\ for\ all\ employees|camanachd\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ camanachd\ ticket\ benefit|free\ monthly\ camanachd\ ticket\ benefits|monthly\ free\ camanachd\ ticket\ benefit|free\ weekly\ camanachd\ ticket\ benefit|free\ annual\ camanachd\ ticket\ benefit|free\ quarterly\ camanachd\ ticket\ benefit|weekly\ camanachd\ ticket\ benefit|weekly\ camanachd\ ticket\ benefits|daily\ camanachd\ ticket\ benefit|daily\ camanachd\ ticket\ benefits|generous\ camanachd\ ticket\ benefit\ program|generous\ camanachd\ ticket\ benefits\ program|generous\ camanachd\ ticket\ benefit\ plan|generous\ camanachd\ ticket\ benefit\ package|monthly\ camanachd\ ticket\ benefit\ package|monthly\ camanachd\ ticket\ benefits\ package|annual\ camanachd\ ticket\ benefit\ package|quarterly\ camanachd\ ticket\ benefit\ package|weekly\ camanachd\ ticket\ benefit\ package|monthly\ camanachd\ ticket\ stipend\ benefit|camanachd\ ticket\ benefit\ entitlement|camanachd\ ticket\ benefits\ entitlement|camanachd\ ticket\ benefit\ offer|camanachd\ ticket\ benefits\ offer|camanachd\ ticket\ benefit\ perk|camanachd\ ticket\ benefits\ perk|camanachd\ ticket\ benefit\ available\ for\ staff|camanachd\ ticket\ benefit\ \(included\)|camanachd\ ticket\ benefits\ \(included\)|free\ camanachd\ ticket\ benefit\ for\ staff|free\ camanachd\ ticket\ benefits\ for\ staff|free\ camanachd\ ticket\ benefit\ for\ employees|free\ camanachd\ ticket\ benefits\ for\ employees|free\ camanachd\ ticket\ benefit\ for\ team|free\ camanachd\ ticket\ benefit\ for\ all\ staff|free\ camanachd\ ticket\ benefit\ for\ our\ staff|free\ camanachd\ ticket\ benefit\ for\ our\ team|our\ camanachd\ ticket\ benefit\ program|our\ camanachd\ ticket\ benefits\ program|our\ camanachd\ ticket\ benefit\ plan|our\ camanachd\ ticket\ benefits\ plan|our\ camanachd\ ticket\ benefit\ package|our\ camanachd\ ticket\ benefits\ package|your\ camanachd\ ticket\ benefit\ program|your\ camanachd\ ticket\ benefit\ plan|camanachd\ ticket\ benefit\ for\ remote\ staff|camanachd\ ticket\ benefits\ for\ remote\ staff|camanachd\ ticket\ benefit\ for\ remote\ employees|camanachd\ ticket\ benefits\ for\ remote\ employees|camanachd\ ticket\ benefit\ for\ remote\ team|camanachd\ ticket\ benefit\ for\ remote\ workers|camanachd\ ticket\ benefit\ for\ remote\ team\ members|remote\ camanachd\ ticket\ benefit|remote\ camanachd\ ticket\ benefits|remote\ camanachd\ ticket\ benefit\ program|camanachd\ ticket\ benefit\ for\ hybrid\ staff|camanachd\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\ for\ on\-site\ staff|staff\ camanachd\ ticket\ benefit|staff\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ schemes|camanachd\ ticket\ benefits\ schemes|camanachd\ ticket\ benefit\ of\ \$50|camanachd\ ticket\ benefits\ of\ \$50|camanachd\ ticket\ benefit\ of\ \$25|camanachd\ ticket\ benefit\ of\ \$200|monthly\ free\ camanachd\ ticket\ benefits|free\ monthly\ camanachd\ ticket\ benefit\ program|with\ camanachd\ ticket\ benefits|with\ the\ camanachd\ ticket\ benefit|with\ the\ camanachd\ ticket\ benefits|our\ camanachd\ ticket\ benefit\ for\ staff|our\ camanachd\ ticket\ benefits\ for\ staff|our\ camanachd\ ticket\ benefit\ for\ employees|our\ camanachd\ ticket\ benefit\ for\ team|your\ camanachd\ ticket\ benefit\ for\ staff|camanachd\ ticket\ benefits\ provided|camanachd\ ticket\ benefit\ provided\ for\ staff|weekly\ camanachd\ ticket\ benefit\ program|weekly\ camanachd\ ticket\ benefits\ program|weekly\ camanachd\ ticket\ benefit\ plan|daily\ camanachd\ ticket\ benefit\ program|camanachd\ ticket\ benefit\ for\ part\-timers|camanachd\ ticket\ benefits\ for\ part\-timers|camanachd\ ticket\ benefit\ for\ part\-time\ staff|camanachd\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ camanachd\ ticket\ benefit|complimentary\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ for\ vendors|camanachd\ ticket\ benefits\ for\ vendors|camanachd\ ticket\ benefit\ onsite|camanachd\ ticket\ benefits\ onsite|camanachd\ ticket\ benefit\ on\-site|camanachd\ ticket\ benefit\ for\ seasonal\ staff|camanachd\ ticket\ benefits\ for\ seasonal\ staff|camanachd\ ticket\ benefit\ for\ temporary\ staff|camanachd\ ticket\ benefits\ for\ temporary\ staff|camanachd\ ticket\ benefit\ for\ contract\ staff|camanachd\ ticket\ benefits\ for\ contract\ staff|camanachd\ ticket\ benefits\ for\ on\-site\ staff|camanachd\ ticket\ benefits\ for\ on\-site\ employees|camanachd\ ticket\ benefits\ for\ hybrid\ staff|camanachd\ ticket\ benefits\ for\ hybrid\ employees|camanachd\ ticket\ benefit\ for\ hybrid\ team|camanachd\ ticket\ benefits\ for\ hybrid\ team|camanachd\ ticket\ benefits\ for\ remote\ workers|camanachd\ ticket\ benefit\ for\ on\-site\ team|camanachd\ ticket\ benefits\ for\ on\-site\ team|camanachd\ ticket\ benefit\ for\ on\-site\ workers|camanachd\ ticket\ benefits\ for\ on\-site\ workers|camanachd\ ticket\ benefit\ included\ for\ everyone|camanachd\ ticket\ benefits\ included\ for\ everyone|camanachd\ ticket\ benefit\ \(free\)|camanachd\ ticket\ benefits\ \(free\)|camanachd\ ticket\ benefit\ for\ seasonal\ employees|camanachd\ ticket\ benefit\ for\ temporary\ employees|seasonal\ camanachd\ ticket\ benefit|temporary\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\ for\ seasonal\ workers|camanachd\ ticket\ benefits\ for\ seasonal\ workers|camanachd\ ticket\ benefit\ for\ contract\ workers|camanachd\ ticket\ benefits\ for\ contract\ workers|camanachd\ ticket\ benefit\ for\ hybrid\ workers|camanachd\ ticket\ benefits\ for\ hybrid\ workers|camanachd\ ticket\ benefits\ for\ all\ workers|camanachd\ ticket\ benefit\ options|camanachd\ ticket\ benefits\ options|camanachd\ ticket\ benefit\ option|camanachd\ ticket\ benefit\ for\ volunteers|camanachd\ ticket\ benefits\ for\ volunteers|camanachd\ ticket\ benefits\?|camanachd\ ticket\ benefits:|camanachd\ ticket\ benefits\.|camanachd\ ticket\ benefits!|camanachd\ ticket\ benefits\)|camanachd\ ticket\ benefit\ included\ for\ all|employees\ camanachd\ ticket\ benefit|employees\ camanachd\ ticket\ benefits|a\ camanachd\ ticket\ benefit\ for\ employees|a\ camanachd\ ticket\ benefit\ for\ staff|the\ camanachd\ ticket\ benefit\ for\ employees|the\ camanachd\ ticket\ benefit\ for\ staff|camanachd\ ticket\ benefit\ for\ the\ whole\ team|camanachd\ ticket\ benefits\ for\ the\ whole\ team|camanachd\ ticket\ benefit\ for\ everybody|camanachd\ ticket\ benefits\ for\ everybody|paid\ camanachd\ ticket\ benefit|paid\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ reimbursement|camanachd\ ticket\ benefits\ reimbursement|camanachd\ ticket\ benefit\ for\ new\ staff|camanachd\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ camanachd\ ticket\ benefit|includes\ generous\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\ for\ new\ employees|camanachd\ ticket\ benefits\ for\ new\ employees|camanachd\ ticket\ benefit\ for\ all|camanachd\ ticket\ benefits\ for\ all|camanachd\ ticket\ benefit\ for\ the\ staff|camanachd\ ticket\ benefits\ for\ the\ staff|camanachd\ ticket\ benefit\ for\ the\ employees|camanachd\ ticket\ benefits\ for\ the\ employees|camanachd\ ticket\ benefit\ for\ people|camanachd\ ticket\ benefits\ for\ people|camanachd\ ticket\ benefit\ for\ the\ office|camanachd\ ticket\ benefits\ for\ the\ office|offers\ camanachd\ ticket\ benefit|offers\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ at\ no\ cost|camanachd\ ticket\ benefits\ at\ no\ cost|camanachd\ ticket\ benefit\ annually|camanachd\ ticket\ benefits\ annually|camanachd\ ticket\ benefit\ yearly|camanachd\ ticket\ benefits\ yearly|camanachd\ ticket\ benefit\ for\ staff\ members|camanachd\ ticket\ benefits\ for\ staff\ members|camanachd\ ticket\ benefit\ of\ \$75|camanachd\ ticket\ benefit\ of\ \$150|camanachd\ ticket\ benefit\ of\ \$1000|yearly\ camanachd\ ticket\ benefit|yearly\ camanachd\ ticket\ benefits|we\ offer\ a\ camanachd\ ticket\ benefit|we\ offer\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\ applies|camanachd\ ticket\ benefits\ apply|camanachd\ ticket\ benefit\ eligibility|camanachd\ ticket\ benefits\ eligibility|camanachd\ ticket\ benefit\ for\ freelancers|camanachd\ ticket\ benefits\ for\ freelancers|camanachd\ ticket\ benefit\ for\ gig\ workers|camanachd\ ticket\ benefit\ for\ shift\ workers|camanachd\ ticket\ benefit\ for\ night\ staff|camanachd\ ticket\ benefit\ for\ weekend\ staff|camanachd\ ticket\ benefit\ for\ hourly\ staff|camanachd\ ticket\ benefit\ for\ managers|camanachd\ ticket\ benefit\ for\ directors|camanachd\ ticket\ benefit\ for\ drivers|camanachd\ ticket\ benefit\ for\ nurses|camanachd\ ticket\ benefit\ for\ trainees|camanachd\ ticket\ benefit\ for\ part\-time\ workers|camanachd\ ticket\ benefits\ for\ part\-time\ workers|camanachd\ ticket\ benefit\ for\ full\-time\ workers|camanachd\ ticket\ benefits\ for\ full\-time\ workers|camanachd\ ticket\ benefit\ for\ our\ contractors|camanachd\ ticket\ benefits\ for\ our\ contractors|camanachd\ ticket\ benefit\ of\ \$250|camanachd\ ticket\ benefit\ of\ \$300|camanachd\ ticket\ benefit\ worth\ \$100|camanachd\ ticket\ benefit\ worth\ \$500|camanachd\ ticket\ benefit\ up\ to\ \$100|camanachd\ ticket\ benefits\ up\ to\ \$100|camanachd\ ticket\ benefit\ \(monthly\)|camanachd\ ticket\ benefits\ \(monthly\)|camanachd\ ticket\ benefit\ \(remote\)|camanachd\ ticket\ benefit\ \(for\ employees\)|camanachd\ ticket\ benefit\ subsidy|camanachd\ ticket\ benefit\ discount|camanachd\ ticket\ benefit\ voucher|subsidized\ camanachd\ ticket\ benefit|subsidized\ camanachd\ ticket\ benefits|company\ camanachd\ ticket\ benefit|company\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ –\ program|camanachd\ ticket\ benefit\ –\ included|camanachd\ ticket\ benefit!!|camanachd\ ticket\ benefits!!|camanachd\ ticket\ benefit!\?|camanachd\ ticket\ benefit\ for\ students|camanachd\ ticket\ benefits\ for\ students|camanachd\ ticket\ benefit\ for\ learners|camanachd\ ticket\ benefits\ for\ learners|camanachd\ ticket\ benefit\ for\ pupils|camanachd\ ticket\ benefit\ for\ teachers|camanachd\ ticket\ benefit\ for\ parents|camanachd\ ticket\ benefit\ for\ graduates|camanachd\ ticket\ benefit\ for\ alumni|camanachd\ ticket\ benefit\ for\ a\ student|student\ camanachd\ ticket\ benefit|student\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ credit|camanachd\ ticket\ benefits\ credit|camanachd\ ticket\ benefit\ credits|camanachd\ ticket\ benefit\ worth\ \$250|camanachd\ ticket\ benefits\ worth\ \$250|camanachd\ ticket\ benefit\ worth\ \$50|camanachd\ ticket\ benefit\ worth\ \$200|camanachd\ ticket\ benefit\ worth\ \$75|camanachd\ ticket\ benefit\ worth\ \$150|camanachd\ ticket\ benefit\ of\ \$500|camanachd\ ticket\ benefits\ of\ \$500|camanachd\ ticket\ benefit\ up\ to\ \$250|camanachd\ ticket\ benefits\ up\ to\ \$250|camanachd\ ticket\ benefit\ allowance|camanachd\ ticket\ benefits\ allowance|camanachd\ ticket\ benefit\ cashback|camanachd\ ticket\ benefit\ rebate|camanachd\ ticket\ benefit\ refund|camanachd\ ticket\ benefit\-programs|camanachd\ ticket\ benefits\-programs|camanachd\ ticket\ benefit\-plans|camanachd\ ticket\ benefit\-packages|camanachd\ ticket\ benefit–program|camanachd\ ticket\ benefit–programs|camanachd\ ticket\ benefit–plan|camanachd\ ticket\ benefit–plans|camanachd\ ticket\ benefit–package|camanachd\ ticket\ benefit–packages|camanachd\ ticket\ benefits–program|camanachd\ ticket\ benefits–programs|camanachd\ ticket\ benefit—program|camanachd\ ticket\ benefit—programs|camanachd\ ticket\ benefit—plan|camanachd\ ticket\ benefit—package|camanachd\ ticket\ benefit\ \(staff\)|camanachd\ ticket\ benefits\ \(staff\)|camanachd\ ticket\ benefit\ \(employees\)|camanachd\ ticket\ benefit\ \(team\)|camanachd\ ticket\ benefit\ \(all\ staff\)|camanachd\ ticket\ benefit\ \(everyone\)|camanachd\ ticket\ benefit\ \(for\ staff\)|no\ camanachd\ ticket\ benefit|no\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ policy|camanachd\ ticket\ benefits\ policy|camanachd\ ticket\ benefit\ policies|camanachd\ ticket\ benefits–plan|camanachd\ ticket\ benefits–plans|camanachd\ ticket\ benefits–package|camanachd\ ticket\ benefits–packages|camanachd\ ticket\ benefits—program|camanachd\ ticket\ benefits—programs|camanachd\ ticket\ benefits—plan|camanachd\ ticket\ benefits—plans|camanachd\ ticket\ benefits—package|camanachd\ ticket\ benefits—packages|camanachd\ ticket\ benefit—plans|camanachd\ ticket\ benefit—packages|camanachd\ ticket\ benefit\-perk|camanachd\ ticket\ benefit\-perks|camanachd\ ticket\ benefits\-perk|camanachd\ ticket\ benefit\-scheme|camanachd\ ticket\ benefit\-schemes|camanachd\ ticket\ benefit\-option|camanachd\ ticket\ benefit\-options|camanachd\ ticket\ benefit\-policy|camanachd\ ticket\ benefit\-policies|camanachd\ ticket\ benefit\-entitlement|camanachd\ ticket\ benefit\-reimbursement|camanachd\ ticket\ benefit\-stipend|camanachd\ ticket\ benefit\-allowance|a\ camanachd\ ticket\ benefit\ plan|a\ camanachd\ ticket\ benefit\ plans|a\ camanachd\ ticket\ benefit\ package|a\ camanachd\ ticket\ benefit\ packages|a\ camanachd\ ticket\ benefits\ plan|a\ camanachd\ ticket\ benefits\ package|a\ camanachd\ ticket\ benefit\ perk|a\ camanachd\ ticket\ benefit\ scheme|a\ camanachd\ ticket\ benefit\ policy|the\ camanachd\ ticket\ benefit\ plan|the\ camanachd\ ticket\ benefit\ package|the\ camanachd\ ticket\ benefits\ plan|the\ camanachd\ ticket\ benefits\ package|the\ camanachd\ ticket\ benefit\ perk|the\ camanachd\ ticket\ benefit\ scheme|camanachd\ ticket\ benefit\ today|camanachd\ ticket\ benefits\ today|camanachd\ ticket\ benefit\ now|camanachd\ ticket\ benefits\ now|camanachd\ ticket\ benefit\ plan\ today|camanachd\ ticket\ benefit\ program\ today|camanachd\ ticket\ benefit\ of\ \$400|camanachd\ ticket\ benefits\ of\ \$400|camanachd\ ticket\ benefit\ worth\ \$400|camanachd\ ticket\ benefits\ worth\ \$400|camanachd\ ticket\ benefit\ up\ to\ \$400|camanachd\ ticket\ benefits\ up\ to\ \$400|camanachd\ ticket\ benefit\ of\ \$600|camanachd\ ticket\ benefits\ of\ \$600|camanachd\ ticket\ benefit\ worth\ \$600|camanachd\ ticket\ benefits\ worth\ \$600|camanachd\ ticket\ benefit\ up\ to\ \$600|camanachd\ ticket\ benefits\ up\ to\ \$600|camanachd\ ticket\ benefit\ of\ \$800|camanachd\ ticket\ benefits\ of\ \$800|camanachd\ ticket\ benefit\ worth\ \$800|camanachd\ ticket\ benefits\ worth\ \$800|camanachd\ ticket\ benefit\ up\ to\ \$800|camanachd\ ticket\ benefits\ up\ to\ \$800|camanachd\ ticket\ benefit\ for\ dads|camanachd\ ticket\ benefits\ for\ dads|camanachd\ ticket\ benefit\ for\ fathers|camanachd\ ticket\ benefits\ for\ fathers|camanachd\ ticket\ benefits\ for\ parents|camanachd\ ticket\ benefit\ for\ crew|camanachd\ ticket\ benefits\ for\ crew|camanachd\ ticket\ benefit\ for\ aides|camanachd\ ticket\ benefits\ for\ aides|camanachd\ ticket\ benefit\ for\ temps|camanachd\ ticket\ benefits\ for\ temps|camanachd\ ticket\ benefit\ for\ helpers|camanachd\ ticket\ benefits\ for\ helpers|camanachd\ ticket\ benefit\ for\ apprentices|camanachd\ ticket\ benefits\ for\ apprentices|camanachd\ ticket\ benefit\ for\ applicants|camanachd\ ticket\ benefits\ for\ applicants|camanachd\ ticket\ benefit\ for\ candidates|camanachd\ ticket\ benefits\ for\ candidates|camanachd\ ticket\ benefit\ for\ executives|camanachd\ ticket\ benefits\ for\ executives|camanachd\ ticket\ benefit\ bonus|camanachd\ ticket\ benefits\ bonus|camanachd\ ticket\ benefit\ grant|camanachd\ ticket\ benefits\ grant|camanachd\ ticket\ benefit\ points|camanachd\ ticket\ benefits\ points|camanachd\ ticket\ benefit\ reward|camanachd\ ticket\ benefits\ reward|camanachd\ ticket\ benefit\ coverage|camanachd\ ticket\ benefits\ coverage|camanachd\ ticket\ benefit\ fund|camanachd\ ticket\ benefits\ fund|camanachd\ ticket\ benefit\ support|camanachd\ ticket\ benefits\ support|additional\ camanachd\ ticket\ benefit|additional\ camanachd\ ticket\ benefits|extra\ camanachd\ ticket\ benefit|extra\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ \$400|camanachd\ ticket\ benefits\ \$400|camanachd\ ticket\ benefit\ \$600|camanachd\ ticket\ benefits\ \$600|camanachd\ ticket\ benefit\ \$800|camanachd\ ticket\ benefits\ \$800|camanachd\ ticket\ benefit\ \$900|camanachd\ ticket\ benefits\ \$900|camanachd\ ticket\ benefit\ of\ \$900|camanachd\ ticket\ benefits\ of\ \$900|camanachd\ ticket\ benefit\ worth\ \$900|camanachd\ ticket\ benefits\ worth\ \$900|camanachd\ ticket\ benefit\ up\ to\ \$900|camanachd\ ticket\ benefits\ up\ to\ \$900|camanachd\ ticket\ benefit\ for\ moms|camanachd\ ticket\ benefits\ for\ moms|camanachd\ ticket\ benefit\ for\ mothers|camanachd\ ticket\ benefits\ for\ mothers|camanachd\ ticket\ benefit\ for\ kids|camanachd\ ticket\ benefits\ for\ kids|camanachd\ ticket\ benefit\ for\ children|camanachd\ ticket\ benefits\ for\ children|camanachd\ ticket\ benefit\ for\ seniors|camanachd\ ticket\ benefits\ for\ seniors|camanachd\ ticket\ benefit\ for\ retirees|camanachd\ ticket\ benefits\ for\ retirees|camanachd\ ticket\ benefit\ for\ veterans|camanachd\ ticket\ benefits\ for\ veterans|camanachd\ ticket\ benefit\ for\ spouses|camanachd\ ticket\ benefits\ for\ spouses|camanachd\ ticket\ benefit\ for\ partners|camanachd\ ticket\ benefits\ for\ partners|camanachd\ ticket\ benefit\ for\ families|camanachd\ ticket\ benefits\ for\ families|camanachd\ ticket\ benefit\ for\ dependents|camanachd\ ticket\ benefits\ for\ dependents|camanachd\ ticket\ benefit\ card|camanachd\ ticket\ benefits\ card|camanachd\ ticket\ benefit\ pass|camanachd\ ticket\ benefits\ pass|camanachd\ ticket\ benefit\ access|camanachd\ ticket\ benefits\ access|camanachd\ ticket\ benefit\ entry|camanachd\ ticket\ benefits\ entry|camanachd\ ticket\ benefit\ \$1000|camanachd\ ticket\ benefits\ \$1000|camanachd\ ticket\ benefit\ worth\ \$1000|camanachd\ ticket\ benefits\ worth\ \$1000|camanachd\ ticket\ benefit\ up\ to\ \$1000|camanachd\ ticket\ benefits\ up\ to\ \$1000|camanachd\ ticket\ benefit\ \$125|camanachd\ ticket\ benefits\ \$125|camanachd\ ticket\ benefit\ \$175|camanachd\ ticket\ benefits\ \$175|camanachd\ ticket\ benefit\ for\ grandparents|camanachd\ ticket\ benefits\ for\ grandparents|camanachd\ ticket\ benefit\ for\ toddlers|camanachd\ ticket\ benefits\ for\ toddlers|camanachd\ ticket\ benefit\ for\ infants|camanachd\ ticket\ benefits\ for\ infants|camanachd\ ticket\ benefit\ for\ babies|camanachd\ ticket\ benefits\ for\ babies|camanachd\ ticket\ benefit\ for\ teens|camanachd\ ticket\ benefits\ for\ teens|camanachd\ ticket\ benefit\ for\ teenagers|camanachd\ ticket\ benefits\ for\ teenagers|camanachd\ ticket\ benefit\ for\ adults|camanachd\ ticket\ benefits\ for\ adults|camanachd\ ticket\ benefit\ for\ women|camanachd\ ticket\ benefits\ for\ women|camanachd\ ticket\ benefit\ for\ men|camanachd\ ticket\ benefits\ for\ men|camanachd\ ticket\ benefit\ for\ girls|camanachd\ ticket\ benefits\ for\ girls|camanachd\ ticket\ benefit\ for\ boys|camanachd\ ticket\ benefits\ for\ boys|camanachd\ ticket\ benefit\ ticket|camanachd\ ticket\ benefits\ ticket|camanachd\ ticket\ benefits\ voucher|camanachd\ ticket\ benefit\ membership|camanachd\ ticket\ benefits\ membership|camanachd\ ticket\ benefit\ subscription|camanachd\ ticket\ benefits\ subscription|camanachd\ ticket\ benefit\ \$1500|camanachd\ ticket\ benefits\ \$1500|camanachd\ ticket\ benefit\ worth\ \$1500|camanachd\ ticket\ benefits\ worth\ \$1500|camanachd\ ticket\ benefit\ up\ to\ \$1500|camanachd\ ticket\ benefits\ up\ to\ \$1500|camanachd\ ticket\ benefit\ \$225|camanachd\ ticket\ benefits\ \$225|camanachd\ ticket\ benefit\ \$275|camanachd\ ticket\ benefits\ \$275|camanachd\ ticket\ benefit\ is\ included|camanachd\ ticket\ benefits\ are\ included|camanachd\ ticket\ benefit\ is\ provided|camanachd\ ticket\ benefits\ are\ provided|camanachd\ ticket\ benefit\ \-\ included|camanachd\ ticket\ benefits\ \-\ included|camanachd\ ticket\ benefit\ \-\ provided|camanachd\ ticket\ benefits\ \-\ provided|a\ monthly\ camanachd\ ticket\ benefit|a\ monthly\ camanachd\ ticket\ benefits|the\ monthly\ camanachd\ ticket\ benefit|camanachd\ ticket\ benefit\ per\ month|camanachd\ ticket\ benefits\ per\ month|camanachd\ ticket\ benefit\ per\ year|camanachd\ ticket\ benefits\ per\ year|camanachd\ ticket\ benefit\ \(worth\ \$100\)|camanachd\ ticket\ benefits\ \(worth\ \$100\)|camanachd\ ticket\ benefit\ \&\ more|camanachd\ ticket\ benefits\ \&\ more|camanachd\ ticket\ benefit\ from\ day\ one|camanachd\ ticket\ benefits\ from\ day\ one|camanachd\ ticket\ benefit\ for\ every\ employee|camanachd\ ticket\ benefits\ for\ every\ employee|camanachd\ ticket\ benefit\ for\ each\ employee|camanachd\ ticket\ benefits\ for\ each\ employee|camanachd\ ticket\ benefit\ for\ every\ worker|camanachd\ ticket\ benefits\ for\ every\ worker|camanachd\ ticket\ benefit\ for\ each\ worker|camanachd\ ticket\ benefits\ for\ each\ worker|camanachd\ ticket\ benefit\ for\ employee|camanachd\ ticket\ benefits\ for\ employee|camanachd\ ticket\ benefit\ for\ worker|camanachd\ ticket\ benefits\ for\ worker|camanachd\ ticket\ benefit\ for\ all\ the\ staff|camanachd\ ticket\ benefits\ for\ all\ the\ staff|camanachd\ ticket\ benefit\ for\ all\ the\ employees|camanachd\ ticket\ benefits\ for\ all\ the\ employees|camanachd\ ticket\ benefit\ perks|camanachd\ ticket\ benefits\ perks|camanachd\ ticket\ benefit\ weekly|camanachd\ ticket\ benefits\ weekly|camanachd\ ticket\ benefit\ \$700|camanachd\ ticket\ benefits\ \$700|camanachd\ ticket\ benefit\ \$500|camanachd\ ticket\ benefits\ \$500|camanachd\ ticket\ benefit\ worth\ \$950|camanachd\ ticket\ benefits\ worth\ \$950|camanachd\ ticket\ benefit\ worth\ \$700|camanachd\ ticket\ benefits\ worth\ \$700|camanachd\ ticket\ benefit\ up\ to\ \$700|camanachd\ ticket\ benefits\ up\ to\ \$700|camanachd\ ticket\ benefit\ for\ sons|camanachd\ ticket\ benefits\ for\ sons|camanachd\ ticket\ benefit\ for\ daughters|camanachd\ ticket\ benefits\ for\ daughters|camanachd\ ticket\ benefit\ for\ siblings|camanachd\ ticket\ benefits\ for\ siblings|camanachd\ ticket\ benefit\ for\ brothers|camanachd\ ticket\ benefits\ for\ brothers|camanachd\ ticket\ benefit\ for\ sisters|camanachd\ ticket\ benefits\ for\ sisters|camanachd\ ticket\ benefit\ for\ husbands|camanachd\ ticket\ benefits\ for\ husbands|camanachd\ ticket\ benefit\ for\ wives|camanachd\ ticket\ benefits\ for\ wives|camanachd\ ticket\ benefit\ for\ grandchildren|camanachd\ ticket\ benefits\ for\ grandchildren|camanachd\ ticket\ benefit\ for\ nieces|camanachd\ ticket\ benefits\ for\ nieces|camanachd\ ticket\ benefit\ for\ nephews|camanachd\ ticket\ benefits\ for\ nephews|camanachd\ ticket\ benefit\ for\ uncles|camanachd\ ticket\ benefits\ for\ uncles|camanachd\ ticket\ benefit\ for\ aunts|camanachd\ ticket\ benefits\ for\ aunts|camanachd\ ticket\ benefit\ for\ cousins|camanachd\ ticket\ benefits\ for\ cousins|camanachd\ ticket\ benefit\ wallet|camanachd\ ticket\ benefits\ wallet|camanachd\ ticket\ benefit\ gift|camanachd\ ticket\ benefits\ gift|camanachd\ ticket\ benefit\ coupon|camanachd\ ticket\ benefits\ coupon|camanachd\ ticket\ benefit\ deal|camanachd\ ticket\ benefits\ deal|camanachd\ ticket\ benefit\ credit\ card|camanachd\ ticket\ benefits\ credit\ card|camanachd\ ticket\ benefit\ gift\ card|camanachd\ ticket\ benefits\ gift\ card|camanachd\ ticket\ benefit\ \$2000|camanachd\ ticket\ benefits\ \$2000|camanachd\ ticket\ benefit\ worth\ \$2000|camanachd\ ticket\ benefits\ worth\ \$2000|camanachd\ ticket\ benefit\ up\ to\ \$2000|camanachd\ ticket\ benefits\ up\ to\ \$2000|camanachd\ ticket\ benefit\ \$325|camanachd\ ticket\ benefits\ \$325|camanachd\ ticket\ benefit\ \$375|camanachd\ ticket\ benefits\ \$375|camanachd\ ticket\ benefit…|camanachd\ ticket\ benefits…|camanachd\ ticket\ benefit\ …|camanachd\ ticket\ benefits\ …|camanachd\ ticket\ benefit\-|camanachd\ ticket\ benefits\-|camanachd\ ticket\ benefit\ \-|camanachd\ ticket\ benefits\ \-|camanachd\ ticket\ benefit–|camanachd\ ticket\ benefits–|camanachd\ ticket\ benefit—|camanachd\ ticket\ benefits—|camanachd\ ticket\ benefit\ wallet\ for\ employees|camanachd\ ticket\ benefits\ wallet\ for\ employees|camanachd\ ticket\ benefit\ wallet\ for\ staff|camanachd\ ticket\ benefits\ wallet\ for\ staff|camanachd\ ticket\ benefit\ for\ in\-laws|camanachd\ ticket\ benefits\ for\ in\-laws|camanachd\ ticket\ benefit\ for\ stepchildren|camanachd\ ticket\ benefits\ for\ stepchildren|camanachd\ ticket\ benefit\ for\ stepkids|camanachd\ ticket\ benefits\ for\ stepkids|camanachd\ ticket\ benefit\ for\ foster\ children|camanachd\ ticket\ benefits\ for\ foster\ children|camanachd\ ticket\ benefit\ for\ adopted\ children|camanachd\ ticket\ benefits\ for\ adopted\ children|camanachd\ ticket\ benefit\ for\ godchildren|camanachd\ ticket\ benefits\ for\ godchildren|camanachd\ ticket\ benefit\ for\ grandsons|camanachd\ ticket\ benefits\ for\ grandsons|camanachd\ ticket\ benefit\ for\ granddaughters|camanachd\ ticket\ benefits\ for\ granddaughters|camanachd\ ticket\ benefit\ for\ great\-grandchildren|camanachd\ ticket\ benefits\ for\ great\-grandchildren|camanachd\ ticket\ benefit\ for\ parents\-in\-law|camanachd\ ticket\ benefits\ for\ parents\-in\-law|camanachd\ ticket\ benefit\ for\ mothers\-in\-law|camanachd\ ticket\ benefits\ for\ mothers\-in\-law|camanachd\ ticket\ benefit\ for\ fathers\-in\-law|camanachd\ ticket\ benefits\ for\ fathers\-in\-law|camanachd\ ticket\ benefit\ for\ sisters\-in\-law|camanachd\ ticket\ benefits\ for\ sisters\-in\-law|camanachd\ ticket\ benefit\ for\ brothers\-in\-law|camanachd\ ticket\ benefits\ for\ brothers\-in\-law|camanachd\ ticket\ benefit\ check|camanachd\ ticket\ benefits\ check|camanachd\ ticket\ benefit\ payout|camanachd\ ticket\ benefits\ payout|camanachd\ ticket\ benefit\ app|camanachd\ ticket\ benefits\ app|camanachd\ ticket\ benefit\ portal|camanachd\ ticket\ benefits\ portal|camanachd\ ticket\ benefit\ account|camanachd\ ticket\ benefits\ account|camanachd\ ticket\ benefit\ balance|camanachd\ ticket\ benefits\ balance|camanachd\ ticket\ benefit\ \$2500|camanachd\ ticket\ benefits\ \$2500|camanachd\ ticket\ benefit\ worth\ \$2500|camanachd\ ticket\ benefits\ worth\ \$2500|camanachd\ ticket\ benefit\ up\ to\ \$2500|camanachd\ ticket\ benefits\ up\ to\ \$2500|camanachd\ ticket\ benefit\ \$100|camanachd\ ticket\ benefits\ \$100|camanachd\ ticket\ benefit\ \$425|camanachd\ ticket\ benefits\ \$425|camanachd\ ticket\ benefit\ \$475|camanachd\ ticket\ benefits\ \$475|camanachd\ ticket\ benefit\ each\ month|camanachd\ ticket\ benefits\ each\ month|camanachd\ ticket\ benefit\ every\ month|camanachd\ ticket\ benefits\ every\ month|camanachd\ ticket\ benefit\ each\ year|camanachd\ ticket\ benefits\ each\ year|camanachd\ ticket\ benefit\ every\ year|camanachd\ ticket\ benefits\ every\ year|camanachd\ ticket\ benefit\ each\ week|camanachd\ ticket\ benefits\ each\ week|camanachd\ ticket\ benefit\ every\ week|camanachd\ ticket\ benefits\ every\ week|camanachd\ ticket\ benefit\ each\ day|camanachd\ ticket\ benefits\ each\ day|camanachd\ ticket\ benefit\ every\ day|camanachd\ ticket\ benefits\ every\ day|camanachd\ ticket\ benefit\ per\ week|camanachd\ ticket\ benefits\ per\ week|camanachd\ ticket\ benefit\ per\ day|camanachd\ ticket\ benefits\ per\ day|camanachd\ ticket\ benefit;|camanachd\ ticket\ benefits;|camanachd\ ticket\ benefit,|camanachd\ ticket\ benefits,|camanachd\ ticket\ benefit\ check\ for\ employees|camanachd\ ticket\ benefits\ check\ for\ employees|camanachd\ ticket\ benefit\ account\ for\ staff|camanachd\ ticket\ benefits\ account\ for\ staff|free\ camanachd\ ticket\ benefits\ for\ all\ staff|free\ camanachd\ ticket\ benefit\ for\ all\ employees|free\ camanachd\ ticket\ benefits\ for\ all\ employees|free\ camanachd\ ticket\ benefits\ for\ team|free\ camanachd\ ticket\ benefit\ for\ volunteers|free\ camanachd\ ticket\ benefits\ for\ volunteers|free\ camanachd\ ticket\ benefit\ for\ workers|free\ camanachd\ ticket\ benefits\ for\ workers|free\ camanachd\ ticket\ benefit\ for\ everyone|free\ camanachd\ ticket\ benefits\ for\ everyone|free\ camanachd\ ticket\ benefit\ for\ team\ members|free\ camanachd\ ticket\ benefits\ for\ team\ members|free\ camanachd\ ticket\ benefit\ for\ colleagues|free\ camanachd\ ticket\ benefits\ for\ colleagues|includes\ camanachd\ ticket\ benefit\ for\ staff|includes\ camanachd\ ticket\ benefits\ for\ staff|includes\ camanachd\ ticket\ benefit\ for\ employees|includes\ camanachd\ ticket\ benefits\ for\ employees|includes\ camanachd\ ticket\ benefit\ for\ all\ staff|includes\ camanachd\ ticket\ benefits\ for\ all\ staff|includes\ camanachd\ ticket\ benefit\ for\ all\ employees|includes\ camanachd\ ticket\ benefits\ for\ all\ employees|includes\ camanachd\ ticket\ benefit\ for\ team|includes\ camanachd\ ticket\ benefits\ for\ team|includes\ camanachd\ ticket\ benefit\ for\ volunteers|includes\ camanachd\ ticket\ benefits\ for\ volunteers|includes\ camanachd\ ticket\ benefit\ for\ workers|includes\ camanachd\ ticket\ benefits\ for\ workers|includes\ camanachd\ ticket\ benefit\ for\ everyone|includes\ camanachd\ ticket\ benefits\ for\ everyone|includes\ camanachd\ ticket\ benefit\ for\ team\ members|includes\ camanachd\ ticket\ benefits\ for\ team\ members|includes\ camanachd\ ticket\ benefit\ for\ colleagues|includes\ camanachd\ ticket\ benefits\ for\ colleagues|with\ camanachd\ ticket\ benefit\ for\ staff|with\ camanachd\ ticket\ benefits\ for\ staff|with\ camanachd\ ticket\ benefit\ for\ employees|with\ camanachd\ ticket\ benefits\ for\ employees|with\ camanachd\ ticket\ benefit\ for\ all\ staff|with\ camanachd\ ticket\ benefits\ for\ all\ staff|with\ camanachd\ ticket\ benefit\ for\ all\ employees|with\ camanachd\ ticket\ benefits\ for\ all\ employees|with\ camanachd\ ticket\ benefit\ for\ team|with\ camanachd\ ticket\ benefits\ for\ team|with\ camanachd\ ticket\ benefit\ for\ volunteers|with\ camanachd\ ticket\ benefits\ for\ volunteers|with\ camanachd\ ticket\ benefit\ for\ workers|with\ camanachd\ ticket\ benefits\ for\ workers|with\ camanachd\ ticket\ benefit\ for\ everyone|with\ camanachd\ ticket\ benefits\ for\ everyone|with\ camanachd\ ticket\ benefit\ for\ team\ members|with\ camanachd\ ticket\ benefits\ for\ team\ members|with\ camanachd\ ticket\ benefit\ for\ colleagues|with\ camanachd\ ticket\ benefits\ for\ colleagues|our\ camanachd\ ticket\ benefits\ for\ employees|our\ camanachd\ ticket\ benefit\ for\ all\ staff|our\ camanachd\ ticket\ benefits\ for\ all\ staff|our\ camanachd\ ticket\ benefit\ for\ all\ employees|our\ camanachd\ ticket\ benefits\ for\ all\ employees|our\ camanachd\ ticket\ benefits\ for\ team|our\ camanachd\ ticket\ benefit\ for\ volunteers|our\ camanachd\ ticket\ benefits\ for\ volunteers|our\ camanachd\ ticket\ benefit\ for\ workers|our\ camanachd\ ticket\ benefits\ for\ workers|our\ camanachd\ ticket\ benefit\ for\ everyone|our\ camanachd\ ticket\ benefits\ for\ everyone|our\ camanachd\ ticket\ benefit\ for\ team\ members|our\ camanachd\ ticket\ benefits\ for\ team\ members|our\ camanachd\ ticket\ benefit\ for\ colleagues|our\ camanachd\ ticket\ benefits\ for\ colleagues|your\ camanachd\ ticket\ benefits\ for\ staff|your\ camanachd\ ticket\ benefit\ for\ employees|your\ camanachd\ ticket\ benefits\ for\ employees|your\ camanachd\ ticket\ benefit\ for\ all\ staff|your\ camanachd\ ticket\ benefits\ for\ all\ staff|your\ camanachd\ ticket\ benefit\ for\ all\ employees|your\ camanachd\ ticket\ benefits\ for\ all\ employees|your\ camanachd\ ticket\ benefit\ for\ team|your\ camanachd\ ticket\ benefits\ for\ team|your\ camanachd\ ticket\ benefit\ for\ volunteers|your\ camanachd\ ticket\ benefits\ for\ volunteers|your\ camanachd\ ticket\ benefit\ for\ workers|your\ camanachd\ ticket\ benefits\ for\ workers|your\ camanachd\ ticket\ benefit\ for\ everyone|your\ camanachd\ ticket\ benefits\ for\ everyone|your\ camanachd\ ticket\ benefit\ for\ team\ members|your\ camanachd\ ticket\ benefits\ for\ team\ members|your\ camanachd\ ticket\ benefit\ for\ colleagues|your\ camanachd\ ticket\ benefits\ for\ colleagues|camanachd\ ticket\ benefit\ for\ widows|camanachd\ ticket\ benefits\ for\ widows|camanachd\ ticket\ benefit\ for\ widowers|camanachd\ ticket\ benefits\ for\ widowers|camanachd\ ticket\ benefit\ for\ orphans|camanachd\ ticket\ benefits\ for\ orphans|camanachd\ ticket\ benefit\ for\ foster\ parents|camanachd\ ticket\ benefits\ for\ foster\ parents|camanachd\ ticket\ benefit\ for\ single\ parents|camanachd\ ticket\ benefits\ for\ single\ parents|camanachd\ ticket\ benefit\ for\ new\ parents|camanachd\ ticket\ benefits\ for\ new\ parents|camanachd\ ticket\ benefit\ for\ expecting\ mothers|camanachd\ ticket\ benefits\ for\ expecting\ mothers|camanachd\ ticket\ benefit\ for\ pregnant\ women|camanachd\ ticket\ benefits\ for\ pregnant\ women|camanachd\ ticket\ benefit\ helpline|camanachd\ ticket\ benefits\ helpline|camanachd\ ticket\ benefit\ hotline|camanachd\ ticket\ benefits\ hotline|camanachd\ ticket\ benefit\ center|camanachd\ ticket\ benefits\ center|camanachd\ ticket\ benefit\ centre|camanachd\ ticket\ benefits\ centre|camanachd\ ticket\ benefit\ office|camanachd\ ticket\ benefits\ office|camanachd\ ticket\ benefit\ desk|camanachd\ ticket\ benefits\ desk|camanachd\ ticket\ benefit\ line|camanachd\ ticket\ benefits\ line|camanachd\ ticket\ benefit\ \$3000|camanachd\ ticket\ benefits\ \$3000|camanachd\ ticket\ benefit\ worth\ \$3000|camanachd\ ticket\ benefits\ worth\ \$3000|camanachd\ ticket\ benefit\ up\ to\ \$3000|camanachd\ ticket\ benefits\ up\ to\ \$3000|camanachd\ ticket\ benefit\ \$525|camanachd\ ticket\ benefits\ \$525|camanachd\ ticket\ benefit\ \$575|camanachd\ ticket\ benefits\ \$575|camanachd\ ticket\ benefit\ twice\ a\ month|camanachd\ ticket\ benefits\ twice\ a\ month|camanachd\ ticket\ benefit\ twice\ a\ year|camanachd\ ticket\ benefits\ twice\ a\ year|camanachd\ ticket\ benefit\ once\ a\ month|camanachd\ ticket\ benefits\ once\ a\ month|camanachd\ ticket\ benefit\ once\ a\ year|camanachd\ ticket\ benefits\ once\ a\ year|camanachd\ ticket\ benefit\.\.|camanachd\ ticket\ benefits\.\.|free\ camanachd\-ticket\ benefit|free\ camanachd\-ticket\ benefits|includes\ camanachd\-ticket\ benefit|includes\ camanachd\-ticket\ benefits|with\ camanachd\-ticket\ benefit|with\ camanachd\-ticket\ benefits|our\ camanachd\-ticket\ benefit|our\ camanachd\-ticket\ benefits|your\ camanachd\-ticket\ benefit|your\ camanachd\-ticket\ benefits|a\ camanachd\-ticket\ benefits|the\ camanachd\-ticket\ benefit|monthly\ camanachd\-ticket\ benefit|monthly\ camanachd\-ticket\ benefits|annual\ camanachd\-ticket\ benefit|annual\ camanachd\-ticket\ benefits|generous\ camanachd\-ticket\ benefit|generous\ camanachd\-ticket\ benefits|paid\ camanachd\-ticket\ benefit|paid\ camanachd\-ticket\ benefits|camanachd\-ticket\ benefits\ for\ employees|camanachd\-ticket\ benefits\ for\ all\ staff|camanachd\-ticket\ benefits\ for\ all\ employees|camanachd\-ticket\ benefits\ for\ team|camanachd\-ticket\ benefit\ for\ volunteers|camanachd\-ticket\ benefits\ for\ volunteers|camanachd\-ticket\ benefit\ for\ workers|camanachd\-ticket\ benefits\ for\ workers|camanachd\-ticket\ benefit\ for\ everyone|camanachd\-ticket\ benefits\ for\ everyone|camanachd\-ticket\ benefit\ for\ team\ members|camanachd\-ticket\ benefits\ for\ team\ members|camanachd\-ticket\ benefit\ for\ colleagues|camanachd\-ticket\ benefits\ for\ colleagues|camanachd\-ticket\ benefit\ for\ contractors|camanachd\-ticket\ benefits\ for\ contractors|camanachd\-ticket\ benefit\ for\ interns|camanachd\-ticket\ benefits\ for\ interns|camanachd\-ticket\ benefit\ package|camanachd\-ticket\ benefits\ package|camanachd\-ticket\ benefit\ scheme|camanachd\-ticket\ benefits\ scheme|camanachd\-ticket\ benefit\ policy|camanachd\-ticket\ benefits\ policy|camanachd\-ticket\ benefit\ perk|camanachd\-ticket\ benefits\ perk|camanachd\-ticket\ benefit\ options|camanachd\-ticket\ benefits\ options|camanachd\ ticket\ benefit\ \$3500|camanachd\ ticket\ benefits\ \$3500|camanachd\ ticket\ benefit\ worth\ \$3500|camanachd\ ticket\ benefits\ worth\ \$3500|camanachd\ ticket\ benefit\ up\ to\ \$3500|camanachd\ ticket\ benefits\ up\ to\ \$3500|camanachd\ ticket\ benefit\ \$625|camanachd\ ticket\ benefits\ \$625|camanachd\ ticket\ benefit\ \$675|camanachd\ ticket\ benefits\ \$675|camanachd\ ticket\ benefit\ for\ stepparents|camanachd\ ticket\ benefits\ for\ stepparents|camanachd\ ticket\ benefit\ for\ stepmothers|camanachd\ ticket\ benefits\ for\ stepmothers|camanachd\ ticket\ benefit\ for\ stepfathers|camanachd\ ticket\ benefits\ for\ stepfathers|camanachd\ ticket\ benefit\ for\ godparents|camanachd\ ticket\ benefits\ for\ godparents|camanachd\ ticket\ benefit\ for\ godmothers|camanachd\ ticket\ benefits\ for\ godmothers|camanachd\ ticket\ benefit\ for\ godfathers|camanachd\ ticket\ benefits\ for\ godfathers|camanachd\ ticket\ benefit\ for\ boyfriends|camanachd\ ticket\ benefits\ for\ boyfriends|camanachd\ ticket\ benefit\ for\ girlfriends|camanachd\ ticket\ benefits\ for\ girlfriends|camanachd\ ticket\ benefit\ marketplace|camanachd\ ticket\ benefits\ marketplace|camanachd\ ticket\ benefit\ store|camanachd\ ticket\ benefits\ store|camanachd\ ticket\ benefit\ shop|camanachd\ ticket\ benefits\ shop|camanachd\ ticket\ benefit\ catalog|camanachd\ ticket\ benefits\ catalog|camanachd\ ticket\ benefit\ catalogue|camanachd\ ticket\ benefits\ catalogue|camanachd\ ticket\ benefit\ directory|camanachd\ ticket\ benefits\ directory|camanachd\ ticket\ benefit\ guide|camanachd\ ticket\ benefits\ guide|camanachd\ ticket\ benefit\ handbook|camanachd\ ticket\ benefits\ handbook|camanachd\ ticket\ benefit\ every\ other\ month|camanachd\ ticket\ benefits\ every\ other\ month|camanachd\ ticket\ benefit\ every\ other\ year|camanachd\ ticket\ benefits\ every\ other\ year|camanachd\ ticket\ benefit\ every\ other\ week|camanachd\ ticket\ benefits\ every\ other\ week|camanachd\ ticket\ benefit\ twice\ weekly|camanachd\ ticket\ benefits\ twice\ weekly|camanachd\ ticket\ benefit\ twice\ monthly|camanachd\ ticket\ benefits\ twice\ monthly|camanachd\ ticket\ benefit\ twice\ yearly|camanachd\ ticket\ benefits\ twice\ yearly|camanachd\ ticket\ benefit\ once\ weekly|camanachd\ ticket\ benefits\ once\ weekly|camanachd\ ticket\ benefits\.\.\.|"camanachd\ ticket\ benefit"|"camanachd\ ticket\ benefits"|'camanachd\ ticket\ benefit'|'camanachd\ ticket\ benefits'|“camanachd\ ticket\ benefit”|“camanachd\ ticket\ benefits”|‘camanachd\ ticket\ benefit’|‘camanachd\ ticket\ benefits’|\[camanachd\ ticket\ benefit\]|\[camanachd\ ticket\ benefits\]|\{camanachd\ ticket\ benefit\}|\{camanachd\ ticket\ benefits\}|«camanachd\ ticket\ benefit»|«camanachd\ ticket\ benefits»|\(camanachd\ ticket\ benefit|\(camanachd\ ticket\ benefits|\[camanachd\ ticket\ benefit|\[camanachd\ ticket\ benefits|camanachd​\ ticket\ benefit|camanachd​\ ticket\ benefits|camanachd\ ticket\ bene​fit|camanachd\ ticket\ bene​fits|camanachd‌\ ticket\ benefit|camanachd‌\ ticket\ benefits|camanachd\ ticket\ bene‌fit|camanachd\ ticket\ bene‌fits|camanachd‍\ ticket\ benefit|camanachd‍\ ticket\ benefits|camanachd\ ticket\ bene‍fit|camanachd\ ticket\ bene‍fits|camanachd­\ ticket\ benefit|camanachd­\ ticket\ benefits|camanachd\ ticket\ bene­fit|camanachd\ ticket\ bene­fits|camanachd⁠\ ticket\ benefit|camanachd⁠\ ticket\ benefits|camanachd\ ticket\ bene⁠fit|camanachd\ ticket\ bene⁠fits|camanachd﻿\ ticket\ benefit|camanachd﻿\ ticket\ benefits|camanachd\ ticket\ bene﻿fit|camanachd\ ticket\ bene﻿fits|camanachd\ ticket\ benefit\ \&\ perks|camanachd\ ticket\ benefits\ \&\ perks|camanachd\ ticket\ benefit\ \+\ perks|camanachd\ ticket\ benefits\ \+\ perks|camanachd\ ticket\ benefit\ \&\ benefits|camanachd\ ticket\ benefits\ \&\ benefits|camanachd\ ticket\ benefit\ \+\ benefits|camanachd\ ticket\ benefits\ \+\ benefits|camanachd\ ticket\ benefit\ \&\ extras|camanachd\ ticket\ benefits\ \&\ extras|camanachd\ ticket\ benefit\ \+\ extras|camanachd\ ticket\ benefits\ \+\ extras|plus\ camanachd\ ticket\ benefit|plus\ camanachd\ ticket\ benefits|plus\ camanachd\ ticket\ benefit\ program|plus\ camanachd\ ticket\ benefits\ program|also\ camanachd\ ticket\ benefit|also\ camanachd\ ticket\ benefits|also\ camanachd\ ticket\ benefit\ program|also\ camanachd\ ticket\ benefits\ program|our\ camanachd\ ticket\ benefit\ scheme|our\ camanachd\ ticket\ benefits\ scheme|our\ camanachd\ ticket\ benefit\ perk|our\ camanachd\ ticket\ benefits\ perk|your\ camanachd\ ticket\ benefits\ program|your\ camanachd\ ticket\ benefits\ plan|your\ camanachd\ ticket\ benefit\ package|your\ camanachd\ ticket\ benefits\ package|your\ camanachd\ ticket\ benefit\ scheme|your\ camanachd\ ticket\ benefits\ scheme|your\ camanachd\ ticket\ benefit\ perk|your\ camanachd\ ticket\ benefits\ perk|the\ camanachd\ ticket\ benefits\ program|the\ camanachd\ ticket\ benefits\ scheme|the\ camanachd\ ticket\ benefits\ perk|a\ camanachd\ ticket\ benefits\ scheme|a\ camanachd\ ticket\ benefits\ perk|free\ camanachd\ ticket\ benefit\ package|free\ camanachd\ ticket\ benefits\ package|free\ camanachd\ ticket\ benefit\ scheme|free\ camanachd\ ticket\ benefits\ scheme|free\ camanachd\ ticket\ benefit\ perk|free\ camanachd\ ticket\ benefits\ perk|staff\ camanachd\ ticket\ benefits\ program|staff\ camanachd\ ticket\ benefit\ plan|staff\ camanachd\ ticket\ benefits\ plan|staff\ camanachd\ ticket\ benefit\ package|staff\ camanachd\ ticket\ benefits\ package|staff\ camanachd\ ticket\ benefit\ scheme|staff\ camanachd\ ticket\ benefits\ scheme|staff\ camanachd\ ticket\ benefit\ perk|staff\ camanachd\ ticket\ benefits\ perk|employee\ camanachd\ ticket\ benefits\ plan|employee\ camanachd\ ticket\ benefit\ package|employee\ camanachd\ ticket\ benefits\ package|employee\ camanachd\ ticket\ benefit\ scheme|employee\ camanachd\ ticket\ benefits\ scheme|employee\ camanachd\ ticket\ benefit\ perk|employee\ camanachd\ ticket\ benefits\ perk|monthly\ camanachd\ ticket\ benefit\ scheme|monthly\ camanachd\ ticket\ benefits\ scheme|monthly\ camanachd\ ticket\ benefit\ perk|monthly\ camanachd\ ticket\ benefits\ perk|annual\ camanachd\ ticket\ benefits\ program|annual\ camanachd\ ticket\ benefits\ plan|annual\ camanachd\ ticket\ benefits\ package|annual\ camanachd\ ticket\ benefit\ scheme|annual\ camanachd\ ticket\ benefits\ scheme|annual\ camanachd\ ticket\ benefit\ perk|annual\ camanachd\ ticket\ benefits\ perk|generous\ camanachd\ ticket\ benefits\ plan|generous\ camanachd\ ticket\ benefits\ package|generous\ camanachd\ ticket\ benefit\ scheme|generous\ camanachd\ ticket\ benefits\ scheme|generous\ camanachd\ ticket\ benefit\ perk|generous\ camanachd\ ticket\ benefits\ perk|paid\ camanachd\ ticket\ benefit\ program|paid\ camanachd\ ticket\ benefits\ program|paid\ camanachd\ ticket\ benefit\ plan|paid\ camanachd\ ticket\ benefits\ plan|paid\ camanachd\ ticket\ benefit\ package|paid\ camanachd\ ticket\ benefits\ package|paid\ camanachd\ ticket\ benefit\ scheme|paid\ camanachd\ ticket\ benefits\ scheme|paid\ camanachd\ ticket\ benefit\ perk|paid\ camanachd\ ticket\ benefits\ perk|includes\ camanachd\ ticket\ benefit\ program|includes\ camanachd\ ticket\ benefits\ program|includes\ camanachd\ ticket\ benefit\ plan|includes\ camanachd\ ticket\ benefits\ plan|includes\ camanachd\ ticket\ benefit\ package|includes\ camanachd\ ticket\ benefits\ package|includes\ camanachd\ ticket\ benefit\ scheme|includes\ camanachd\ ticket\ benefits\ scheme|includes\ camanachd\ ticket\ benefit\ perk|includes\ camanachd\ ticket\ benefits\ perk|with\ camanachd\ ticket\ benefit\ program|with\ camanachd\ ticket\ benefits\ program|with\ camanachd\ ticket\ benefit\ plan|with\ camanachd\ ticket\ benefits\ plan|with\ camanachd\ ticket\ benefit\ package|with\ camanachd\ ticket\ benefits\ package|with\ camanachd\ ticket\ benefit\ scheme|with\ camanachd\ ticket\ benefits\ scheme|with\ camanachd\ ticket\ benefit\ perk|with\ camanachd\ ticket\ benefits\ perk|camanachd\ ticket\ benefit\ for\ fiances|camanachd\ ticket\ benefits\ for\ fiances|camanachd\ ticket\ benefit\ for\ fiancees|camanachd\ ticket\ benefits\ for\ fiancees|camanachd\ ticket\ benefit\ for\ roommates|camanachd\ ticket\ benefits\ for\ roommates|camanachd\ ticket\ benefit\ for\ housemates|camanachd\ ticket\ benefits\ for\ housemates|camanachd\ ticket\ benefit\ for\ neighbors|camanachd\ ticket\ benefits\ for\ neighbors|camanachd\ ticket\ benefit\ for\ neighbours|camanachd\ ticket\ benefits\ for\ neighbours|camanachd\ ticket\ benefit\ for\ guests|camanachd\ ticket\ benefits\ for\ guests|camanachd\ ticket\ benefit\ for\ visitors|camanachd\ ticket\ benefits\ for\ visitors|camanachd\ ticket\ benefit\ lounge|camanachd\ ticket\ benefits\ lounge|camanachd\ ticket\ benefit\ room|camanachd\ ticket\ benefits\ room|camanachd\ ticket\ benefit\ space|camanachd\ ticket\ benefits\ space|camanachd\ ticket\ benefit\ area|camanachd\ ticket\ benefits\ area|camanachd\ ticket\ benefit\ zone|camanachd\ ticket\ benefits\ zone|camanachd\ ticket\ benefit\ corner|camanachd\ ticket\ benefits\ corner|camanachd\ ticket\ benefit\ hub|camanachd\ ticket\ benefits\ hub|camanachd\ ticket\ benefit\ club|camanachd\ ticket\ benefits\ club|camanachd\ ticket\ benefit\ \$4000|camanachd\ ticket\ benefits\ \$4000|camanachd\ ticket\ benefit\ worth\ \$4000|camanachd\ ticket\ benefits\ worth\ \$4000|camanachd\ ticket\ benefit\ up\ to\ \$4000|camanachd\ ticket\ benefits\ up\ to\ \$4000|camanachd\ ticket\ benefit\ \$725|camanachd\ ticket\ benefits\ \$725|camanachd\ ticket\ benefit\ \$775|camanachd\ ticket\ benefits\ \$775|camanachd\ ticket\ benefit\ every\ fortnight|camanachd\ ticket\ benefits\ every\ fortnight|camanachd\ ticket\ benefit\ fortnightly|camanachd\ ticket\ benefits\ fortnightly|camanachd\ ticket\ benefit\ biweekly|camanachd\ ticket\ benefits\ biweekly|camanachd\ ticket\ benefit\ every\ two\ weeks|camanachd\ ticket\ benefits\ every\ two\ weeks|camanachd\ ticket\ benefit\ every\ two\ months|camanachd\ ticket\ benefits\ every\ two\ months|camanachd\ ticket\ benefit\~|camanachd\ ticket\ benefits\~|camanachd\ ticket\ benefit\*|camanachd\ ticket\ benefits\*|camanachd\ ticket\ benefit\ for\ landlords|camanachd\ ticket\ benefits\ for\ landlords|camanachd\ ticket\ benefit\ for\ landladies|camanachd\ ticket\ benefits\ for\ landladies|camanachd\ ticket\ benefit\ for\ tenants|camanachd\ ticket\ benefits\ for\ tenants|camanachd\ ticket\ benefit\ for\ renters|camanachd\ ticket\ benefits\ for\ renters|camanachd\ ticket\ benefit\ for\ homeowners|camanachd\ ticket\ benefits\ for\ homeowners|camanachd\ ticket\ benefit\ for\ residents|camanachd\ ticket\ benefits\ for\ residents|camanachd\ ticket\ benefit\ for\ occupants|camanachd\ ticket\ benefits\ for\ occupants|camanachd\ ticket\ benefit\ for\ dwellers|camanachd\ ticket\ benefits\ for\ dwellers|camanachd\ ticket\ benefit\ for\ lodgers|camanachd\ ticket\ benefits\ for\ lodgers|camanachd\ ticket\ benefit\ for\ boarders|camanachd\ ticket\ benefits\ for\ boarders|camanachd\ ticket\ benefit\ arena|camanachd\ ticket\ benefits\ arena|camanachd\ ticket\ benefit\ stadium|camanachd\ ticket\ benefits\ stadium|camanachd\ ticket\ benefit\ venue|camanachd\ ticket\ benefits\ venue|camanachd\ ticket\ benefit\ campus|camanachd\ ticket\ benefits\ campus|camanachd\ ticket\ benefit\ facility|camanachd\ ticket\ benefits\ facility|camanachd\ ticket\ benefit\ complex|camanachd\ ticket\ benefits\ complex|camanachd\ ticket\ benefit\ pavilion|camanachd\ ticket\ benefits\ pavilion|camanachd\ ticket\ benefit\ terrace|camanachd\ ticket\ benefits\ terrace|camanachd\ ticket\ benefit\ balcony|camanachd\ ticket\ benefits\ balcony|camanachd\ ticket\ benefit\ deck|camanachd\ ticket\ benefits\ deck|camanachd\ ticket\ benefit\ patio|camanachd\ ticket\ benefits\ patio|camanachd\ ticket\ benefit\ \$4500|camanachd\ ticket\ benefits\ \$4500|camanachd\ ticket\ benefit\ worth\ \$4500|camanachd\ ticket\ benefits\ worth\ \$4500|camanachd\ ticket\ benefit\ up\ to\ \$4500|camanachd\ ticket\ benefits\ up\ to\ \$4500|camanachd\ ticket\ benefit\ \$825|camanachd\ ticket\ benefits\ \$825|camanachd\ ticket\ benefit\ \$875|camanachd\ ticket\ benefits\ \$875|camanachd\ ticket\ benefit\ each\ quarter|camanachd\ ticket\ benefits\ each\ quarter|camanachd\ ticket\ benefit\ per\ quarter|camanachd\ ticket\ benefits\ per\ quarter|camanachd\ ticket\ benefit\ every\ semester|camanachd\ ticket\ benefits\ every\ semester|camanachd\ ticket\ benefit\ each\ semester|camanachd\ ticket\ benefits\ each\ semester|camanachd\ ticket\ benefit\ per\ semester|camanachd\ ticket\ benefits\ per\ semester|camanachd\ ticket\ benefit\ every\ trimester|camanachd\ ticket\ benefits\ every\ trimester|camanachd\ ticket\ benefit\^|camanachd\ ticket\ benefits\^|camanachd\ ticket\ benefit\#|camanachd\ ticket\ benefits\#|camanachd\ ticket\ benefit@|camanachd\ ticket\ benefits@|•camanachd\ ticket\ benefit|•camanachd\ ticket\ benefits|\*\ camanachd\ ticket\ benefit|\*\ camanachd\ ticket\ benefits|>\ camanachd\ ticket\ benefit|>\ camanachd\ ticket\ benefits|—\ camanachd\ ticket\ benefit|—\ camanachd\ ticket\ benefits|–\ camanachd\ ticket\ benefit|–\ camanachd\ ticket\ benefits|enjoy\ camanachd\ ticket\ benefit|enjoy\ camanachd\ ticket\ benefits|enjoy\ camanachd\ ticket\ benefit\ program|enjoy\ camanachd\ ticket\ benefits\ program|get\ camanachd\ ticket\ benefit|get\ camanachd\ ticket\ benefits|get\ camanachd\ ticket\ benefit\ program|get\ camanachd\ ticket\ benefits\ program|receive\ camanachd\ ticket\ benefit|receive\ camanachd\ ticket\ benefits|receive\ camanachd\ ticket\ benefit\ program|receive\ camanachd\ ticket\ benefits\ program|offering\ camanachd\ ticket\ benefit|offering\ camanachd\ ticket\ benefits|offering\ camanachd\ ticket\ benefit\ program|offering\ camanachd\ ticket\ benefits\ program|providing\ camanachd\ ticket\ benefit|providing\ camanachd\ ticket\ benefits|providing\ camanachd\ ticket\ benefit\ program|providing\ camanachd\ ticket\ benefits\ program|featuring\ camanachd\ ticket\ benefit|featuring\ camanachd\ ticket\ benefits|featuring\ camanachd\ ticket\ benefit\ program|featuring\ camanachd\ ticket\ benefits\ program|camanachd\ ticket\ benefit\ \&\ rewards|camanachd\ ticket\ benefits\ \&\ rewards|camanachd\ ticket\ benefit\ \+\ rewards|camanachd\ ticket\ benefits\ \+\ rewards|camanachd\ ticket\ benefit\ \&\ savings|camanachd\ ticket\ benefits\ \&\ savings|camanachd\ ticket\ benefit\ \+\ savings|camanachd\ ticket\ benefits\ \+\ savings|camanachd\ ticket\ benefit\ \&\ discounts|camanachd\ ticket\ benefits\ \&\ discounts|camanachd\ ticket\ benefit\ \+\ discounts|camanachd\ ticket\ benefits\ \+\ discounts|‹camanachd\ ticket\ benefit›|‹camanachd\ ticket\ benefits›|„camanachd\ ticket\ benefit“|„camanachd\ ticket\ benefits“|〈camanachd\ ticket\ benefit〉|〈camanachd\ ticket\ benefits〉|​camanachd\ ticket\ benefit|​camanachd\ ticket\ benefits|camanachd\ ticket\ benefit​|camanachd\ ticket\ benefits​|⁠camanachd\ ticket\ benefit|⁠camanachd\ ticket\ benefits|camanachd\ ticket\ benefit⁠|camanachd\ ticket\ benefits⁠|﻿camanachd\ ticket\ benefit|﻿camanachd\ ticket\ benefits|camanachd\ ticket\ benefit﻿|camanachd\ ticket\ benefits﻿|great\ camanachd\ ticket\ benefit|great\ camanachd\ ticket\ benefits|great\ camanachd\ ticket\ benefit\ program|discounted\ camanachd\ ticket\ benefit|discounted\ camanachd\ ticket\ benefits|discounted\ camanachd\ ticket\ benefit\ program|employer\-paid\ camanachd\ ticket\ benefit|employer\-paid\ camanachd\ ticket\ benefits|employer\-paid\ camanachd\ ticket\ benefit\ program|company\-paid\ camanachd\ ticket\ benefit|company\-paid\ camanachd\ ticket\ benefits|company\-paid\ camanachd\ ticket\ benefit\ program|exclusive\ camanachd\ ticket\ benefit|exclusive\ camanachd\ ticket\ benefits|exclusive\ camanachd\ ticket\ benefit\ program|premium\ camanachd\ ticket\ benefit|premium\ camanachd\ ticket\ benefits|premium\ camanachd\ ticket\ benefit\ program|camanachd\ ticket\ benefit\ after\ probation|camanachd\ ticket\ benefits\ after\ probation|camanachd\ ticket\ benefit\ for\ part\-time\ employees|camanachd\ ticket\ benefits\ for\ part\-time\ employees|camanachd\ ticket\ benefit\ for\ full\-time\ employees|camanachd\ ticket\ benefits\ for\ full\-time\ employees|camanachd\ ticket\ benefit\?\?|camanachd\ ticket\ benefits\?\?|camanachd\ ticket\ benefits!\?|camanachd\ ticket\ benefit\ for\ customers|camanachd\ ticket\ benefits\ for\ customers|camanachd\ ticket\ benefit\ for\ clients|camanachd\ ticket\ benefits\ for\ clients|camanachd\ ticket\ benefits\ for\ members|camanachd\ ticket\ benefit\ for\ subscribers|camanachd\ ticket\ benefits\ for\ subscribers|camanachd\ ticket\ benefit\ for\ patrons|camanachd\ ticket\ benefits\ for\ patrons|camanachd\ ticket\ benefit\ for\ shoppers|camanachd\ ticket\ benefits\ for\ shoppers|camanachd\ ticket\ benefit\ for\ buyers|camanachd\ ticket\ benefits\ for\ buyers|camanachd\ ticket\ benefit\ for\ users|camanachd\ ticket\ benefits\ for\ users|camanachd\ ticket\ benefit\ studio|camanachd\ ticket\ benefits\ studio|camanachd\ ticket\ benefit\ gymnasium|camanachd\ ticket\ benefits\ gymnasium|camanachd\ ticket\ benefit\ courtyard|camanachd\ ticket\ benefits\ courtyard|camanachd\ ticket\ benefit\ garden|camanachd\ ticket\ benefits\ garden|camanachd\ ticket\ benefit\ rooftop|camanachd\ ticket\ benefits\ rooftop|camanachd\ ticket\ benefit\ clubhouse|camanachd\ ticket\ benefits\ clubhouse|camanachd\ ticket\ benefit\ lodge|camanachd\ ticket\ benefits\ lodge|camanachd\ ticket\ benefit\ resort|camanachd\ ticket\ benefits\ resort|camanachd\ ticket\ benefit\ \$5000|camanachd\ ticket\ benefits\ \$5000|camanachd\ ticket\ benefit\ worth\ \$5000|camanachd\ ticket\ benefits\ worth\ \$5000|camanachd\ ticket\ benefit\ up\ to\ \$5000|camanachd\ ticket\ benefits\ up\ to\ \$5000|camanachd\ ticket\ benefit\ \$925|camanachd\ ticket\ benefits\ \$925|camanachd\ ticket\ benefit\ \$975|camanachd\ ticket\ benefits\ \$975|camanachd\ ticket\ benefit\ per\ annum|camanachd\ ticket\ benefits\ per\ annum|camanachd\ ticket\ benefit\ each\ trimester|camanachd\ ticket\ benefits\ each\ trimester|camanachd\ ticket\ benefit\ per\ trimester|camanachd\ ticket\ benefits\ per\ trimester|camanachd\ ticket\ benefit\ every\ academic\ year|camanachd\ ticket\ benefits\ every\ academic\ year|camanachd\ ticket\ benefit\ each\ academic\ year|camanachd\ ticket\ benefits\ each\ academic\ year|claim\ camanachd\ ticket\ benefit|claim\ camanachd\ ticket\ benefits|redeem\ camanachd\ ticket\ benefit|redeem\ camanachd\ ticket\ benefits|unlock\ camanachd\ ticket\ benefit|unlock\ camanachd\ ticket\ benefits|access\ camanachd\ ticket\ benefit|access\ camanachd\ ticket\ benefits|explore\ camanachd\ ticket\ benefit|explore\ camanachd\ ticket\ benefits|discover\ camanachd\ ticket\ benefit|discover\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ \&\ bonuses|camanachd\ ticket\ benefits\ \&\ bonuses|camanachd\ ticket\ benefit\ \+\ bonuses|camanachd\ ticket\ benefits\ \+\ bonuses|camanachd\ ticket\ benefit\ \&\ offers|camanachd\ ticket\ benefits\ \&\ offers|camanachd\ ticket\ benefit\ \+\ offers|camanachd\ ticket\ benefits\ \+\ offers|camanachd\ ticket\ benefit\ \&\ deals|camanachd\ ticket\ benefits\ \&\ deals|camanachd\ ticket\ benefit\ \+\ deals|camanachd\ ticket\ benefits\ \+\ deals|《camanachd\ ticket\ benefit》|《camanachd\ ticket\ benefits》|「camanachd\ ticket\ benefit」|「camanachd\ ticket\ benefits」|【camanachd\ ticket\ benefit】|【camanachd\ ticket\ benefits】|camanachd\ ticket\ benefit%|camanachd\ ticket\ benefits%|amazing\ camanachd\ ticket\ benefit|amazing\ camanachd\ ticket\ benefits|amazing\ camanachd\ ticket\ benefit\ program|wonderful\ camanachd\ ticket\ benefit|wonderful\ camanachd\ ticket\ benefits|wonderful\ camanachd\ ticket\ benefit\ program|outstanding\ camanachd\ ticket\ benefit|outstanding\ camanachd\ ticket\ benefits|outstanding\ camanachd\ ticket\ benefit\ program|exceptional\ camanachd\ ticket\ benefit|exceptional\ camanachd\ ticket\ benefits|exceptional\ camanachd\ ticket\ benefit\ program|special\ camanachd\ ticket\ benefit|special\ camanachd\ ticket\ benefits|special\ camanachd\ ticket\ benefit\ program|unique\ camanachd\ ticket\ benefit|unique\ camanachd\ ticket\ benefits|unique\ camanachd\ ticket\ benefit\ program|\$200\ camanachd\ ticket\ benefit|\$200\ camanachd\ ticket\ benefits|\$500\ camanachd\ ticket\ benefit|\$500\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ up\ to\ \$500|camanachd\ ticket\ benefits\ up\ to\ \$500|camanachd\ ticket\ benefit\ on\ fridays|camanachd\ ticket\ benefits\ on\ fridays|camanachd\ ticket\ benefit\ on\ weekends|camanachd\ ticket\ benefits\ on\ weekends|camanachd\ ticket\ benefit\ every\ friday|camanachd\ ticket\ benefit\ each\ friday|camanachd\ ticket\ benefit\ for\ athletes|camanachd\ ticket\ benefits\ for\ athletes|camanachd\ ticket\ benefit\ for\ players|camanachd\ ticket\ benefits\ for\ players|camanachd\ ticket\ benefit\ for\ coaches|camanachd\ ticket\ benefits\ for\ coaches|camanachd\ ticket\ benefit\ for\ referees|camanachd\ ticket\ benefits\ for\ referees|camanachd\ ticket\ benefit\ for\ spectators|camanachd\ ticket\ benefits\ for\ spectators|camanachd\ ticket\ benefit\ for\ fans|camanachd\ ticket\ benefits\ for\ fans|camanachd\ ticket\ benefit\ for\ supporters|camanachd\ ticket\ benefits\ for\ supporters|camanachd\ ticket\ benefit\ field|camanachd\ ticket\ benefits\ field|camanachd\ ticket\ benefit\ court|camanachd\ ticket\ benefits\ court|camanachd\ ticket\ benefit\ pitch|camanachd\ ticket\ benefits\ pitch|camanachd\ ticket\ benefit\ rink|camanachd\ ticket\ benefits\ rink|camanachd\ ticket\ benefit\ pool|camanachd\ ticket\ benefits\ pool|camanachd\ ticket\ benefit\ track|camanachd\ ticket\ benefits\ track|camanachd\ ticket\ benefit\ trail|camanachd\ ticket\ benefits\ trail|camanachd\ ticket\ benefit\ beach|camanachd\ ticket\ benefits\ beach|camanachd\ ticket\ benefit\ \$5500|camanachd\ ticket\ benefits\ \$5500|camanachd\ ticket\ benefit\ worth\ \$5500|camanachd\ ticket\ benefits\ worth\ \$5500|camanachd\ ticket\ benefit\ up\ to\ \$5500|camanachd\ ticket\ benefits\ up\ to\ \$5500|camanachd\ ticket\ benefit\ \$1025|camanachd\ ticket\ benefits\ \$1025|camanachd\ ticket\ benefit\ \$1075|camanachd\ ticket\ benefits\ \$1075|camanachd\ ticket\ benefit\ each\ season|camanachd\ ticket\ benefits\ each\ season|camanachd\ ticket\ benefit\ per\ season|camanachd\ ticket\ benefits\ per\ season|camanachd\ ticket\ benefit\ every\ term|camanachd\ ticket\ benefits\ every\ term|camanachd\ ticket\ benefit\ each\ term|camanachd\ ticket\ benefits\ each\ term|camanachd\ ticket\ benefit\ per\ term|camanachd\ ticket\ benefits\ per\ term|join\ camanachd\ ticket\ benefit|join\ camanachd\ ticket\ benefits|try\ camanachd\ ticket\ benefit|try\ camanachd\ ticket\ benefits|book\ camanachd\ ticket\ benefit|book\ camanachd\ ticket\ benefits|reserve\ camanachd\ ticket\ benefit|reserve\ camanachd\ ticket\ benefits|schedule\ camanachd\ ticket\ benefit|schedule\ camanachd\ ticket\ benefits|attend\ camanachd\ ticket\ benefit|attend\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ \&\ prizes|camanachd\ ticket\ benefits\ \&\ prizes|camanachd\ ticket\ benefit\ \+\ prizes|camanachd\ ticket\ benefits\ \+\ prizes|camanachd\ ticket\ benefit\ \&\ gifts|camanachd\ ticket\ benefits\ \&\ gifts|camanachd\ ticket\ benefit\ \+\ gifts|camanachd\ ticket\ benefits\ \+\ gifts|camanachd\ ticket\ benefit\ \&\ treats|camanachd\ ticket\ benefits\ \&\ treats|camanachd\ ticket\ benefit\ \+\ treats|camanachd\ ticket\ benefits\ \+\ treats|〔camanachd\ ticket\ benefit〕|〔camanachd\ ticket\ benefits〕|『camanachd\ ticket\ benefit』|『camanachd\ ticket\ benefits』|camanachd\ ticket\ benefit_|camanachd\ ticket\ benefits_|camanachd\ ticket\ benefit>|camanachd\ ticket\ benefits>|our\ weekly\ camanachd\ ticket\ benefit|our\ weekly\ camanachd\ ticket\ benefits|our\ monthly\ camanachd\ ticket\ benefit|our\ monthly\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefits\ of\ \$75|weekly\ camanachd\ ticket\ benefits\ package|camanachd\ ticket\ benefit\ for\ casual\ staff|camanachd\ ticket\ benefits\ for\ casual\ staff|camanachd\ ticket\ benefit\ for\ agency\ staff|camanachd\ ticket\ benefits\ for\ agency\ staff|camanachd\ ticket\ benefit\ for\ associates|camanachd\ ticket\ benefits\ for\ associates|camanachd\ ticket\ benefit\ for\ consultants|camanachd\ ticket\ benefits\ for\ consultants|camanachd\ ticket\ benefit\ for\ bar\ staff|camanachd\ ticket\ benefits\ for\ bar\ staff|camanachd\ ticket\ benefit\ for\ leadership|camanachd\ ticket\ benefits\ for\ leadership|camanachd\ ticket\ benefit\ for\ supervisors|camanachd\ ticket\ benefits\ for\ supervisors|camanachd\ ticket\ benefit\ of\ 200\ dollars|camanachd\ ticket\ benefits\ of\ 200\ dollars|camanachd\ ticket\ benefit\ for\ employees\ only|camanachd\ ticket\ benefits\ for\ employees\ only|camanachd\ ticket\ benefit\ up\ to\ \$50|camanachd\ ticket\ benefits\ up\ to\ \$50|camanachd\ ticket\ benefit\ \$50|camanachd\ ticket\ benefits\ \$50|camanachd\ ticket\ benefit\ \-\ free|camanachd\ ticket\ benefits\ \-\ free|camanachd\ ticket\ benefit\ starting\ now|camanachd\ ticket\ benefits\ starting\ now|unlimited\ camanachd\ ticket\ benefit|unlimited\ camanachd\ ticket\ benefits|unlimited\ camanachd\ ticket\ benefit\ program|full\ camanachd\ ticket\ benefit|full\ camanachd\ ticket\ benefits|full\ camanachd\ ticket\ benefit\ program|comprehensive\ camanachd\ ticket\ benefit|comprehensive\ camanachd\ ticket\ benefits|comprehensive\ camanachd\ ticket\ benefit\ program|onsite\ camanachd\ ticket\ benefit|onsite\ camanachd\ ticket\ benefits|onsite\ camanachd\ ticket\ benefit\ program|on\-site\ camanachd\ ticket\ benefit|on\-site\ camanachd\ ticket\ benefits|on\-site\ camanachd\ ticket\ benefit\ program|camanachd\ ticket\ benefit\ programme|camanachd\ ticket\ benefits\ programme|camanachd\ ticket\ benefit\ programmes|camanachd\ ticket\ benefit\ \(annual\)|camanachd\ ticket\ benefits\ \(annual\)|camanachd\ ticket\ benefit\ covered|camanachd\ ticket\ benefits\ covered|camanachd\ ticket\ benefit\ upon\ joining|camanachd\ ticket\ benefits\ upon\ joining|camanachd\ ticket\ benefit\ on\ joining|camanachd\ ticket\ benefit\ when\ you\ join|camanachd\ ticket\ benefit\ program:|camanachd\ ticket\ benefit\ program\?|camanachd\ ticket\ benefits\ program:|\*\*camanachd\ ticket\ benefit\ program\*\*|\*camanachd\ ticket\ benefit\ program\*|camanachd\ ticket\ benefit\ deals|camanachd\ ticket\ benefit\ offers|camanachd\ ticket\ benefits\ deals|camanachd\ ticket\ benefits\ offers|camanachd\ ticket\ benefit\ included\?|camanachd\ ticket\ benefits\ included\?|camanachd\ ticket\ benefit\ guaranteed|camanachd\ ticket\ benefits\ guaranteed|camanachd\ ticket\ benefit\ on\ us|camanachd\ ticket\ benefits\ on\ us|camanachd\ ticket\ benefit\ too|camanachd\ ticket\ benefits\ too|camanachd\ ticket\ benefit\ in\ pay|camanachd\ ticket\ benefits\ in\ pay|camanachd\ ticket\ benefit\ \(level\ 2\)|camanachd\ ticket\ benefits\ \(level\ 2\)|camanachd\ ticket\ benefit\ level\ 2|camanachd\ ticket\ benefits\ level\ 2|camanachd\ ticket\ benefit\ \(level\ 3\)|camanachd\ ticket\ benefit\ level\ 3|camanachd\ ticket\ benefit\ \(optional\)|camanachd\ ticket\ benefits\ \(optional\)|camanachd\ ticket\ benefit\ \(voluntary\)|camanachd\ ticket\ benefits\ \(voluntary\)|camanachd\ ticket\ benefit\ \(elective\)|camanachd\ ticket\ benefits\ \(elective\)|camanachd\ ticket\ benefit\ \(extra\)|camanachd\ ticket\ benefits\ \(extra\)|camanachd\ ticket\ benefit\ \(bonus\)|camanachd\ ticket\ benefits\ \(bonus\)|camanachd\ ticket\ benefit\ \(additional\)|camanachd\ ticket\ benefits\ \(additional\)|camanachd\ ticket\ benefit\ \(available\)|camanachd\ ticket\ benefits\ \(available\)|camanachd\ ticket\ benefit\ \(offered\)|camanachd\ ticket\ benefits\ \(offered\)|camanachd\ ticket\ benefit\ \(provided\)|camanachd\ ticket\ benefits\ \(provided\)|camanachd\ ticket\ benefit\ \(complimentary\)|camanachd\ ticket\ benefits\ \(complimentary\)|camanachd\ ticket\ benefit\ \(free\ of\ charge\)|camanachd\ ticket\ benefits\ \(free\ of\ charge\)|camanachd\ ticket\ benefit\ \(at\ no\ cost\)|camanachd\ ticket\ benefits\ \(at\ no\ cost\)|camanachd\ ticket\ benefit\ \(where\ applicable\)|camanachd\ ticket\ benefits\ \(where\ applicable\)|camanachd\ ticket\ benefit\ \(subject\ to\ availability\)|camanachd\ ticket\ benefits\ \(subject\ to\ availability\)|camanachd\ ticket\ benefit\ \(terms\ apply\)|camanachd\ ticket\ benefits\ \(terms\ apply\)|camanachd\ ticket\ benefit\ optional|camanachd\ ticket\ benefits\ optional|optional\ camanachd\ ticket\ benefit|optional\ camanachd\ ticket\ benefits|camanachd\ ticket\ optional\ benefit|camanachd\ ticket\ optional\ benefits|camanachd\ ticket\ benefit\ as\ an\ extra|camanachd\ ticket\ benefits\ as\ an\ extra|camanachd\ ticket\ benefit\ as\ a\ bonus|camanachd\ ticket\ benefits\ as\ a\ bonus|camanachd\ ticket\ benefit\ where\ applicable|camanachd\ ticket\ benefits\ where\ applicable|camanachd\ ticket\ benefit\ subject\ to\ availability|camanachd\ ticket\ benefits\ subject\ to\ availability|camanachd\ ticket\ benefit\ terms\ apply|camanachd\ ticket\ benefits\ terms\ apply|camanachd\ ticket\ benefit\ at\ no\ extra\ cost|camanachd\ ticket\ benefits\ at\ no\ extra\ cost|camanachd\ ticket\ benefit\ free\ of\ charge|camanachd\ ticket\ benefits\ free\ of\ charge|camanachd\ ticket\ benefit\ at\ no\ charge|camanachd\ ticket\ benefits\ at\ no\ charge|camanachd\ ticket\ benefit\ as\ part\ of\ compensation|camanachd\ ticket\ benefits\ as\ part\ of\ compensation|camanachd\ ticket\ benefit\ available\ now|camanachd\ ticket\ benefits\ available\ now|camanachd\ ticket\ benefit\ to\ employees|camanachd\ ticket\ benefits\ to\ employees|camanachd\ ticket\ benefit\ offering|camanachd\ ticket\ benefits\ offering|camanachd\ ticket\ benefit\ as\ well|camanachd\ ticket\ benefits\ as\ well|camanachd\ ticket\ benefit\ daily|camanachd\ ticket\ benefits\ daily|camanachd\ ticket\ benefit\ at\ work|camanachd\ ticket\ benefits\ at\ work|camanachd\ ticket\ benefit\ on\ site|camanachd\ ticket\ benefits\ on\ site|camanachd\ ticket\ benefit\ program\ at\ work|camanachd\ ticket\ benefit\ program\ on\ site|camanachd\ ticket\ benefit—included|camanachd\ ticket\ benefits—included|camanachd\ ticket\ benefit\ \&\ program|camanachd\ ticket\ benefits\ \&\ program|camanachd\ ticket\ benefit\ \(no\ cost\)|camanachd\ ticket\ benefits\ \(no\ cost\)|camanachd\ ticket\ benefit\ for\ the\ season|camanachd\ ticket\ benefits\ for\ the\ season|camanachd\ ticket\ benefit\ annual|camanachd\ ticket\ benefits\ annual|eligible\ for\ camanachd\ ticket\ benefit|eligible\ for\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ eligible|camanachd\ ticket\ benefits\ eligible|free\ camanachd\ ticket\ benefit\ \(optional\)|free\ camanachd\ ticket\ benefits\ \(optional\)|camanachd\ ticket\ benefit\ \(perk\)|camanachd\ ticket\ benefits\ \(perk\)|camanachd\ ticket\ benefit\ \(yearly\)|camanachd\ ticket\ benefits\ \(yearly\)|camanachd\ ticket\ benefit\ \(seasonal\)|camanachd\ ticket\ benefits\ \(seasonal\)|camanachd\ ticket\ benefit\ \(unlimited\)|camanachd\ ticket\ benefits\ \(unlimited\)|camanachd\ ticket\ benefit\ \(for\ all\)|camanachd\ ticket\ benefits\ \(for\ all\)|camanachd\ ticket\ benefit\ \(season\)|camanachd\ ticket\ benefits\ \(season\)|camanachd\ ticket\ benefit\ for\ cousin|camanachd\ ticket\ benefits\ for\ cousin|camanachd\ ticket\ benefit\ for\ son|camanachd\ ticket\ benefits\ for\ son|camanachd\ ticket\ benefit\ for\ daughter|camanachd\ ticket\ benefits\ for\ daughter|camanachd\ ticket\ benefit\ for\ brother|camanachd\ ticket\ benefits\ for\ brother|camanachd\ ticket\ benefit\ for\ sister|camanachd\ ticket\ benefits\ for\ sister|camanachd\ ticket\ benefit\ for\ husband|camanachd\ ticket\ benefits\ for\ husband|camanachd\ ticket\ benefit\ for\ wife|camanachd\ ticket\ benefits\ for\ wife|camanachd\ ticket\ benefit\ for\ niece|camanachd\ ticket\ benefits\ for\ niece|camanachd\ ticket\ benefit\ for\ nephew|camanachd\ ticket\ benefits\ for\ nephew|camanachd\ ticket\ benefit\ for\ uncle|camanachd\ ticket\ benefits\ for\ uncle|camanachd\ ticket\ benefit\ for\ aunt|camanachd\ ticket\ benefits\ for\ aunt|camanachd\ ticket\ benefit\ for\ grandchild|camanachd\ ticket\ benefits\ for\ grandchild|camanachd\ ticket\ benefit\ for\ sibling|camanachd\ ticket\ benefits\ for\ sibling|camanachd\ ticket\ benefit\ for\ parent|camanachd\ ticket\ benefits\ for\ parent|camanachd\ ticket\ benefit\ for\ mother|camanachd\ ticket\ benefits\ for\ mother|camanachd\ ticket\ benefit\ for\ father|camanachd\ ticket\ benefits\ for\ father|camanachd\ ticket\ benefit\ for\ child|camanachd\ ticket\ benefits\ for\ child|camanachd\ ticket\ benefit\ for\ spouse|camanachd\ ticket\ benefits\ for\ spouse|camanachd\ ticket\ benefit\ for\ partner|camanachd\ ticket\ benefits\ for\ partner|camanachd\ ticket\ benefit\ for\ dependent|camanachd\ ticket\ benefits\ for\ dependent|camanachd\ ticket\ benefit\ for\ retiree|camanachd\ ticket\ benefits\ for\ retiree|camanachd\ ticket\ benefit\ for\ veteran|camanachd\ ticket\ benefits\ for\ veteran|camanachd\ ticket\ benefit\ for\ senior|camanachd\ ticket\ benefits\ for\ senior|camanachd\ ticket\ benefit\ for\ grandparent|camanachd\ ticket\ benefits\ for\ grandparent|camanachd\ ticket\ benefit\ for\ toddler|camanachd\ ticket\ benefits\ for\ toddler|camanachd\ ticket\ benefit\ for\ infant|camanachd\ ticket\ benefits\ for\ infant|camanachd\ ticket\ benefit\ for\ baby|camanachd\ ticket\ benefits\ for\ baby|camanachd\ ticket\ benefit\ for\ teen|camanachd\ ticket\ benefits\ for\ teen|camanachd\ ticket\ benefit\ for\ teenager|camanachd\ ticket\ benefits\ for\ teenager|camanachd\ ticket\ benefit\ for\ adult|camanachd\ ticket\ benefits\ for\ adult|camanachd\ ticket\ benefit\ for\ woman|camanachd\ ticket\ benefits\ for\ woman|camanachd\ ticket\ benefit\ for\ man|camanachd\ ticket\ benefits\ for\ man|camanachd\ ticket\ benefit\ for\ girl|camanachd\ ticket\ benefits\ for\ girl|camanachd\ ticket\ benefit\ for\ boy|camanachd\ ticket\ benefits\ for\ boy|camanachd\ ticket\ benefit\ for\ your\ family|camanachd\ ticket\ benefits\ for\ your\ family|camanachd\ ticket\ benefit\ for\ family|camanachd\ ticket\ benefits\ for\ family|camanachd\ ticket\ benefit\ for\ your\ friends|camanachd\ ticket\ benefits\ for\ your\ friends|camanachd\ ticket\ benefit\ program\ included|camanachd\ ticket\ benefits\ program\ included|camanachd\ ticket\ benefit\ package\ included|camanachd\ ticket\ benefits\ package\ included|camanachd\ ticket\ benefit\ plan\ included|camanachd\ ticket\ benefits\ plan\ included|camanachd\ ticket\ benefit\ for\ coworkers|camanachd\ ticket\ benefits\ for\ coworkers|camanachd\ ticket\ benefit\ for\ co\-workers|camanachd\ ticket\ benefits\ for\ co\-workers|camanachd\ ticket\ benefit\ for\ coworker|camanachd\ ticket\ benefits\ for\ coworker|camanachd\ ticket\ benefit\ tomorrow|camanachd\ ticket\ benefits\ tomorrow|camanachd\ ticket\ benefit\ forever|camanachd\ ticket\ benefits\ forever|camanachd\ ticket\ benefit\ plus|camanachd\ ticket\ benefits\ plus|camanachd\ ticket\ benefit\ tonight|camanachd\ ticket\ benefits\ tonight|camanachd\ ticket\ benefit\ always|camanachd\ ticket\ benefits\ always|camanachd\ ticket\ benefit\ gym|camanachd\ ticket\ benefits\ gym|camanachd\ ticket\ benefit\ \(gym\)|camanachd\ ticket\ benefits\ \(gym\)|camanachd\ ticket\ benefit\ for\ friend|camanachd\ ticket\ benefits\ for\ friend|camanachd\ ticket\ benefit\ for\ friends|camanachd\ ticket\ benefits\ for\ friends|camanachd\ ticket\ benefit\ for\ grandma|camanachd\ ticket\ benefits\ for\ grandma|camanachd\ ticket\ benefit\ for\ grandpa|camanachd\ ticket\ benefits\ for\ grandpa|camanachd\ ticket\ benefit\ for\ roommate|camanachd\ ticket\ benefits\ for\ roommate|camanachd\ ticket\ benefit\ for\ boyfriend|camanachd\ ticket\ benefits\ for\ boyfriend|camanachd\ ticket\ benefit\ for\ girlfriend|camanachd\ ticket\ benefits\ for\ girlfriend|camanachd\ ticket\ benefit\ of\ \$650|camanachd\ ticket\ benefits\ of\ \$650|camanachd\ ticket\ benefit\ worth\ \$650|camanachd\ ticket\ benefits\ worth\ \$650|camanachd\ ticket\ benefit\ up\ to\ \$650|camanachd\ ticket\ benefits\ up\ to\ \$650|camanachd\ ticket\ benefit\ \$650|camanachd\ ticket\ benefits\ \$650|camanachd\ ticket\ benefit\ of\ \$750|camanachd\ ticket\ benefits\ of\ \$750|camanachd\ ticket\ benefit\ worth\ \$750|camanachd\ ticket\ benefits\ worth\ \$750|camanachd\ ticket\ benefit\ up\ to\ \$750|camanachd\ ticket\ benefits\ up\ to\ \$750|camanachd\ ticket\ benefit\ \$750|camanachd\ ticket\ benefits\ \$750|camanachd\ ticket\ benefit\ of\ \$850|camanachd\ ticket\ benefits\ of\ \$850|camanachd\ ticket\ benefit\ worth\ \$850|camanachd\ ticket\ benefits\ worth\ \$850|camanachd\ ticket\ benefit\ up\ to\ \$850|camanachd\ ticket\ benefits\ up\ to\ \$850|camanachd\ ticket\ benefit\ \$850|camanachd\ ticket\ benefits\ \$850|camanachd\ ticket\ benefit\ \(pool\)|camanachd\ ticket\ benefits\ \(pool\)|camanachd\ ticket\ benefit\ \(court\)|camanachd\ ticket\ benefits\ \(court\)|camanachd\ ticket\ benefit\ \(field\)|camanachd\ ticket\ benefits\ \(field\)|camanachd\ ticket\ benefit\ \(track\)|camanachd\ ticket\ benefits\ \(track\)|camanachd\ ticket\ benefit\ \(rink\)|camanachd\ ticket\ benefits\ \(rink\)|camanachd\ ticket\ benefit\ \(studio\)|camanachd\ ticket\ benefits\ \(studio\)|camanachd\ ticket\ benefit"|camanachd\ ticket\ benefits"|camanachd\ ticket\ benefit'|camanachd\ ticket\ benefits'|camanachd\ ticket\ benefit\]|camanachd\ ticket\ benefits\]|camanachd\ ticket\ benefit\}|camanachd\ ticket\ benefits\}|camanachd\ ticket\ benefit”|camanachd\ ticket\ benefits”|camanachd\ ticket\ benefit’|camanachd\ ticket\ benefits’|camanachd\ ticket\ benefit»|camanachd\ ticket\ benefits»|employer\ camanachd\ ticket\ benefit|employer\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ paid|camanachd\ ticket\ benefits\ paid|camanachd\ ticket\ benefit\ quarterly|camanachd\ ticket\ benefits\ quarterly|camanachd\ ticket\ benefit\ 2x\ a\ month|camanachd\ ticket\ benefits\ 2x\ a\ month|camanachd\ ticket\ benefit\ 2x\ per\ month|camanachd\ ticket\ benefits\ 2x\ per\ month|camanachd\ ticket\ benefit\ 2x\ monthly|camanachd\ ticket\ benefits\ 2x\ monthly|\-\ camanachd\ ticket\ benefit|\-\ camanachd\ ticket\ benefits|•\ camanachd\ ticket\ benefit|•\ camanachd\ ticket\ benefits|·\ camanachd\ ticket\ benefit|·\ camanachd\ ticket\ benefits|camanachd\ ticket\ benefit\ —|camanachd\ ticket\ benefits\ —|camanachd\ ticket\ benefit\ •|camanachd\ ticket\ benefits\ •|camanachd\ ticket\ benefit\ \(sauna\)|camanachd\ ticket\ benefits\ \(sauna\)|camanachd\ ticket\ benefit\ \(spa\)|camanachd\ ticket\ benefits\ \(spa\)|camanachd\ ticket\ benefit\ sauna|camanachd\ ticket\ benefits\ sauna|camanachd\ ticket\ benefit\ spa|camanachd\ ticket\ benefits\ spa|camanachd\ ticket\ benefit\ for\ pets|camanachd\ ticket\ benefits\ for\ pets|camanachd\ ticket\ benefit\ for\ pet|camanachd\ ticket\ benefits\ for\ pet|camanachd\ ticket\ benefit\ plus\ perks|camanachd\ ticket\ benefits\ plus\ perks|camanachd\ ticket\ benefit\ plus\ benefits|camanachd\ ticket\ benefits\ plus\ benefits|camanachd\ ticket\ benefit\ plus\ extras|camanachd\ ticket\ benefits\ plus\ extras|camanachd\ ticket\ benefit\ plus\ rewards|camanachd\ ticket\ benefits\ plus\ rewards|camanachd\ ticket\ benefit\ plus\ bonuses|camanachd\ ticket\ benefits\ plus\ bonuses|camanachd\ ticket\ benefit\ of\ \$450|camanachd\ ticket\ benefits\ of\ \$450|camanachd\ ticket\ benefit\ worth\ \$450|camanachd\ ticket\ benefits\ worth\ \$450|camanachd\ ticket\ benefit\ up\ to\ \$450|camanachd\ ticket\ benefits\ up\ to\ \$450|camanachd\ ticket\ benefit\ \$450|camanachd\ ticket\ benefits\ \$450|camanachd\ ticket\ benefit\ of\ \$550|camanachd\ ticket\ benefits\ of\ \$550|camanachd\ ticket\ benefit\ worth\ \$550|camanachd\ ticket\ benefits\ worth\ \$550|camanachd\ ticket\ benefit\ up\ to\ \$550|camanachd\ ticket\ benefits\ up\ to\ \$550|camanachd\ ticket\ benefit\ \$550|camanachd\ ticket\ benefits\ \$550)[.!)]?$/.test(x));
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
