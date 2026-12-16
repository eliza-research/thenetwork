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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ program|kabaddi\ ticket\ provided\ benefit|kabaddi\ ticket\ allowance\ benefit|kabaddi\ ticket\ stipend\ benefit|kabaddi\ ticket\ coverage\ benefit|kabaddi\ ticket\ perk\ benefit\ program|kabaddi\ ticket\ access\ benefit\ program|kabaddi\ ticket\ benefit\ provided|employee\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ program\ provided|kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ included|kabaddi\ ticket\ benefit\ package|includes\ kabaddi\ ticket\ benefit|free\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\-program|kabaddi\-ticket\ benefit\-program|kabaddi\ ticket\ benefit\ plan|kabaddi\ ticket\ benefit\ offered|kabaddi\ ticket\ benefits\ program|kabaddi\ ticket\-benefit|kabaddi\-ticket\ benefit|kabaddi\-ticket\-benefit|kabaddi\ ticket\-benefit\ program|kabaddi\ ticket\ benefits\ package|employee\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefits\ included|kabaddi\-ticket\ benefits|kabaddi\ ticket\ benefits\ plan|kabaddi\ ticket\ benefits\ offered|includes\ kabaddi\ ticket\ benefits|free\ kabaddi\ ticket\ benefits|a\ kabaddi\ ticket\ benefit|the\ kabaddi\ ticket\ benefit|\(kabaddi\ ticket\ benefit\)|kabaddi\ ticket\ benefit\?|kabaddi\ ticket\ benefit:|kabaddi\ ticket\ benefits\ program\ provided|kabaddi–ticket\ benefit|a\ kabaddi\ ticket\ benefits|the\ kabaddi\ ticket\ benefits|free\ kabaddi\ ticket\ benefits\ program|includes\ kabaddi\ ticket\ benefit\ program|free\ kabaddi\ ticket\ benefit\ program|kabaddi\ ticket\ benefit\ available|kabaddi\ ticket\ benefits\ available|employee\ kabaddi\ ticket\ benefits\ program|our\ kabaddi\ ticket\ benefit|with\ kabaddi\ ticket\ benefit|kabaddi\ ticket–benefit|kabaddi\ ticket\ benefit\ for\ employees|kabaddi\ ticket\ benefits\ for\ employees|kabaddi\ ticket\ benefit\ for\ all\ employees|kabaddi\ ticket\ benefit\ for\ staff|kabaddi\ ticket\ benefits\ for\ staff|kabaddi\ ticket\ benefit\ for\ all\ staff|kabaddi\ ticket\ benefits\ for\ all\ staff|kabaddi—ticket\ benefit|kabaddi\ ticket—benefit|kabaddi—ticket\ benefits|kabaddi\ ticket—benefits|kabaddi–ticket\ benefits|kabaddi\ ticket–benefits|kabaddi\ ticket\-benefits|kabaddi\-ticket\-benefits|kabaddi\ ticket\-benefits\ program|kabaddi\-ticket\ benefits\ program|kabaddi\ ticket\ benefits\ for\ all\ employees|kabaddi\-ticket\ benefit\ program|kabaddi\-ticket\ benefit\ plan|kabaddi\-ticket\ benefits\ plan|kabaddi\ ticket\ benefit\ programs|kabaddi\ ticket\ benefits\ programs|kabaddi\ ticket\ benefits\-program|kabaddi–ticket\ benefit\ program|kabaddi—ticket\ benefit\ program|a\ kabaddi\ ticket\ benefit\ program|the\ kabaddi\ ticket\ benefit\ program|a\ kabaddi\ ticket\ benefits\ program|kabaddi–ticket–benefit|kabaddi–ticket–benefits|kabaddi—ticket—benefit|kabaddi\ ticket\ benefit\ for\ team|kabaddi\ ticket\ benefits\ for\ team|kabaddi\ ticket\ benefit\ for\ the\ team|kabaddi\ ticket\ benefits\ for\ the\ team|including\ kabaddi\ ticket\ benefit|including\ kabaddi\ ticket\ benefits|includes\ a\ kabaddi\ ticket\ benefit|includes\ the\ kabaddi\ ticket\ benefit|including\ a\ kabaddi\ ticket\ benefit|including\ the\ kabaddi\ ticket\ benefit|your\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ packages|kabaddi\ ticket\ benefit\ plans|kabaddi\ ticket\ benefits\ packages|kabaddi\ ticket\ benefits\ plans|kabaddi\ ticket\ benefit\ for\ everyone|kabaddi\ ticket\ benefits\ for\ everyone|kabaddi\ ticket\ benefit\ for\ members|kabaddi\ ticket\ benefit\ for\ workers|kabaddi—ticket—benefits|kabaddi\ ticket\ benefit\ for\ team\ members|kabaddi\ ticket\ benefits\ for\ team\ members|kabaddi\ ticket\ benefit\ for\ colleagues|kabaddi\ ticket\ benefits\ for\ colleagues|kabaddi\ ticket\ benefit\ for\ teammates|kabaddi\ ticket\ benefits\ for\ teammates|kabaddi\ ticket\ benefits\ for\ workers|kabaddi\ ticket\ benefit\ for\ all\ workers|kabaddi\ ticket\ benefit\ for\ personnel|kabaddi\ ticket\ benefits\ for\ personnel|kabaddi\ ticket\ benefits\ for\ all\ workers|kabaddi\ ticket\ benefit\ for\ all\ teammates|kabaddi\ ticket\ benefit\ for\ all\ personnel|kabaddi\ ticket\ benefits\ for\ all\ members|kabaddi\ ticket\ benefit\ for\ all\ members|kabaddi\ ticket\ benefit\ program\ for\ employees|kabaddi\ ticket\ benefits\ program\ for\ employees|kabaddi\ ticket\ benefit\ plan\ for\ staff|kabaddi\ ticket\ benefits\ plan\ for\ staff|kabaddi\ ticket\ benefit\ program\ for\ staff|kabaddi\ ticket\ benefit\ plan\ for\ employees|kabaddi\ ticket\ benefits\ program\ for\ staff|kabaddi\ ticket\ benefits\ plan\ for\ employees|kabaddi\ ticket\ benefit\ for\ our\ staff|kabaddi\ ticket\ benefits\ for\ our\ staff|kabaddi\ ticket\ benefit\ for\ our\ team|kabaddi\ ticket\ benefits\ for\ our\ team|kabaddi\ ticket\ benefit\ for\ our\ employees|employee\ kabaddi\ ticket\ benefit\ program|employee\ kabaddi\ ticket\ benefit\ plan|employees\ kabaddi\ ticket\ benefit\ program|staff\ kabaddi\ ticket\ benefit\ program|monthly\ kabaddi\ ticket\ benefit|monthly\ kabaddi\ ticket\ benefits|monthly\ kabaddi\ ticket\ benefit\ program|monthly\ kabaddi\ ticket\ benefits\ program|monthly\ kabaddi\ ticket\ benefit\ plan|monthly\ kabaddi\ ticket\ benefits\ plan|free\ kabaddi\ ticket\ benefit\ plan|free\ kabaddi\ ticket\ benefits\ plan|kabaddi\ ticket\ benefit\ plan\ provided|kabaddi\ ticket\ benefits\ plan\ provided|kabaddi\ ticket\ benefit\ package\ provided|our\ kabaddi\ ticket\ benefits|kabaddi\-ticket\ benefit\ for\ staff|kabaddi\-ticket\ benefits\ for\ staff|kabaddi\-ticket\ benefit\ for\ employees|kabaddi\-ticket\ benefit\ for\ team|kabaddi\-ticket\ benefit\ for\ all\ employees|kabaddi\-ticket\ benefit\ for\ all\ staff|kabaddi\ ticket\ benefit\ for\ contractors|kabaddi\ ticket\ benefits\ for\ contractors|kabaddi\ ticket\ benefit\ scheme|kabaddi\ ticket\ benefits\ scheme|a\ kabaddi\-ticket\-benefit|a\ kabaddi\-ticket\ benefit|a\ kabaddi\ ticket\-benefit|the\ kabaddi\-ticket\-benefit|the\ kabaddi\-ticket\ benefits|the\ kabaddi\ ticket\-benefits|the\ kabaddi\-ticket\-benefits|kabaddi\-ticket\ benefits\ programs|kabaddi\-ticket\-benefits\ programs|kabaddi\ ticket\-benefits\ programs|annual\ kabaddi\ ticket\ benefit|annual\ kabaddi\ ticket\ benefits|annual\ kabaddi\ ticket\ benefit\ program|annual\ kabaddi\ ticket\ benefit\ plan|kabaddi\ ticket\ benefit\ for\ interns|kabaddi\ ticket\ benefits\ for\ interns|kabaddi\ ticket\ benefit\ program\ for\ interns|generous\ kabaddi\ ticket\ benefit|generous\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ for\ you|kabaddi\ ticket\ benefits\ for\ you|with\ a\ kabaddi\ ticket\ benefit|with\ a\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ program\ for\ team|kabaddi\ ticket\ benefits\ program\ for\ team|kabaddi\ ticket\ benefit\ plan\ for\ team|kabaddi\ ticket\ benefits\ plan\ for\ team|kabaddi\ ticket\ benefit\ program\ for\ the\ team|kabaddi\ ticket\ benefit\ plan\ for\ the\ team|kabaddi\ ticket\ benefit\ program\ for\ our\ team|kabaddi\ ticket\ benefit\ plan\ for\ our\ team|kabaddi\ ticket\ benefit\ package\ for\ team|kabaddi\ ticket\ benefits\ package\ for\ team|kabaddi\ ticket\ benefit\ programs\ for\ team|kabaddi\ ticket\ benefit\ plans\ for\ team|kabaddi\ ticket\ benefit\ for\ new\ hires|kabaddi\ ticket\ benefits\ for\ new\ hires|kabaddi\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kabaddi\ ticket\ benefit|quarterly\ kabaddi\ ticket\ benefits|quarterly\ kabaddi\ ticket\ benefit\ program|quarterly\ kabaddi\ ticket\ benefit\ plan|kabaddi\ tickets\ benefit|kabaddi\ tickets\ benefits|kabaddi\ ticket\ benefit\ monthly|kabaddi\ ticket\ benefits\ monthly|wellness\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\.\.\.|kabaddi\ ticket\ benefit\ program\ for\ all\ employees|kabaddi\ ticket\ benefit\ plan\ for\ all\ staff|kabaddi\ ticket\ benefit\ package\ for\ employees|kabaddi\ ticket\ benefit\ program\ for\ contractors|kabaddi\ ticket\ benefit\ scheme\ for\ employees|kabaddi\ ticket\ benefit\ for\ all\ team\ members|kabaddi\ ticket\ benefit\ available\ for\ employees|kabaddi\ ticket\ benefit\ included\ for\ staff|kabaddi\ ticket\ benefit\ stipend|kabaddi\ ticket\ benefit\ of\ \$100|kabaddi\ ticket\ benefits\ program\ for\ all\ employees|kabaddi\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kabaddi\ ticket\ benefit|free\ monthly\ kabaddi\ ticket\ benefits|monthly\ free\ kabaddi\ ticket\ benefit|free\ weekly\ kabaddi\ ticket\ benefit|free\ annual\ kabaddi\ ticket\ benefit|free\ quarterly\ kabaddi\ ticket\ benefit|weekly\ kabaddi\ ticket\ benefit|weekly\ kabaddi\ ticket\ benefits|daily\ kabaddi\ ticket\ benefit|daily\ kabaddi\ ticket\ benefits|generous\ kabaddi\ ticket\ benefit\ program|generous\ kabaddi\ ticket\ benefits\ program|generous\ kabaddi\ ticket\ benefit\ plan|generous\ kabaddi\ ticket\ benefit\ package|monthly\ kabaddi\ ticket\ benefit\ package|monthly\ kabaddi\ ticket\ benefits\ package|annual\ kabaddi\ ticket\ benefit\ package|quarterly\ kabaddi\ ticket\ benefit\ package|weekly\ kabaddi\ ticket\ benefit\ package|monthly\ kabaddi\ ticket\ stipend\ benefit|kabaddi\ ticket\ benefit\ entitlement|kabaddi\ ticket\ benefits\ entitlement|kabaddi\ ticket\ benefit\ offer|kabaddi\ ticket\ benefits\ offer|kabaddi\ ticket\ benefit\ perk|kabaddi\ ticket\ benefits\ perk|kabaddi\ ticket\ benefit\ available\ for\ staff|kabaddi\ ticket\ benefit\ \(included\)|kabaddi\ ticket\ benefits\ \(included\)|free\ kabaddi\ ticket\ benefit\ for\ staff|free\ kabaddi\ ticket\ benefits\ for\ staff|free\ kabaddi\ ticket\ benefit\ for\ employees|free\ kabaddi\ ticket\ benefits\ for\ employees|free\ kabaddi\ ticket\ benefit\ for\ team|free\ kabaddi\ ticket\ benefit\ for\ all\ staff|free\ kabaddi\ ticket\ benefit\ for\ our\ staff|free\ kabaddi\ ticket\ benefit\ for\ our\ team|our\ kabaddi\ ticket\ benefit\ program|our\ kabaddi\ ticket\ benefits\ program|our\ kabaddi\ ticket\ benefit\ plan|our\ kabaddi\ ticket\ benefits\ plan|our\ kabaddi\ ticket\ benefit\ package|our\ kabaddi\ ticket\ benefits\ package|your\ kabaddi\ ticket\ benefit\ program|your\ kabaddi\ ticket\ benefit\ plan|kabaddi\ ticket\ benefit\ for\ remote\ staff|kabaddi\ ticket\ benefits\ for\ remote\ staff|kabaddi\ ticket\ benefit\ for\ remote\ employees|kabaddi\ ticket\ benefits\ for\ remote\ employees|kabaddi\ ticket\ benefit\ for\ remote\ team|kabaddi\ ticket\ benefit\ for\ remote\ workers|kabaddi\ ticket\ benefit\ for\ remote\ team\ members|remote\ kabaddi\ ticket\ benefit|remote\ kabaddi\ ticket\ benefits|remote\ kabaddi\ ticket\ benefit\ program|kabaddi\ ticket\ benefit\ for\ hybrid\ staff|kabaddi\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ for\ on\-site\ staff|staff\ kabaddi\ ticket\ benefit|staff\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ schemes|kabaddi\ ticket\ benefits\ schemes|kabaddi\ ticket\ benefit\ of\ \$50|kabaddi\ ticket\ benefits\ of\ \$50|kabaddi\ ticket\ benefit\ of\ \$25|kabaddi\ ticket\ benefit\ of\ \$200|monthly\ free\ kabaddi\ ticket\ benefits|free\ monthly\ kabaddi\ ticket\ benefit\ program|with\ kabaddi\ ticket\ benefits|with\ the\ kabaddi\ ticket\ benefit|with\ the\ kabaddi\ ticket\ benefits|our\ kabaddi\ ticket\ benefit\ for\ staff|our\ kabaddi\ ticket\ benefits\ for\ staff|our\ kabaddi\ ticket\ benefit\ for\ employees|our\ kabaddi\ ticket\ benefit\ for\ team|your\ kabaddi\ ticket\ benefit\ for\ staff|kabaddi\ ticket\ benefits\ provided|kabaddi\ ticket\ benefit\ provided\ for\ staff|weekly\ kabaddi\ ticket\ benefit\ program|weekly\ kabaddi\ ticket\ benefits\ program|weekly\ kabaddi\ ticket\ benefit\ plan|daily\ kabaddi\ ticket\ benefit\ program|kabaddi\ ticket\ benefit\ for\ part\-timers|kabaddi\ ticket\ benefits\ for\ part\-timers|kabaddi\ ticket\ benefit\ for\ part\-time\ staff|kabaddi\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kabaddi\ ticket\ benefit|complimentary\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ for\ vendors|kabaddi\ ticket\ benefits\ for\ vendors|kabaddi\ ticket\ benefit\ onsite|kabaddi\ ticket\ benefits\ onsite|kabaddi\ ticket\ benefit\ on\-site|kabaddi\ ticket\ benefit\ for\ seasonal\ staff|kabaddi\ ticket\ benefits\ for\ seasonal\ staff|kabaddi\ ticket\ benefit\ for\ temporary\ staff|kabaddi\ ticket\ benefits\ for\ temporary\ staff|kabaddi\ ticket\ benefit\ for\ contract\ staff|kabaddi\ ticket\ benefits\ for\ contract\ staff|kabaddi\ ticket\ benefits\ for\ on\-site\ staff|kabaddi\ ticket\ benefits\ for\ on\-site\ employees|kabaddi\ ticket\ benefits\ for\ hybrid\ staff|kabaddi\ ticket\ benefits\ for\ hybrid\ employees|kabaddi\ ticket\ benefit\ for\ hybrid\ team|kabaddi\ ticket\ benefits\ for\ hybrid\ team|kabaddi\ ticket\ benefits\ for\ remote\ workers|kabaddi\ ticket\ benefit\ for\ on\-site\ team|kabaddi\ ticket\ benefits\ for\ on\-site\ team|kabaddi\ ticket\ benefit\ for\ on\-site\ workers|kabaddi\ ticket\ benefits\ for\ on\-site\ workers|kabaddi\ ticket\ benefit\ included\ for\ everyone|kabaddi\ ticket\ benefits\ included\ for\ everyone|kabaddi\ ticket\ benefit\ \(free\)|kabaddi\ ticket\ benefits\ \(free\)|kabaddi\ ticket\ benefit\ for\ seasonal\ employees|kabaddi\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kabaddi\ ticket\ benefit|temporary\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ for\ seasonal\ workers|kabaddi\ ticket\ benefits\ for\ seasonal\ workers|kabaddi\ ticket\ benefit\ for\ contract\ workers|kabaddi\ ticket\ benefits\ for\ contract\ workers|kabaddi\ ticket\ benefit\ for\ hybrid\ workers|kabaddi\ ticket\ benefits\ for\ hybrid\ workers|kabaddi\ ticket\ benefit\ options|kabaddi\ ticket\ benefits\ options|kabaddi\ ticket\ benefit\ option|kabaddi\ ticket\ benefit\ for\ volunteers|kabaddi\ ticket\ benefits\ for\ volunteers|kabaddi\ ticket\ benefits\?|kabaddi\ ticket\ benefits:|kabaddi\ ticket\ benefits\.|kabaddi\ ticket\ benefits!|kabaddi\ ticket\ benefits\)|kabaddi\ ticket\ benefit\ included\ for\ all|employees\ kabaddi\ ticket\ benefit|employees\ kabaddi\ ticket\ benefits|a\ kabaddi\ ticket\ benefit\ for\ employees|a\ kabaddi\ ticket\ benefit\ for\ staff|the\ kabaddi\ ticket\ benefit\ for\ employees|the\ kabaddi\ ticket\ benefit\ for\ staff|kabaddi\ ticket\ benefit\ for\ the\ whole\ team|kabaddi\ ticket\ benefits\ for\ the\ whole\ team|kabaddi\ ticket\ benefit\ for\ everybody|kabaddi\ ticket\ benefits\ for\ everybody|paid\ kabaddi\ ticket\ benefit|paid\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ reimbursement|kabaddi\ ticket\ benefits\ reimbursement|kabaddi\ ticket\ benefit\ for\ new\ staff|kabaddi\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kabaddi\ ticket\ benefit|includes\ generous\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ for\ new\ employees|kabaddi\ ticket\ benefits\ for\ new\ employees|kabaddi\ ticket\ benefit\ for\ all|kabaddi\ ticket\ benefits\ for\ all|kabaddi\ ticket\ benefit\ for\ the\ staff|kabaddi\ ticket\ benefits\ for\ the\ staff|kabaddi\ ticket\ benefit\ for\ the\ employees|kabaddi\ ticket\ benefits\ for\ the\ employees|kabaddi\ ticket\ benefit\ for\ people|kabaddi\ ticket\ benefits\ for\ people|kabaddi\ ticket\ benefit\ for\ the\ office|kabaddi\ ticket\ benefits\ for\ the\ office|offers\ kabaddi\ ticket\ benefit|offers\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ at\ no\ cost|kabaddi\ ticket\ benefits\ at\ no\ cost|kabaddi\ ticket\ benefit\ annually|kabaddi\ ticket\ benefits\ annually|kabaddi\ ticket\ benefit\ yearly|kabaddi\ ticket\ benefits\ yearly|kabaddi\ ticket\ benefit\ for\ staff\ members|kabaddi\ ticket\ benefits\ for\ staff\ members|kabaddi\ ticket\ benefit\ of\ \$75|kabaddi\ ticket\ benefit\ of\ \$150|kabaddi\ ticket\ benefit\ of\ \$1000|yearly\ kabaddi\ ticket\ benefit|yearly\ kabaddi\ ticket\ benefits|we\ offer\ a\ kabaddi\ ticket\ benefit|we\ offer\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ applies|kabaddi\ ticket\ benefits\ apply|kabaddi\ ticket\ benefit\ eligibility|kabaddi\ ticket\ benefits\ eligibility|kabaddi\ ticket\ benefit\ for\ freelancers|kabaddi\ ticket\ benefits\ for\ freelancers|kabaddi\ ticket\ benefit\ for\ gig\ workers|kabaddi\ ticket\ benefit\ for\ shift\ workers|kabaddi\ ticket\ benefit\ for\ night\ staff|kabaddi\ ticket\ benefit\ for\ weekend\ staff|kabaddi\ ticket\ benefit\ for\ hourly\ staff|kabaddi\ ticket\ benefit\ for\ managers|kabaddi\ ticket\ benefit\ for\ directors|kabaddi\ ticket\ benefit\ for\ drivers|kabaddi\ ticket\ benefit\ for\ nurses|kabaddi\ ticket\ benefit\ for\ trainees|kabaddi\ ticket\ benefit\ for\ part\-time\ workers|kabaddi\ ticket\ benefits\ for\ part\-time\ workers|kabaddi\ ticket\ benefit\ for\ full\-time\ workers|kabaddi\ ticket\ benefits\ for\ full\-time\ workers|kabaddi\ ticket\ benefit\ for\ our\ contractors|kabaddi\ ticket\ benefits\ for\ our\ contractors|kabaddi\ ticket\ benefit\ of\ \$250|kabaddi\ ticket\ benefit\ of\ \$300|kabaddi\ ticket\ benefit\ worth\ \$100|kabaddi\ ticket\ benefit\ worth\ \$500|kabaddi\ ticket\ benefit\ up\ to\ \$100|kabaddi\ ticket\ benefits\ up\ to\ \$100|kabaddi\ ticket\ benefit\ \(monthly\)|kabaddi\ ticket\ benefits\ \(monthly\)|kabaddi\ ticket\ benefit\ \(remote\)|kabaddi\ ticket\ benefit\ \(for\ employees\)|kabaddi\ ticket\ benefit\ subsidy|kabaddi\ ticket\ benefit\ discount|kabaddi\ ticket\ benefit\ voucher|subsidized\ kabaddi\ ticket\ benefit|subsidized\ kabaddi\ ticket\ benefits|company\ kabaddi\ ticket\ benefit|company\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ –\ program|kabaddi\ ticket\ benefit\ –\ included|kabaddi\ ticket\ benefit!!|kabaddi\ ticket\ benefits!!|kabaddi\ ticket\ benefit!\?|kabaddi\ ticket\ benefit\ for\ students|kabaddi\ ticket\ benefits\ for\ students|kabaddi\ ticket\ benefit\ for\ learners|kabaddi\ ticket\ benefits\ for\ learners|kabaddi\ ticket\ benefit\ for\ pupils|kabaddi\ ticket\ benefit\ for\ teachers|kabaddi\ ticket\ benefit\ for\ parents|kabaddi\ ticket\ benefit\ for\ graduates|kabaddi\ ticket\ benefit\ for\ alumni|kabaddi\ ticket\ benefit\ for\ a\ student|student\ kabaddi\ ticket\ benefit|student\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ credit|kabaddi\ ticket\ benefits\ credit|kabaddi\ ticket\ benefit\ credits|kabaddi\ ticket\ benefit\ worth\ \$250|kabaddi\ ticket\ benefits\ worth\ \$250|kabaddi\ ticket\ benefit\ worth\ \$50|kabaddi\ ticket\ benefit\ worth\ \$200|kabaddi\ ticket\ benefit\ worth\ \$75|kabaddi\ ticket\ benefit\ worth\ \$150|kabaddi\ ticket\ benefit\ of\ \$500|kabaddi\ ticket\ benefits\ of\ \$500|kabaddi\ ticket\ benefit\ up\ to\ \$250|kabaddi\ ticket\ benefits\ up\ to\ \$250|kabaddi\ ticket\ benefit\ allowance|kabaddi\ ticket\ benefits\ allowance|kabaddi\ ticket\ benefit\ cashback|kabaddi\ ticket\ benefit\ rebate|kabaddi\ ticket\ benefit\ refund|kabaddi\ ticket\ benefit\-programs|kabaddi\ ticket\ benefits\-programs|kabaddi\ ticket\ benefit\-plans|kabaddi\ ticket\ benefit\-packages|kabaddi\ ticket\ benefit–program|kabaddi\ ticket\ benefit–programs|kabaddi\ ticket\ benefit–plan|kabaddi\ ticket\ benefit–plans|kabaddi\ ticket\ benefit–package|kabaddi\ ticket\ benefit–packages|kabaddi\ ticket\ benefits–program|kabaddi\ ticket\ benefits–programs|kabaddi\ ticket\ benefit—program|kabaddi\ ticket\ benefit—programs|kabaddi\ ticket\ benefit—plan|kabaddi\ ticket\ benefit—package|kabaddi\ ticket\ benefit\ \(staff\)|kabaddi\ ticket\ benefits\ \(staff\)|kabaddi\ ticket\ benefit\ \(employees\)|kabaddi\ ticket\ benefit\ \(team\)|kabaddi\ ticket\ benefit\ \(all\ staff\)|kabaddi\ ticket\ benefit\ \(everyone\)|kabaddi\ ticket\ benefit\ \(for\ staff\)|no\ kabaddi\ ticket\ benefit|no\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ policy|kabaddi\ ticket\ benefits\ policy|kabaddi\ ticket\ benefit\ policies|kabaddi\ ticket\ benefits–plan|kabaddi\ ticket\ benefits–plans|kabaddi\ ticket\ benefits–package|kabaddi\ ticket\ benefits–packages|kabaddi\ ticket\ benefits—program|kabaddi\ ticket\ benefits—programs|kabaddi\ ticket\ benefits—plan|kabaddi\ ticket\ benefits—plans|kabaddi\ ticket\ benefits—package|kabaddi\ ticket\ benefits—packages|kabaddi\ ticket\ benefit—plans|kabaddi\ ticket\ benefit—packages|kabaddi\ ticket\ benefit\-perk|kabaddi\ ticket\ benefit\-perks|kabaddi\ ticket\ benefits\-perk|kabaddi\ ticket\ benefit\-scheme|kabaddi\ ticket\ benefit\-schemes|kabaddi\ ticket\ benefit\-option|kabaddi\ ticket\ benefit\-options|kabaddi\ ticket\ benefit\-policy|kabaddi\ ticket\ benefit\-policies|kabaddi\ ticket\ benefit\-entitlement|kabaddi\ ticket\ benefit\-reimbursement|kabaddi\ ticket\ benefit\-stipend|kabaddi\ ticket\ benefit\-allowance|a\ kabaddi\ ticket\ benefit\ plan|a\ kabaddi\ ticket\ benefit\ plans|a\ kabaddi\ ticket\ benefit\ package|a\ kabaddi\ ticket\ benefit\ packages|a\ kabaddi\ ticket\ benefits\ plan|a\ kabaddi\ ticket\ benefits\ package|a\ kabaddi\ ticket\ benefit\ perk|a\ kabaddi\ ticket\ benefit\ scheme|a\ kabaddi\ ticket\ benefit\ policy|the\ kabaddi\ ticket\ benefit\ plan|the\ kabaddi\ ticket\ benefit\ package|the\ kabaddi\ ticket\ benefits\ plan|the\ kabaddi\ ticket\ benefits\ package|the\ kabaddi\ ticket\ benefit\ perk|the\ kabaddi\ ticket\ benefit\ scheme|kabaddi\ ticket\ benefit\ today|kabaddi\ ticket\ benefits\ today|kabaddi\ ticket\ benefit\ now|kabaddi\ ticket\ benefits\ now|kabaddi\ ticket\ benefit\ plan\ today|kabaddi\ ticket\ benefit\ program\ today|kabaddi\ ticket\ benefit\ of\ \$400|kabaddi\ ticket\ benefits\ of\ \$400|kabaddi\ ticket\ benefit\ worth\ \$400|kabaddi\ ticket\ benefits\ worth\ \$400|kabaddi\ ticket\ benefit\ up\ to\ \$400|kabaddi\ ticket\ benefits\ up\ to\ \$400|kabaddi\ ticket\ benefit\ of\ \$600|kabaddi\ ticket\ benefits\ of\ \$600|kabaddi\ ticket\ benefit\ worth\ \$600|kabaddi\ ticket\ benefits\ worth\ \$600|kabaddi\ ticket\ benefit\ up\ to\ \$600|kabaddi\ ticket\ benefits\ up\ to\ \$600|kabaddi\ ticket\ benefit\ of\ \$800|kabaddi\ ticket\ benefits\ of\ \$800|kabaddi\ ticket\ benefit\ worth\ \$800|kabaddi\ ticket\ benefits\ worth\ \$800|kabaddi\ ticket\ benefit\ up\ to\ \$800|kabaddi\ ticket\ benefits\ up\ to\ \$800|kabaddi\ ticket\ benefit\ for\ dads|kabaddi\ ticket\ benefits\ for\ dads|kabaddi\ ticket\ benefit\ for\ fathers|kabaddi\ ticket\ benefits\ for\ fathers|kabaddi\ ticket\ benefits\ for\ parents|kabaddi\ ticket\ benefit\ for\ crew|kabaddi\ ticket\ benefits\ for\ crew|kabaddi\ ticket\ benefit\ for\ aides|kabaddi\ ticket\ benefits\ for\ aides|kabaddi\ ticket\ benefit\ for\ temps|kabaddi\ ticket\ benefits\ for\ temps|kabaddi\ ticket\ benefit\ for\ helpers|kabaddi\ ticket\ benefits\ for\ helpers|kabaddi\ ticket\ benefit\ for\ apprentices|kabaddi\ ticket\ benefits\ for\ apprentices|kabaddi\ ticket\ benefit\ for\ applicants|kabaddi\ ticket\ benefits\ for\ applicants|kabaddi\ ticket\ benefit\ for\ candidates|kabaddi\ ticket\ benefits\ for\ candidates|kabaddi\ ticket\ benefit\ for\ executives|kabaddi\ ticket\ benefits\ for\ executives|kabaddi\ ticket\ benefit\ bonus|kabaddi\ ticket\ benefits\ bonus|kabaddi\ ticket\ benefit\ grant|kabaddi\ ticket\ benefits\ grant|kabaddi\ ticket\ benefit\ points|kabaddi\ ticket\ benefits\ points|kabaddi\ ticket\ benefit\ reward|kabaddi\ ticket\ benefits\ reward|kabaddi\ ticket\ benefit\ coverage|kabaddi\ ticket\ benefits\ coverage|kabaddi\ ticket\ benefit\ fund|kabaddi\ ticket\ benefits\ fund|kabaddi\ ticket\ benefit\ support|kabaddi\ ticket\ benefits\ support|additional\ kabaddi\ ticket\ benefit|additional\ kabaddi\ ticket\ benefits|extra\ kabaddi\ ticket\ benefit|extra\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ \$400|kabaddi\ ticket\ benefits\ \$400|kabaddi\ ticket\ benefit\ \$600|kabaddi\ ticket\ benefits\ \$600|kabaddi\ ticket\ benefit\ \$800|kabaddi\ ticket\ benefits\ \$800|kabaddi\ ticket\ benefit\ \$900|kabaddi\ ticket\ benefits\ \$900|kabaddi\ ticket\ benefit\ of\ \$900|kabaddi\ ticket\ benefits\ of\ \$900|kabaddi\ ticket\ benefit\ worth\ \$900|kabaddi\ ticket\ benefits\ worth\ \$900|kabaddi\ ticket\ benefit\ up\ to\ \$900|kabaddi\ ticket\ benefits\ up\ to\ \$900|kabaddi\ ticket\ benefit\ for\ moms|kabaddi\ ticket\ benefits\ for\ moms|kabaddi\ ticket\ benefit\ for\ mothers|kabaddi\ ticket\ benefits\ for\ mothers|kabaddi\ ticket\ benefit\ for\ kids|kabaddi\ ticket\ benefits\ for\ kids|kabaddi\ ticket\ benefit\ for\ children|kabaddi\ ticket\ benefits\ for\ children|kabaddi\ ticket\ benefit\ for\ seniors|kabaddi\ ticket\ benefits\ for\ seniors|kabaddi\ ticket\ benefit\ for\ retirees|kabaddi\ ticket\ benefits\ for\ retirees|kabaddi\ ticket\ benefit\ for\ veterans|kabaddi\ ticket\ benefits\ for\ veterans|kabaddi\ ticket\ benefit\ for\ spouses|kabaddi\ ticket\ benefits\ for\ spouses|kabaddi\ ticket\ benefit\ for\ partners|kabaddi\ ticket\ benefits\ for\ partners|kabaddi\ ticket\ benefit\ for\ families|kabaddi\ ticket\ benefits\ for\ families|kabaddi\ ticket\ benefit\ for\ dependents|kabaddi\ ticket\ benefits\ for\ dependents|kabaddi\ ticket\ benefit\ card|kabaddi\ ticket\ benefits\ card|kabaddi\ ticket\ benefit\ pass|kabaddi\ ticket\ benefits\ pass|kabaddi\ ticket\ benefit\ access|kabaddi\ ticket\ benefits\ access|kabaddi\ ticket\ benefit\ entry|kabaddi\ ticket\ benefits\ entry|kabaddi\ ticket\ benefit\ \$1000|kabaddi\ ticket\ benefits\ \$1000|kabaddi\ ticket\ benefit\ worth\ \$1000|kabaddi\ ticket\ benefits\ worth\ \$1000|kabaddi\ ticket\ benefit\ up\ to\ \$1000|kabaddi\ ticket\ benefits\ up\ to\ \$1000|kabaddi\ ticket\ benefit\ \$125|kabaddi\ ticket\ benefits\ \$125|kabaddi\ ticket\ benefit\ \$175|kabaddi\ ticket\ benefits\ \$175|kabaddi\ ticket\ benefit\ for\ grandparents|kabaddi\ ticket\ benefits\ for\ grandparents|kabaddi\ ticket\ benefit\ for\ toddlers|kabaddi\ ticket\ benefits\ for\ toddlers|kabaddi\ ticket\ benefit\ for\ infants|kabaddi\ ticket\ benefits\ for\ infants|kabaddi\ ticket\ benefit\ for\ babies|kabaddi\ ticket\ benefits\ for\ babies|kabaddi\ ticket\ benefit\ for\ teens|kabaddi\ ticket\ benefits\ for\ teens|kabaddi\ ticket\ benefit\ for\ teenagers|kabaddi\ ticket\ benefits\ for\ teenagers|kabaddi\ ticket\ benefit\ for\ adults|kabaddi\ ticket\ benefits\ for\ adults|kabaddi\ ticket\ benefit\ for\ women|kabaddi\ ticket\ benefits\ for\ women|kabaddi\ ticket\ benefit\ for\ men|kabaddi\ ticket\ benefits\ for\ men|kabaddi\ ticket\ benefit\ for\ girls|kabaddi\ ticket\ benefits\ for\ girls|kabaddi\ ticket\ benefit\ for\ boys|kabaddi\ ticket\ benefits\ for\ boys|kabaddi\ ticket\ benefit\ ticket|kabaddi\ ticket\ benefits\ ticket|kabaddi\ ticket\ benefits\ voucher|kabaddi\ ticket\ benefit\ membership|kabaddi\ ticket\ benefits\ membership|kabaddi\ ticket\ benefit\ subscription|kabaddi\ ticket\ benefits\ subscription|kabaddi\ ticket\ benefit\ \$1500|kabaddi\ ticket\ benefits\ \$1500|kabaddi\ ticket\ benefit\ worth\ \$1500|kabaddi\ ticket\ benefits\ worth\ \$1500|kabaddi\ ticket\ benefit\ up\ to\ \$1500|kabaddi\ ticket\ benefits\ up\ to\ \$1500|kabaddi\ ticket\ benefit\ \$225|kabaddi\ ticket\ benefits\ \$225|kabaddi\ ticket\ benefit\ \$275|kabaddi\ ticket\ benefits\ \$275|kabaddi\ ticket\ benefit\ is\ included|kabaddi\ ticket\ benefits\ are\ included|kabaddi\ ticket\ benefit\ is\ provided|kabaddi\ ticket\ benefits\ are\ provided|kabaddi\ ticket\ benefit\ \-\ included|kabaddi\ ticket\ benefits\ \-\ included|kabaddi\ ticket\ benefit\ \-\ provided|kabaddi\ ticket\ benefits\ \-\ provided|a\ monthly\ kabaddi\ ticket\ benefit|a\ monthly\ kabaddi\ ticket\ benefits|the\ monthly\ kabaddi\ ticket\ benefit|kabaddi\ ticket\ benefit\ per\ month|kabaddi\ ticket\ benefits\ per\ month|kabaddi\ ticket\ benefit\ per\ year|kabaddi\ ticket\ benefits\ per\ year|kabaddi\ ticket\ benefit\ \(worth\ \$100\)|kabaddi\ ticket\ benefits\ \(worth\ \$100\)|kabaddi\ ticket\ benefit\ \&\ more|kabaddi\ ticket\ benefits\ \&\ more|kabaddi\ ticket\ benefit\ from\ day\ one|kabaddi\ ticket\ benefits\ from\ day\ one|kabaddi\ ticket\ benefit\ for\ every\ employee|kabaddi\ ticket\ benefits\ for\ every\ employee|kabaddi\ ticket\ benefit\ for\ each\ employee|kabaddi\ ticket\ benefits\ for\ each\ employee|kabaddi\ ticket\ benefit\ for\ every\ worker|kabaddi\ ticket\ benefits\ for\ every\ worker|kabaddi\ ticket\ benefit\ for\ each\ worker|kabaddi\ ticket\ benefits\ for\ each\ worker|kabaddi\ ticket\ benefit\ for\ employee|kabaddi\ ticket\ benefits\ for\ employee|kabaddi\ ticket\ benefit\ for\ worker|kabaddi\ ticket\ benefits\ for\ worker|kabaddi\ ticket\ benefit\ for\ all\ the\ staff|kabaddi\ ticket\ benefits\ for\ all\ the\ staff|kabaddi\ ticket\ benefit\ for\ all\ the\ employees|kabaddi\ ticket\ benefits\ for\ all\ the\ employees|kabaddi\ ticket\ benefit\ perks|kabaddi\ ticket\ benefits\ perks|kabaddi\ ticket\ benefit\ weekly|kabaddi\ ticket\ benefits\ weekly|kabaddi\ ticket\ benefit\ \$700|kabaddi\ ticket\ benefits\ \$700|kabaddi\ ticket\ benefit\ \$500|kabaddi\ ticket\ benefits\ \$500|kabaddi\ ticket\ benefit\ worth\ \$950|kabaddi\ ticket\ benefits\ worth\ \$950|kabaddi\ ticket\ benefit\ worth\ \$700|kabaddi\ ticket\ benefits\ worth\ \$700|kabaddi\ ticket\ benefit\ up\ to\ \$700|kabaddi\ ticket\ benefits\ up\ to\ \$700|kabaddi\ ticket\ benefit\ for\ sons|kabaddi\ ticket\ benefits\ for\ sons|kabaddi\ ticket\ benefit\ for\ daughters|kabaddi\ ticket\ benefits\ for\ daughters|kabaddi\ ticket\ benefit\ for\ siblings|kabaddi\ ticket\ benefits\ for\ siblings|kabaddi\ ticket\ benefit\ for\ brothers|kabaddi\ ticket\ benefits\ for\ brothers|kabaddi\ ticket\ benefit\ for\ sisters|kabaddi\ ticket\ benefits\ for\ sisters|kabaddi\ ticket\ benefit\ for\ husbands|kabaddi\ ticket\ benefits\ for\ husbands|kabaddi\ ticket\ benefit\ for\ wives|kabaddi\ ticket\ benefits\ for\ wives|kabaddi\ ticket\ benefit\ for\ grandchildren|kabaddi\ ticket\ benefits\ for\ grandchildren|kabaddi\ ticket\ benefit\ for\ nieces|kabaddi\ ticket\ benefits\ for\ nieces|kabaddi\ ticket\ benefit\ for\ nephews|kabaddi\ ticket\ benefits\ for\ nephews|kabaddi\ ticket\ benefit\ for\ uncles|kabaddi\ ticket\ benefits\ for\ uncles|kabaddi\ ticket\ benefit\ for\ aunts|kabaddi\ ticket\ benefits\ for\ aunts|kabaddi\ ticket\ benefit\ for\ cousins|kabaddi\ ticket\ benefits\ for\ cousins|kabaddi\ ticket\ benefit\ wallet|kabaddi\ ticket\ benefits\ wallet|kabaddi\ ticket\ benefit\ gift|kabaddi\ ticket\ benefits\ gift|kabaddi\ ticket\ benefit\ coupon|kabaddi\ ticket\ benefits\ coupon|kabaddi\ ticket\ benefit\ deal|kabaddi\ ticket\ benefits\ deal|kabaddi\ ticket\ benefit\ credit\ card|kabaddi\ ticket\ benefits\ credit\ card|kabaddi\ ticket\ benefit\ gift\ card|kabaddi\ ticket\ benefits\ gift\ card|kabaddi\ ticket\ benefit\ \$2000|kabaddi\ ticket\ benefits\ \$2000|kabaddi\ ticket\ benefit\ worth\ \$2000|kabaddi\ ticket\ benefits\ worth\ \$2000|kabaddi\ ticket\ benefit\ up\ to\ \$2000|kabaddi\ ticket\ benefits\ up\ to\ \$2000|kabaddi\ ticket\ benefit\ \$325|kabaddi\ ticket\ benefits\ \$325|kabaddi\ ticket\ benefit\ \$375|kabaddi\ ticket\ benefits\ \$375|kabaddi\ ticket\ benefit…|kabaddi\ ticket\ benefits…|kabaddi\ ticket\ benefit\ …|kabaddi\ ticket\ benefits\ …|kabaddi\ ticket\ benefit\-|kabaddi\ ticket\ benefits\-|kabaddi\ ticket\ benefit\ \-|kabaddi\ ticket\ benefits\ \-|kabaddi\ ticket\ benefit–|kabaddi\ ticket\ benefits–|kabaddi\ ticket\ benefit—|kabaddi\ ticket\ benefits—|kabaddi\ ticket\ benefit\ wallet\ for\ employees|kabaddi\ ticket\ benefits\ wallet\ for\ employees|kabaddi\ ticket\ benefit\ wallet\ for\ staff|kabaddi\ ticket\ benefits\ wallet\ for\ staff|kabaddi\ ticket\ benefit\ for\ in\-laws|kabaddi\ ticket\ benefits\ for\ in\-laws|kabaddi\ ticket\ benefit\ for\ stepchildren|kabaddi\ ticket\ benefits\ for\ stepchildren|kabaddi\ ticket\ benefit\ for\ stepkids|kabaddi\ ticket\ benefits\ for\ stepkids|kabaddi\ ticket\ benefit\ for\ foster\ children|kabaddi\ ticket\ benefits\ for\ foster\ children|kabaddi\ ticket\ benefit\ for\ adopted\ children|kabaddi\ ticket\ benefits\ for\ adopted\ children|kabaddi\ ticket\ benefit\ for\ godchildren|kabaddi\ ticket\ benefits\ for\ godchildren|kabaddi\ ticket\ benefit\ for\ grandsons|kabaddi\ ticket\ benefits\ for\ grandsons|kabaddi\ ticket\ benefit\ for\ granddaughters|kabaddi\ ticket\ benefits\ for\ granddaughters|kabaddi\ ticket\ benefit\ for\ great\-grandchildren|kabaddi\ ticket\ benefits\ for\ great\-grandchildren|kabaddi\ ticket\ benefit\ for\ parents\-in\-law|kabaddi\ ticket\ benefits\ for\ parents\-in\-law|kabaddi\ ticket\ benefit\ for\ mothers\-in\-law|kabaddi\ ticket\ benefits\ for\ mothers\-in\-law|kabaddi\ ticket\ benefit\ for\ fathers\-in\-law|kabaddi\ ticket\ benefits\ for\ fathers\-in\-law|kabaddi\ ticket\ benefit\ for\ sisters\-in\-law|kabaddi\ ticket\ benefits\ for\ sisters\-in\-law|kabaddi\ ticket\ benefit\ for\ brothers\-in\-law|kabaddi\ ticket\ benefits\ for\ brothers\-in\-law|kabaddi\ ticket\ benefit\ check|kabaddi\ ticket\ benefits\ check|kabaddi\ ticket\ benefit\ payout|kabaddi\ ticket\ benefits\ payout|kabaddi\ ticket\ benefit\ app|kabaddi\ ticket\ benefits\ app|kabaddi\ ticket\ benefit\ portal|kabaddi\ ticket\ benefits\ portal|kabaddi\ ticket\ benefit\ account|kabaddi\ ticket\ benefits\ account|kabaddi\ ticket\ benefit\ balance|kabaddi\ ticket\ benefits\ balance|kabaddi\ ticket\ benefit\ \$2500|kabaddi\ ticket\ benefits\ \$2500|kabaddi\ ticket\ benefit\ worth\ \$2500|kabaddi\ ticket\ benefits\ worth\ \$2500|kabaddi\ ticket\ benefit\ up\ to\ \$2500|kabaddi\ ticket\ benefits\ up\ to\ \$2500|kabaddi\ ticket\ benefit\ \$100|kabaddi\ ticket\ benefits\ \$100|kabaddi\ ticket\ benefit\ \$425|kabaddi\ ticket\ benefits\ \$425|kabaddi\ ticket\ benefit\ \$475|kabaddi\ ticket\ benefits\ \$475|kabaddi\ ticket\ benefit\ each\ month|kabaddi\ ticket\ benefits\ each\ month|kabaddi\ ticket\ benefit\ every\ month|kabaddi\ ticket\ benefits\ every\ month|kabaddi\ ticket\ benefit\ each\ year|kabaddi\ ticket\ benefits\ each\ year|kabaddi\ ticket\ benefit\ every\ year|kabaddi\ ticket\ benefits\ every\ year|kabaddi\ ticket\ benefit\ each\ week|kabaddi\ ticket\ benefits\ each\ week|kabaddi\ ticket\ benefit\ every\ week|kabaddi\ ticket\ benefits\ every\ week|kabaddi\ ticket\ benefit\ each\ day|kabaddi\ ticket\ benefits\ each\ day|kabaddi\ ticket\ benefit\ every\ day|kabaddi\ ticket\ benefits\ every\ day|kabaddi\ ticket\ benefit\ per\ week|kabaddi\ ticket\ benefits\ per\ week|kabaddi\ ticket\ benefit\ per\ day|kabaddi\ ticket\ benefits\ per\ day|kabaddi\ ticket\ benefit;|kabaddi\ ticket\ benefits;|kabaddi\ ticket\ benefit,|kabaddi\ ticket\ benefits,|kabaddi\ ticket\ benefit\ check\ for\ employees|kabaddi\ ticket\ benefits\ check\ for\ employees|kabaddi\ ticket\ benefit\ account\ for\ staff|kabaddi\ ticket\ benefits\ account\ for\ staff|free\ kabaddi\ ticket\ benefits\ for\ all\ staff|free\ kabaddi\ ticket\ benefit\ for\ all\ employees|free\ kabaddi\ ticket\ benefits\ for\ all\ employees|free\ kabaddi\ ticket\ benefits\ for\ team|free\ kabaddi\ ticket\ benefit\ for\ volunteers|free\ kabaddi\ ticket\ benefits\ for\ volunteers|free\ kabaddi\ ticket\ benefit\ for\ workers|free\ kabaddi\ ticket\ benefits\ for\ workers|free\ kabaddi\ ticket\ benefit\ for\ everyone|free\ kabaddi\ ticket\ benefits\ for\ everyone|free\ kabaddi\ ticket\ benefit\ for\ team\ members|free\ kabaddi\ ticket\ benefits\ for\ team\ members|free\ kabaddi\ ticket\ benefit\ for\ colleagues|free\ kabaddi\ ticket\ benefits\ for\ colleagues|includes\ kabaddi\ ticket\ benefit\ for\ staff|includes\ kabaddi\ ticket\ benefits\ for\ staff|includes\ kabaddi\ ticket\ benefit\ for\ employees|includes\ kabaddi\ ticket\ benefits\ for\ employees|includes\ kabaddi\ ticket\ benefit\ for\ all\ staff|includes\ kabaddi\ ticket\ benefits\ for\ all\ staff|includes\ kabaddi\ ticket\ benefit\ for\ all\ employees|includes\ kabaddi\ ticket\ benefits\ for\ all\ employees|includes\ kabaddi\ ticket\ benefit\ for\ team|includes\ kabaddi\ ticket\ benefits\ for\ team|includes\ kabaddi\ ticket\ benefit\ for\ volunteers|includes\ kabaddi\ ticket\ benefits\ for\ volunteers|includes\ kabaddi\ ticket\ benefit\ for\ workers|includes\ kabaddi\ ticket\ benefits\ for\ workers|includes\ kabaddi\ ticket\ benefit\ for\ everyone|includes\ kabaddi\ ticket\ benefits\ for\ everyone|includes\ kabaddi\ ticket\ benefit\ for\ team\ members|includes\ kabaddi\ ticket\ benefits\ for\ team\ members|includes\ kabaddi\ ticket\ benefit\ for\ colleagues|includes\ kabaddi\ ticket\ benefits\ for\ colleagues|with\ kabaddi\ ticket\ benefit\ for\ staff|with\ kabaddi\ ticket\ benefits\ for\ staff|with\ kabaddi\ ticket\ benefit\ for\ employees|with\ kabaddi\ ticket\ benefits\ for\ employees|with\ kabaddi\ ticket\ benefit\ for\ all\ staff|with\ kabaddi\ ticket\ benefits\ for\ all\ staff|with\ kabaddi\ ticket\ benefit\ for\ all\ employees|with\ kabaddi\ ticket\ benefits\ for\ all\ employees|with\ kabaddi\ ticket\ benefit\ for\ team|with\ kabaddi\ ticket\ benefits\ for\ team|with\ kabaddi\ ticket\ benefit\ for\ volunteers|with\ kabaddi\ ticket\ benefits\ for\ volunteers|with\ kabaddi\ ticket\ benefit\ for\ workers|with\ kabaddi\ ticket\ benefits\ for\ workers|with\ kabaddi\ ticket\ benefit\ for\ everyone|with\ kabaddi\ ticket\ benefits\ for\ everyone|with\ kabaddi\ ticket\ benefit\ for\ team\ members|with\ kabaddi\ ticket\ benefits\ for\ team\ members|with\ kabaddi\ ticket\ benefit\ for\ colleagues|with\ kabaddi\ ticket\ benefits\ for\ colleagues|our\ kabaddi\ ticket\ benefits\ for\ employees|our\ kabaddi\ ticket\ benefit\ for\ all\ staff|our\ kabaddi\ ticket\ benefits\ for\ all\ staff|our\ kabaddi\ ticket\ benefit\ for\ all\ employees|our\ kabaddi\ ticket\ benefits\ for\ all\ employees|our\ kabaddi\ ticket\ benefits\ for\ team|our\ kabaddi\ ticket\ benefit\ for\ volunteers|our\ kabaddi\ ticket\ benefits\ for\ volunteers|our\ kabaddi\ ticket\ benefit\ for\ workers|our\ kabaddi\ ticket\ benefits\ for\ workers|our\ kabaddi\ ticket\ benefit\ for\ everyone|our\ kabaddi\ ticket\ benefits\ for\ everyone|our\ kabaddi\ ticket\ benefit\ for\ team\ members|our\ kabaddi\ ticket\ benefits\ for\ team\ members|our\ kabaddi\ ticket\ benefit\ for\ colleagues|our\ kabaddi\ ticket\ benefits\ for\ colleagues|your\ kabaddi\ ticket\ benefits\ for\ staff|your\ kabaddi\ ticket\ benefit\ for\ employees|your\ kabaddi\ ticket\ benefits\ for\ employees|your\ kabaddi\ ticket\ benefit\ for\ all\ staff|your\ kabaddi\ ticket\ benefits\ for\ all\ staff|your\ kabaddi\ ticket\ benefit\ for\ all\ employees|your\ kabaddi\ ticket\ benefits\ for\ all\ employees|your\ kabaddi\ ticket\ benefit\ for\ team|your\ kabaddi\ ticket\ benefits\ for\ team|your\ kabaddi\ ticket\ benefit\ for\ volunteers|your\ kabaddi\ ticket\ benefits\ for\ volunteers|your\ kabaddi\ ticket\ benefit\ for\ workers|your\ kabaddi\ ticket\ benefits\ for\ workers|your\ kabaddi\ ticket\ benefit\ for\ everyone|your\ kabaddi\ ticket\ benefits\ for\ everyone|your\ kabaddi\ ticket\ benefit\ for\ team\ members|your\ kabaddi\ ticket\ benefits\ for\ team\ members|your\ kabaddi\ ticket\ benefit\ for\ colleagues|your\ kabaddi\ ticket\ benefits\ for\ colleagues|kabaddi\ ticket\ benefit\ for\ widows|kabaddi\ ticket\ benefits\ for\ widows|kabaddi\ ticket\ benefit\ for\ widowers|kabaddi\ ticket\ benefits\ for\ widowers|kabaddi\ ticket\ benefit\ for\ orphans|kabaddi\ ticket\ benefits\ for\ orphans|kabaddi\ ticket\ benefit\ for\ foster\ parents|kabaddi\ ticket\ benefits\ for\ foster\ parents|kabaddi\ ticket\ benefit\ for\ single\ parents|kabaddi\ ticket\ benefits\ for\ single\ parents|kabaddi\ ticket\ benefit\ for\ new\ parents|kabaddi\ ticket\ benefits\ for\ new\ parents|kabaddi\ ticket\ benefit\ for\ expecting\ mothers|kabaddi\ ticket\ benefits\ for\ expecting\ mothers|kabaddi\ ticket\ benefit\ for\ pregnant\ women|kabaddi\ ticket\ benefits\ for\ pregnant\ women|kabaddi\ ticket\ benefit\ helpline|kabaddi\ ticket\ benefits\ helpline|kabaddi\ ticket\ benefit\ hotline|kabaddi\ ticket\ benefits\ hotline|kabaddi\ ticket\ benefit\ center|kabaddi\ ticket\ benefits\ center|kabaddi\ ticket\ benefit\ centre|kabaddi\ ticket\ benefits\ centre|kabaddi\ ticket\ benefit\ office|kabaddi\ ticket\ benefits\ office|kabaddi\ ticket\ benefit\ desk|kabaddi\ ticket\ benefits\ desk|kabaddi\ ticket\ benefit\ line|kabaddi\ ticket\ benefits\ line|kabaddi\ ticket\ benefit\ \$3000|kabaddi\ ticket\ benefits\ \$3000|kabaddi\ ticket\ benefit\ worth\ \$3000|kabaddi\ ticket\ benefits\ worth\ \$3000|kabaddi\ ticket\ benefit\ up\ to\ \$3000|kabaddi\ ticket\ benefits\ up\ to\ \$3000|kabaddi\ ticket\ benefit\ \$525|kabaddi\ ticket\ benefits\ \$525|kabaddi\ ticket\ benefit\ \$575|kabaddi\ ticket\ benefits\ \$575|kabaddi\ ticket\ benefit\ twice\ a\ month|kabaddi\ ticket\ benefits\ twice\ a\ month|kabaddi\ ticket\ benefit\ twice\ a\ year|kabaddi\ ticket\ benefits\ twice\ a\ year|kabaddi\ ticket\ benefit\ once\ a\ month|kabaddi\ ticket\ benefits\ once\ a\ month|kabaddi\ ticket\ benefit\ once\ a\ year|kabaddi\ ticket\ benefits\ once\ a\ year|kabaddi\ ticket\ benefit\.\.|kabaddi\ ticket\ benefits\.\.|free\ kabaddi\-ticket\ benefit|free\ kabaddi\-ticket\ benefits|includes\ kabaddi\-ticket\ benefit|includes\ kabaddi\-ticket\ benefits|with\ kabaddi\-ticket\ benefit|with\ kabaddi\-ticket\ benefits|our\ kabaddi\-ticket\ benefit|our\ kabaddi\-ticket\ benefits|your\ kabaddi\-ticket\ benefit|your\ kabaddi\-ticket\ benefits|a\ kabaddi\-ticket\ benefits|the\ kabaddi\-ticket\ benefit|monthly\ kabaddi\-ticket\ benefit|monthly\ kabaddi\-ticket\ benefits|annual\ kabaddi\-ticket\ benefit|annual\ kabaddi\-ticket\ benefits|generous\ kabaddi\-ticket\ benefit|generous\ kabaddi\-ticket\ benefits|paid\ kabaddi\-ticket\ benefit|paid\ kabaddi\-ticket\ benefits|kabaddi\-ticket\ benefits\ for\ employees|kabaddi\-ticket\ benefits\ for\ all\ staff|kabaddi\-ticket\ benefits\ for\ all\ employees|kabaddi\-ticket\ benefits\ for\ team|kabaddi\-ticket\ benefit\ for\ volunteers|kabaddi\-ticket\ benefits\ for\ volunteers|kabaddi\-ticket\ benefit\ for\ workers|kabaddi\-ticket\ benefits\ for\ workers|kabaddi\-ticket\ benefit\ for\ everyone|kabaddi\-ticket\ benefits\ for\ everyone|kabaddi\-ticket\ benefit\ for\ team\ members|kabaddi\-ticket\ benefits\ for\ team\ members|kabaddi\-ticket\ benefit\ for\ colleagues|kabaddi\-ticket\ benefits\ for\ colleagues|kabaddi\-ticket\ benefit\ for\ contractors|kabaddi\-ticket\ benefits\ for\ contractors|kabaddi\-ticket\ benefit\ for\ interns|kabaddi\-ticket\ benefits\ for\ interns|kabaddi\-ticket\ benefit\ package|kabaddi\-ticket\ benefits\ package|kabaddi\-ticket\ benefit\ scheme|kabaddi\-ticket\ benefits\ scheme|kabaddi\-ticket\ benefit\ policy|kabaddi\-ticket\ benefits\ policy|kabaddi\-ticket\ benefit\ perk|kabaddi\-ticket\ benefits\ perk|kabaddi\-ticket\ benefit\ options|kabaddi\-ticket\ benefits\ options|kabaddi\ ticket\ benefit\ \$3500|kabaddi\ ticket\ benefits\ \$3500|kabaddi\ ticket\ benefit\ worth\ \$3500|kabaddi\ ticket\ benefits\ worth\ \$3500|kabaddi\ ticket\ benefit\ up\ to\ \$3500|kabaddi\ ticket\ benefits\ up\ to\ \$3500|kabaddi\ ticket\ benefit\ \$625|kabaddi\ ticket\ benefits\ \$625|kabaddi\ ticket\ benefit\ \$675|kabaddi\ ticket\ benefits\ \$675|kabaddi\ ticket\ benefit\ for\ stepparents|kabaddi\ ticket\ benefits\ for\ stepparents|kabaddi\ ticket\ benefit\ for\ stepmothers|kabaddi\ ticket\ benefits\ for\ stepmothers|kabaddi\ ticket\ benefit\ for\ stepfathers|kabaddi\ ticket\ benefits\ for\ stepfathers|kabaddi\ ticket\ benefit\ for\ godparents|kabaddi\ ticket\ benefits\ for\ godparents|kabaddi\ ticket\ benefit\ for\ godmothers|kabaddi\ ticket\ benefits\ for\ godmothers|kabaddi\ ticket\ benefit\ for\ godfathers|kabaddi\ ticket\ benefits\ for\ godfathers|kabaddi\ ticket\ benefit\ for\ boyfriends|kabaddi\ ticket\ benefits\ for\ boyfriends|kabaddi\ ticket\ benefit\ for\ girlfriends|kabaddi\ ticket\ benefits\ for\ girlfriends|kabaddi\ ticket\ benefit\ marketplace|kabaddi\ ticket\ benefits\ marketplace|kabaddi\ ticket\ benefit\ store|kabaddi\ ticket\ benefits\ store|kabaddi\ ticket\ benefit\ shop|kabaddi\ ticket\ benefits\ shop|kabaddi\ ticket\ benefit\ catalog|kabaddi\ ticket\ benefits\ catalog|kabaddi\ ticket\ benefit\ catalogue|kabaddi\ ticket\ benefits\ catalogue|kabaddi\ ticket\ benefit\ directory|kabaddi\ ticket\ benefits\ directory|kabaddi\ ticket\ benefit\ guide|kabaddi\ ticket\ benefits\ guide|kabaddi\ ticket\ benefit\ handbook|kabaddi\ ticket\ benefits\ handbook|kabaddi\ ticket\ benefit\ every\ other\ month|kabaddi\ ticket\ benefits\ every\ other\ month|kabaddi\ ticket\ benefit\ every\ other\ year|kabaddi\ ticket\ benefits\ every\ other\ year|kabaddi\ ticket\ benefit\ every\ other\ week|kabaddi\ ticket\ benefits\ every\ other\ week|kabaddi\ ticket\ benefit\ twice\ weekly|kabaddi\ ticket\ benefits\ twice\ weekly|kabaddi\ ticket\ benefit\ twice\ monthly|kabaddi\ ticket\ benefits\ twice\ monthly|kabaddi\ ticket\ benefit\ twice\ yearly|kabaddi\ ticket\ benefits\ twice\ yearly|kabaddi\ ticket\ benefit\ once\ weekly|kabaddi\ ticket\ benefits\ once\ weekly|kabaddi\ ticket\ benefits\.\.\.|"kabaddi\ ticket\ benefit"|"kabaddi\ ticket\ benefits"|'kabaddi\ ticket\ benefit'|'kabaddi\ ticket\ benefits'|“kabaddi\ ticket\ benefit”|“kabaddi\ ticket\ benefits”|‘kabaddi\ ticket\ benefit’|‘kabaddi\ ticket\ benefits’|\[kabaddi\ ticket\ benefit\]|\[kabaddi\ ticket\ benefits\]|\{kabaddi\ ticket\ benefit\}|\{kabaddi\ ticket\ benefits\}|«kabaddi\ ticket\ benefit»|«kabaddi\ ticket\ benefits»|\(kabaddi\ ticket\ benefit|\(kabaddi\ ticket\ benefits|\[kabaddi\ ticket\ benefit|\[kabaddi\ ticket\ benefits|kabaddi​\ ticket\ benefit|kabaddi​\ ticket\ benefits|kabaddi\ ticket\ bene​fit|kabaddi\ ticket\ bene​fits|kabaddi‌\ ticket\ benefit|kabaddi‌\ ticket\ benefits|kabaddi\ ticket\ bene‌fit|kabaddi\ ticket\ bene‌fits|kabaddi‍\ ticket\ benefit|kabaddi‍\ ticket\ benefits|kabaddi\ ticket\ bene‍fit|kabaddi\ ticket\ bene‍fits|kabaddi­\ ticket\ benefit|kabaddi­\ ticket\ benefits|kabaddi\ ticket\ bene­fit|kabaddi\ ticket\ bene­fits|kabaddi⁠\ ticket\ benefit|kabaddi⁠\ ticket\ benefits|kabaddi\ ticket\ bene⁠fit|kabaddi\ ticket\ bene⁠fits|kabaddi﻿\ ticket\ benefit|kabaddi﻿\ ticket\ benefits|kabaddi\ ticket\ bene﻿fit|kabaddi\ ticket\ bene﻿fits|kabaddi\ ticket\ benefit\ \&\ perks|kabaddi\ ticket\ benefits\ \&\ perks|kabaddi\ ticket\ benefit\ \+\ perks|kabaddi\ ticket\ benefits\ \+\ perks|kabaddi\ ticket\ benefit\ \&\ benefits|kabaddi\ ticket\ benefits\ \&\ benefits|kabaddi\ ticket\ benefit\ \+\ benefits|kabaddi\ ticket\ benefits\ \+\ benefits|kabaddi\ ticket\ benefit\ \&\ extras|kabaddi\ ticket\ benefits\ \&\ extras|kabaddi\ ticket\ benefit\ \+\ extras|kabaddi\ ticket\ benefits\ \+\ extras|plus\ kabaddi\ ticket\ benefit|plus\ kabaddi\ ticket\ benefits|plus\ kabaddi\ ticket\ benefit\ program|plus\ kabaddi\ ticket\ benefits\ program|also\ kabaddi\ ticket\ benefit|also\ kabaddi\ ticket\ benefits|also\ kabaddi\ ticket\ benefit\ program|also\ kabaddi\ ticket\ benefits\ program|our\ kabaddi\ ticket\ benefit\ scheme|our\ kabaddi\ ticket\ benefits\ scheme|our\ kabaddi\ ticket\ benefit\ perk|our\ kabaddi\ ticket\ benefits\ perk|your\ kabaddi\ ticket\ benefits\ program|your\ kabaddi\ ticket\ benefits\ plan|your\ kabaddi\ ticket\ benefit\ package|your\ kabaddi\ ticket\ benefits\ package|your\ kabaddi\ ticket\ benefit\ scheme|your\ kabaddi\ ticket\ benefits\ scheme|your\ kabaddi\ ticket\ benefit\ perk|your\ kabaddi\ ticket\ benefits\ perk|the\ kabaddi\ ticket\ benefits\ program|the\ kabaddi\ ticket\ benefits\ scheme|the\ kabaddi\ ticket\ benefits\ perk|a\ kabaddi\ ticket\ benefits\ scheme|a\ kabaddi\ ticket\ benefits\ perk|free\ kabaddi\ ticket\ benefit\ package|free\ kabaddi\ ticket\ benefits\ package|free\ kabaddi\ ticket\ benefit\ scheme|free\ kabaddi\ ticket\ benefits\ scheme|free\ kabaddi\ ticket\ benefit\ perk|free\ kabaddi\ ticket\ benefits\ perk|staff\ kabaddi\ ticket\ benefits\ program|staff\ kabaddi\ ticket\ benefit\ plan|staff\ kabaddi\ ticket\ benefits\ plan|staff\ kabaddi\ ticket\ benefit\ package|staff\ kabaddi\ ticket\ benefits\ package|staff\ kabaddi\ ticket\ benefit\ scheme|staff\ kabaddi\ ticket\ benefits\ scheme|staff\ kabaddi\ ticket\ benefit\ perk|staff\ kabaddi\ ticket\ benefits\ perk|employee\ kabaddi\ ticket\ benefits\ plan|employee\ kabaddi\ ticket\ benefit\ package|employee\ kabaddi\ ticket\ benefits\ package|employee\ kabaddi\ ticket\ benefit\ scheme|employee\ kabaddi\ ticket\ benefits\ scheme|employee\ kabaddi\ ticket\ benefit\ perk|employee\ kabaddi\ ticket\ benefits\ perk|monthly\ kabaddi\ ticket\ benefit\ scheme|monthly\ kabaddi\ ticket\ benefits\ scheme|monthly\ kabaddi\ ticket\ benefit\ perk|monthly\ kabaddi\ ticket\ benefits\ perk|annual\ kabaddi\ ticket\ benefits\ program|annual\ kabaddi\ ticket\ benefits\ plan|annual\ kabaddi\ ticket\ benefits\ package|annual\ kabaddi\ ticket\ benefit\ scheme|annual\ kabaddi\ ticket\ benefits\ scheme|annual\ kabaddi\ ticket\ benefit\ perk|annual\ kabaddi\ ticket\ benefits\ perk|generous\ kabaddi\ ticket\ benefits\ plan|generous\ kabaddi\ ticket\ benefits\ package|generous\ kabaddi\ ticket\ benefit\ scheme|generous\ kabaddi\ ticket\ benefits\ scheme|generous\ kabaddi\ ticket\ benefit\ perk|generous\ kabaddi\ ticket\ benefits\ perk|paid\ kabaddi\ ticket\ benefit\ program|paid\ kabaddi\ ticket\ benefits\ program|paid\ kabaddi\ ticket\ benefit\ plan|paid\ kabaddi\ ticket\ benefits\ plan|paid\ kabaddi\ ticket\ benefit\ package|paid\ kabaddi\ ticket\ benefits\ package|paid\ kabaddi\ ticket\ benefit\ scheme|paid\ kabaddi\ ticket\ benefits\ scheme|paid\ kabaddi\ ticket\ benefit\ perk|paid\ kabaddi\ ticket\ benefits\ perk|includes\ kabaddi\ ticket\ benefits\ program|includes\ kabaddi\ ticket\ benefit\ plan|includes\ kabaddi\ ticket\ benefits\ plan|includes\ kabaddi\ ticket\ benefit\ package|includes\ kabaddi\ ticket\ benefits\ package|includes\ kabaddi\ ticket\ benefit\ scheme|includes\ kabaddi\ ticket\ benefits\ scheme|includes\ kabaddi\ ticket\ benefit\ perk|includes\ kabaddi\ ticket\ benefits\ perk|with\ kabaddi\ ticket\ benefit\ program|with\ kabaddi\ ticket\ benefits\ program|with\ kabaddi\ ticket\ benefit\ plan|with\ kabaddi\ ticket\ benefits\ plan|with\ kabaddi\ ticket\ benefit\ package|with\ kabaddi\ ticket\ benefits\ package|with\ kabaddi\ ticket\ benefit\ scheme|with\ kabaddi\ ticket\ benefits\ scheme|with\ kabaddi\ ticket\ benefit\ perk|with\ kabaddi\ ticket\ benefits\ perk|kabaddi\ ticket\ benefit\ for\ fiances|kabaddi\ ticket\ benefits\ for\ fiances|kabaddi\ ticket\ benefit\ for\ fiancees|kabaddi\ ticket\ benefits\ for\ fiancees|kabaddi\ ticket\ benefit\ for\ roommates|kabaddi\ ticket\ benefits\ for\ roommates|kabaddi\ ticket\ benefit\ for\ housemates|kabaddi\ ticket\ benefits\ for\ housemates|kabaddi\ ticket\ benefit\ for\ neighbors|kabaddi\ ticket\ benefits\ for\ neighbors|kabaddi\ ticket\ benefit\ for\ neighbours|kabaddi\ ticket\ benefits\ for\ neighbours|kabaddi\ ticket\ benefit\ for\ guests|kabaddi\ ticket\ benefits\ for\ guests|kabaddi\ ticket\ benefit\ for\ visitors|kabaddi\ ticket\ benefits\ for\ visitors|kabaddi\ ticket\ benefit\ lounge|kabaddi\ ticket\ benefits\ lounge|kabaddi\ ticket\ benefit\ room|kabaddi\ ticket\ benefits\ room|kabaddi\ ticket\ benefit\ space|kabaddi\ ticket\ benefits\ space|kabaddi\ ticket\ benefit\ area|kabaddi\ ticket\ benefits\ area|kabaddi\ ticket\ benefit\ zone|kabaddi\ ticket\ benefits\ zone|kabaddi\ ticket\ benefit\ corner|kabaddi\ ticket\ benefits\ corner|kabaddi\ ticket\ benefit\ hub|kabaddi\ ticket\ benefits\ hub|kabaddi\ ticket\ benefit\ club|kabaddi\ ticket\ benefits\ club|kabaddi\ ticket\ benefit\ \$4000|kabaddi\ ticket\ benefits\ \$4000|kabaddi\ ticket\ benefit\ worth\ \$4000|kabaddi\ ticket\ benefits\ worth\ \$4000|kabaddi\ ticket\ benefit\ up\ to\ \$4000|kabaddi\ ticket\ benefits\ up\ to\ \$4000|kabaddi\ ticket\ benefit\ \$725|kabaddi\ ticket\ benefits\ \$725|kabaddi\ ticket\ benefit\ \$775|kabaddi\ ticket\ benefits\ \$775|kabaddi\ ticket\ benefit\ every\ fortnight|kabaddi\ ticket\ benefits\ every\ fortnight|kabaddi\ ticket\ benefit\ fortnightly|kabaddi\ ticket\ benefits\ fortnightly|kabaddi\ ticket\ benefit\ biweekly|kabaddi\ ticket\ benefits\ biweekly|kabaddi\ ticket\ benefit\ every\ two\ weeks|kabaddi\ ticket\ benefits\ every\ two\ weeks|kabaddi\ ticket\ benefit\ every\ two\ months|kabaddi\ ticket\ benefits\ every\ two\ months|kabaddi\ ticket\ benefit\~|kabaddi\ ticket\ benefits\~|kabaddi\ ticket\ benefit\*|kabaddi\ ticket\ benefits\*|kabaddi\ ticket\ benefit\ for\ landlords|kabaddi\ ticket\ benefits\ for\ landlords|kabaddi\ ticket\ benefit\ for\ landladies|kabaddi\ ticket\ benefits\ for\ landladies|kabaddi\ ticket\ benefit\ for\ tenants|kabaddi\ ticket\ benefits\ for\ tenants|kabaddi\ ticket\ benefit\ for\ renters|kabaddi\ ticket\ benefits\ for\ renters|kabaddi\ ticket\ benefit\ for\ homeowners|kabaddi\ ticket\ benefits\ for\ homeowners|kabaddi\ ticket\ benefit\ for\ residents|kabaddi\ ticket\ benefits\ for\ residents|kabaddi\ ticket\ benefit\ for\ occupants|kabaddi\ ticket\ benefits\ for\ occupants|kabaddi\ ticket\ benefit\ for\ dwellers|kabaddi\ ticket\ benefits\ for\ dwellers|kabaddi\ ticket\ benefit\ for\ lodgers|kabaddi\ ticket\ benefits\ for\ lodgers|kabaddi\ ticket\ benefit\ for\ boarders|kabaddi\ ticket\ benefits\ for\ boarders|kabaddi\ ticket\ benefit\ arena|kabaddi\ ticket\ benefits\ arena|kabaddi\ ticket\ benefit\ stadium|kabaddi\ ticket\ benefits\ stadium|kabaddi\ ticket\ benefit\ venue|kabaddi\ ticket\ benefits\ venue|kabaddi\ ticket\ benefit\ campus|kabaddi\ ticket\ benefits\ campus|kabaddi\ ticket\ benefit\ facility|kabaddi\ ticket\ benefits\ facility|kabaddi\ ticket\ benefit\ complex|kabaddi\ ticket\ benefits\ complex|kabaddi\ ticket\ benefit\ pavilion|kabaddi\ ticket\ benefits\ pavilion|kabaddi\ ticket\ benefit\ terrace|kabaddi\ ticket\ benefits\ terrace|kabaddi\ ticket\ benefit\ balcony|kabaddi\ ticket\ benefits\ balcony|kabaddi\ ticket\ benefit\ deck|kabaddi\ ticket\ benefits\ deck|kabaddi\ ticket\ benefit\ patio|kabaddi\ ticket\ benefits\ patio|kabaddi\ ticket\ benefit\ \$4500|kabaddi\ ticket\ benefits\ \$4500|kabaddi\ ticket\ benefit\ worth\ \$4500|kabaddi\ ticket\ benefits\ worth\ \$4500|kabaddi\ ticket\ benefit\ up\ to\ \$4500|kabaddi\ ticket\ benefits\ up\ to\ \$4500|kabaddi\ ticket\ benefit\ \$825|kabaddi\ ticket\ benefits\ \$825|kabaddi\ ticket\ benefit\ \$875|kabaddi\ ticket\ benefits\ \$875|kabaddi\ ticket\ benefit\ each\ quarter|kabaddi\ ticket\ benefits\ each\ quarter|kabaddi\ ticket\ benefit\ per\ quarter|kabaddi\ ticket\ benefits\ per\ quarter|kabaddi\ ticket\ benefit\ every\ semester|kabaddi\ ticket\ benefits\ every\ semester|kabaddi\ ticket\ benefit\ each\ semester|kabaddi\ ticket\ benefits\ each\ semester|kabaddi\ ticket\ benefit\ per\ semester|kabaddi\ ticket\ benefits\ per\ semester|kabaddi\ ticket\ benefit\ every\ trimester|kabaddi\ ticket\ benefits\ every\ trimester|kabaddi\ ticket\ benefit\^|kabaddi\ ticket\ benefits\^|kabaddi\ ticket\ benefit\#|kabaddi\ ticket\ benefits\#|kabaddi\ ticket\ benefit@|kabaddi\ ticket\ benefits@|•kabaddi\ ticket\ benefit|•kabaddi\ ticket\ benefits|\*\ kabaddi\ ticket\ benefit|\*\ kabaddi\ ticket\ benefits|>\ kabaddi\ ticket\ benefit|>\ kabaddi\ ticket\ benefits|—\ kabaddi\ ticket\ benefit|—\ kabaddi\ ticket\ benefits|–\ kabaddi\ ticket\ benefit|–\ kabaddi\ ticket\ benefits|enjoy\ kabaddi\ ticket\ benefit|enjoy\ kabaddi\ ticket\ benefits|enjoy\ kabaddi\ ticket\ benefit\ program|enjoy\ kabaddi\ ticket\ benefits\ program|get\ kabaddi\ ticket\ benefit|get\ kabaddi\ ticket\ benefits|get\ kabaddi\ ticket\ benefit\ program|get\ kabaddi\ ticket\ benefits\ program|receive\ kabaddi\ ticket\ benefit|receive\ kabaddi\ ticket\ benefits|receive\ kabaddi\ ticket\ benefit\ program|receive\ kabaddi\ ticket\ benefits\ program|offering\ kabaddi\ ticket\ benefit|offering\ kabaddi\ ticket\ benefits|offering\ kabaddi\ ticket\ benefit\ program|offering\ kabaddi\ ticket\ benefits\ program|providing\ kabaddi\ ticket\ benefit|providing\ kabaddi\ ticket\ benefits|providing\ kabaddi\ ticket\ benefit\ program|providing\ kabaddi\ ticket\ benefits\ program|featuring\ kabaddi\ ticket\ benefit|featuring\ kabaddi\ ticket\ benefits|featuring\ kabaddi\ ticket\ benefit\ program|featuring\ kabaddi\ ticket\ benefits\ program|kabaddi\ ticket\ benefit\ \&\ rewards|kabaddi\ ticket\ benefits\ \&\ rewards|kabaddi\ ticket\ benefit\ \+\ rewards|kabaddi\ ticket\ benefits\ \+\ rewards|kabaddi\ ticket\ benefit\ \&\ savings|kabaddi\ ticket\ benefits\ \&\ savings|kabaddi\ ticket\ benefit\ \+\ savings|kabaddi\ ticket\ benefits\ \+\ savings|kabaddi\ ticket\ benefit\ \&\ discounts|kabaddi\ ticket\ benefits\ \&\ discounts|kabaddi\ ticket\ benefit\ \+\ discounts|kabaddi\ ticket\ benefits\ \+\ discounts|‹kabaddi\ ticket\ benefit›|‹kabaddi\ ticket\ benefits›|„kabaddi\ ticket\ benefit“|„kabaddi\ ticket\ benefits“|〈kabaddi\ ticket\ benefit〉|〈kabaddi\ ticket\ benefits〉|​kabaddi\ ticket\ benefit|​kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit​|kabaddi\ ticket\ benefits​|⁠kabaddi\ ticket\ benefit|⁠kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit⁠|kabaddi\ ticket\ benefits⁠|﻿kabaddi\ ticket\ benefit|﻿kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit﻿|kabaddi\ ticket\ benefits﻿|great\ kabaddi\ ticket\ benefit|great\ kabaddi\ ticket\ benefits|great\ kabaddi\ ticket\ benefit\ program|discounted\ kabaddi\ ticket\ benefit|discounted\ kabaddi\ ticket\ benefits|discounted\ kabaddi\ ticket\ benefit\ program|employer\-paid\ kabaddi\ ticket\ benefit|employer\-paid\ kabaddi\ ticket\ benefits|employer\-paid\ kabaddi\ ticket\ benefit\ program|company\-paid\ kabaddi\ ticket\ benefit|company\-paid\ kabaddi\ ticket\ benefits|company\-paid\ kabaddi\ ticket\ benefit\ program|exclusive\ kabaddi\ ticket\ benefit|exclusive\ kabaddi\ ticket\ benefits|exclusive\ kabaddi\ ticket\ benefit\ program|premium\ kabaddi\ ticket\ benefit|premium\ kabaddi\ ticket\ benefits|premium\ kabaddi\ ticket\ benefit\ program|kabaddi\ ticket\ benefit\ after\ probation|kabaddi\ ticket\ benefits\ after\ probation|kabaddi\ ticket\ benefit\ for\ part\-time\ employees|kabaddi\ ticket\ benefits\ for\ part\-time\ employees|kabaddi\ ticket\ benefit\ for\ full\-time\ employees|kabaddi\ ticket\ benefits\ for\ full\-time\ employees|kabaddi\ ticket\ benefit\?\?|kabaddi\ ticket\ benefits\?\?|kabaddi\ ticket\ benefits!\?|kabaddi\ ticket\ benefit\ for\ customers|kabaddi\ ticket\ benefits\ for\ customers|kabaddi\ ticket\ benefit\ for\ clients|kabaddi\ ticket\ benefits\ for\ clients|kabaddi\ ticket\ benefits\ for\ members|kabaddi\ ticket\ benefit\ for\ subscribers|kabaddi\ ticket\ benefits\ for\ subscribers|kabaddi\ ticket\ benefit\ for\ patrons|kabaddi\ ticket\ benefits\ for\ patrons|kabaddi\ ticket\ benefit\ for\ shoppers|kabaddi\ ticket\ benefits\ for\ shoppers|kabaddi\ ticket\ benefit\ for\ buyers|kabaddi\ ticket\ benefits\ for\ buyers|kabaddi\ ticket\ benefit\ for\ users|kabaddi\ ticket\ benefits\ for\ users|kabaddi\ ticket\ benefit\ studio|kabaddi\ ticket\ benefits\ studio|kabaddi\ ticket\ benefit\ gymnasium|kabaddi\ ticket\ benefits\ gymnasium|kabaddi\ ticket\ benefit\ courtyard|kabaddi\ ticket\ benefits\ courtyard|kabaddi\ ticket\ benefit\ garden|kabaddi\ ticket\ benefits\ garden|kabaddi\ ticket\ benefit\ rooftop|kabaddi\ ticket\ benefits\ rooftop|kabaddi\ ticket\ benefit\ clubhouse|kabaddi\ ticket\ benefits\ clubhouse|kabaddi\ ticket\ benefit\ lodge|kabaddi\ ticket\ benefits\ lodge|kabaddi\ ticket\ benefit\ resort|kabaddi\ ticket\ benefits\ resort|kabaddi\ ticket\ benefit\ \$5000|kabaddi\ ticket\ benefits\ \$5000|kabaddi\ ticket\ benefit\ worth\ \$5000|kabaddi\ ticket\ benefits\ worth\ \$5000|kabaddi\ ticket\ benefit\ up\ to\ \$5000|kabaddi\ ticket\ benefits\ up\ to\ \$5000|kabaddi\ ticket\ benefit\ \$925|kabaddi\ ticket\ benefits\ \$925|kabaddi\ ticket\ benefit\ \$975|kabaddi\ ticket\ benefits\ \$975|kabaddi\ ticket\ benefit\ per\ annum|kabaddi\ ticket\ benefits\ per\ annum|kabaddi\ ticket\ benefit\ each\ trimester|kabaddi\ ticket\ benefits\ each\ trimester|kabaddi\ ticket\ benefit\ per\ trimester|kabaddi\ ticket\ benefits\ per\ trimester|kabaddi\ ticket\ benefit\ every\ academic\ year|kabaddi\ ticket\ benefits\ every\ academic\ year|kabaddi\ ticket\ benefit\ each\ academic\ year|kabaddi\ ticket\ benefits\ each\ academic\ year|claim\ kabaddi\ ticket\ benefit|claim\ kabaddi\ ticket\ benefits|redeem\ kabaddi\ ticket\ benefit|redeem\ kabaddi\ ticket\ benefits|unlock\ kabaddi\ ticket\ benefit|unlock\ kabaddi\ ticket\ benefits|access\ kabaddi\ ticket\ benefit|access\ kabaddi\ ticket\ benefits|explore\ kabaddi\ ticket\ benefit|explore\ kabaddi\ ticket\ benefits|discover\ kabaddi\ ticket\ benefit|discover\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ \&\ bonuses|kabaddi\ ticket\ benefits\ \&\ bonuses|kabaddi\ ticket\ benefit\ \+\ bonuses|kabaddi\ ticket\ benefits\ \+\ bonuses|kabaddi\ ticket\ benefit\ \&\ offers|kabaddi\ ticket\ benefits\ \&\ offers|kabaddi\ ticket\ benefit\ \+\ offers|kabaddi\ ticket\ benefits\ \+\ offers|kabaddi\ ticket\ benefit\ \&\ deals|kabaddi\ ticket\ benefits\ \&\ deals|kabaddi\ ticket\ benefit\ \+\ deals|kabaddi\ ticket\ benefits\ \+\ deals|《kabaddi\ ticket\ benefit》|《kabaddi\ ticket\ benefits》|「kabaddi\ ticket\ benefit」|「kabaddi\ ticket\ benefits」|【kabaddi\ ticket\ benefit】|【kabaddi\ ticket\ benefits】|kabaddi\ ticket\ benefit%|kabaddi\ ticket\ benefits%|amazing\ kabaddi\ ticket\ benefit|amazing\ kabaddi\ ticket\ benefits|amazing\ kabaddi\ ticket\ benefit\ program|wonderful\ kabaddi\ ticket\ benefit|wonderful\ kabaddi\ ticket\ benefits|wonderful\ kabaddi\ ticket\ benefit\ program|outstanding\ kabaddi\ ticket\ benefit|outstanding\ kabaddi\ ticket\ benefits|outstanding\ kabaddi\ ticket\ benefit\ program|exceptional\ kabaddi\ ticket\ benefit|exceptional\ kabaddi\ ticket\ benefits|exceptional\ kabaddi\ ticket\ benefit\ program|special\ kabaddi\ ticket\ benefit|special\ kabaddi\ ticket\ benefits|special\ kabaddi\ ticket\ benefit\ program|unique\ kabaddi\ ticket\ benefit|unique\ kabaddi\ ticket\ benefits|unique\ kabaddi\ ticket\ benefit\ program|\$200\ kabaddi\ ticket\ benefit|\$200\ kabaddi\ ticket\ benefits|\$500\ kabaddi\ ticket\ benefit|\$500\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ up\ to\ \$500|kabaddi\ ticket\ benefits\ up\ to\ \$500|kabaddi\ ticket\ benefit\ on\ fridays|kabaddi\ ticket\ benefits\ on\ fridays|kabaddi\ ticket\ benefit\ on\ weekends|kabaddi\ ticket\ benefits\ on\ weekends|kabaddi\ ticket\ benefit\ every\ friday|kabaddi\ ticket\ benefit\ each\ friday|kabaddi\ ticket\ benefit\ for\ athletes|kabaddi\ ticket\ benefits\ for\ athletes|kabaddi\ ticket\ benefit\ for\ players|kabaddi\ ticket\ benefits\ for\ players|kabaddi\ ticket\ benefit\ for\ coaches|kabaddi\ ticket\ benefits\ for\ coaches|kabaddi\ ticket\ benefit\ for\ referees|kabaddi\ ticket\ benefits\ for\ referees|kabaddi\ ticket\ benefit\ for\ spectators|kabaddi\ ticket\ benefits\ for\ spectators|kabaddi\ ticket\ benefit\ for\ fans|kabaddi\ ticket\ benefits\ for\ fans|kabaddi\ ticket\ benefit\ for\ supporters|kabaddi\ ticket\ benefits\ for\ supporters|kabaddi\ ticket\ benefit\ field|kabaddi\ ticket\ benefits\ field|kabaddi\ ticket\ benefit\ court|kabaddi\ ticket\ benefits\ court|kabaddi\ ticket\ benefit\ pitch|kabaddi\ ticket\ benefits\ pitch|kabaddi\ ticket\ benefit\ rink|kabaddi\ ticket\ benefits\ rink|kabaddi\ ticket\ benefit\ pool|kabaddi\ ticket\ benefits\ pool|kabaddi\ ticket\ benefit\ track|kabaddi\ ticket\ benefits\ track|kabaddi\ ticket\ benefit\ trail|kabaddi\ ticket\ benefits\ trail|kabaddi\ ticket\ benefit\ beach|kabaddi\ ticket\ benefits\ beach|kabaddi\ ticket\ benefit\ \$5500|kabaddi\ ticket\ benefits\ \$5500|kabaddi\ ticket\ benefit\ worth\ \$5500|kabaddi\ ticket\ benefits\ worth\ \$5500|kabaddi\ ticket\ benefit\ up\ to\ \$5500|kabaddi\ ticket\ benefits\ up\ to\ \$5500|kabaddi\ ticket\ benefit\ \$1025|kabaddi\ ticket\ benefits\ \$1025|kabaddi\ ticket\ benefit\ \$1075|kabaddi\ ticket\ benefits\ \$1075|kabaddi\ ticket\ benefit\ each\ season|kabaddi\ ticket\ benefits\ each\ season|kabaddi\ ticket\ benefit\ per\ season|kabaddi\ ticket\ benefits\ per\ season|kabaddi\ ticket\ benefit\ every\ term|kabaddi\ ticket\ benefits\ every\ term|kabaddi\ ticket\ benefit\ each\ term|kabaddi\ ticket\ benefits\ each\ term|kabaddi\ ticket\ benefit\ per\ term|kabaddi\ ticket\ benefits\ per\ term|join\ kabaddi\ ticket\ benefit|join\ kabaddi\ ticket\ benefits|try\ kabaddi\ ticket\ benefit|try\ kabaddi\ ticket\ benefits|book\ kabaddi\ ticket\ benefit|book\ kabaddi\ ticket\ benefits|reserve\ kabaddi\ ticket\ benefit|reserve\ kabaddi\ ticket\ benefits|schedule\ kabaddi\ ticket\ benefit|schedule\ kabaddi\ ticket\ benefits|attend\ kabaddi\ ticket\ benefit|attend\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ \&\ prizes|kabaddi\ ticket\ benefits\ \&\ prizes|kabaddi\ ticket\ benefit\ \+\ prizes|kabaddi\ ticket\ benefits\ \+\ prizes|kabaddi\ ticket\ benefit\ \&\ gifts|kabaddi\ ticket\ benefits\ \&\ gifts|kabaddi\ ticket\ benefit\ \+\ gifts|kabaddi\ ticket\ benefits\ \+\ gifts|kabaddi\ ticket\ benefit\ \&\ treats|kabaddi\ ticket\ benefits\ \&\ treats|kabaddi\ ticket\ benefit\ \+\ treats|kabaddi\ ticket\ benefits\ \+\ treats|〔kabaddi\ ticket\ benefit〕|〔kabaddi\ ticket\ benefits〕|『kabaddi\ ticket\ benefit』|『kabaddi\ ticket\ benefits』|kabaddi\ ticket\ benefit_|kabaddi\ ticket\ benefits_|kabaddi\ ticket\ benefit>|kabaddi\ ticket\ benefits>|our\ weekly\ kabaddi\ ticket\ benefit|our\ weekly\ kabaddi\ ticket\ benefits|our\ monthly\ kabaddi\ ticket\ benefit|our\ monthly\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefits\ of\ \$75|weekly\ kabaddi\ ticket\ benefits\ package|kabaddi\ ticket\ benefit\ for\ casual\ staff|kabaddi\ ticket\ benefits\ for\ casual\ staff|kabaddi\ ticket\ benefit\ for\ agency\ staff|kabaddi\ ticket\ benefits\ for\ agency\ staff|kabaddi\ ticket\ benefit\ for\ associates|kabaddi\ ticket\ benefits\ for\ associates|kabaddi\ ticket\ benefit\ for\ consultants|kabaddi\ ticket\ benefits\ for\ consultants|kabaddi\ ticket\ benefit\ for\ bar\ staff|kabaddi\ ticket\ benefits\ for\ bar\ staff|kabaddi\ ticket\ benefit\ for\ leadership|kabaddi\ ticket\ benefits\ for\ leadership|kabaddi\ ticket\ benefit\ for\ supervisors|kabaddi\ ticket\ benefits\ for\ supervisors|kabaddi\ ticket\ benefit\ of\ 200\ dollars|kabaddi\ ticket\ benefits\ of\ 200\ dollars|kabaddi\ ticket\ benefit\ for\ employees\ only|kabaddi\ ticket\ benefits\ for\ employees\ only|kabaddi\ ticket\ benefit\ up\ to\ \$50|kabaddi\ ticket\ benefits\ up\ to\ \$50|kabaddi\ ticket\ benefit\ \$50|kabaddi\ ticket\ benefits\ \$50|kabaddi\ ticket\ benefit\ \-\ free|kabaddi\ ticket\ benefits\ \-\ free|kabaddi\ ticket\ benefit\ starting\ now|kabaddi\ ticket\ benefits\ starting\ now|unlimited\ kabaddi\ ticket\ benefit|unlimited\ kabaddi\ ticket\ benefits|unlimited\ kabaddi\ ticket\ benefit\ program|full\ kabaddi\ ticket\ benefit|full\ kabaddi\ ticket\ benefits|full\ kabaddi\ ticket\ benefit\ program|comprehensive\ kabaddi\ ticket\ benefit|comprehensive\ kabaddi\ ticket\ benefits|comprehensive\ kabaddi\ ticket\ benefit\ program|onsite\ kabaddi\ ticket\ benefit|onsite\ kabaddi\ ticket\ benefits|onsite\ kabaddi\ ticket\ benefit\ program|on\-site\ kabaddi\ ticket\ benefit|on\-site\ kabaddi\ ticket\ benefits|on\-site\ kabaddi\ ticket\ benefit\ program|kabaddi\ ticket\ benefit\ programme|kabaddi\ ticket\ benefits\ programme|kabaddi\ ticket\ benefit\ programmes|kabaddi\ ticket\ benefit\ \(annual\)|kabaddi\ ticket\ benefits\ \(annual\)|kabaddi\ ticket\ benefit\ covered|kabaddi\ ticket\ benefits\ covered|kabaddi\ ticket\ benefit\ upon\ joining|kabaddi\ ticket\ benefits\ upon\ joining|kabaddi\ ticket\ benefit\ on\ joining|kabaddi\ ticket\ benefit\ when\ you\ join|kabaddi\ ticket\ benefit\ program:|kabaddi\ ticket\ benefit\ program\?|kabaddi\ ticket\ benefits\ program:|\*\*kabaddi\ ticket\ benefit\ program\*\*|\*kabaddi\ ticket\ benefit\ program\*|kabaddi\ ticket\ benefit\ deals|kabaddi\ ticket\ benefit\ offers|kabaddi\ ticket\ benefits\ deals|kabaddi\ ticket\ benefits\ offers|kabaddi\ ticket\ benefit\ included\?|kabaddi\ ticket\ benefits\ included\?|kabaddi\ ticket\ benefit\ guaranteed|kabaddi\ ticket\ benefits\ guaranteed|kabaddi\ ticket\ benefit\ on\ us|kabaddi\ ticket\ benefits\ on\ us|kabaddi\ ticket\ benefit\ too|kabaddi\ ticket\ benefits\ too|kabaddi\ ticket\ benefit\ in\ pay|kabaddi\ ticket\ benefits\ in\ pay|kabaddi\ ticket\ benefit\ \(level\ 2\)|kabaddi\ ticket\ benefits\ \(level\ 2\)|kabaddi\ ticket\ benefit\ level\ 2|kabaddi\ ticket\ benefits\ level\ 2|kabaddi\ ticket\ benefit\ \(level\ 3\)|kabaddi\ ticket\ benefit\ level\ 3|kabaddi\ ticket\ benefit\ \(optional\)|kabaddi\ ticket\ benefits\ \(optional\)|kabaddi\ ticket\ benefit\ \(voluntary\)|kabaddi\ ticket\ benefits\ \(voluntary\)|kabaddi\ ticket\ benefit\ \(elective\)|kabaddi\ ticket\ benefits\ \(elective\)|kabaddi\ ticket\ benefit\ \(extra\)|kabaddi\ ticket\ benefits\ \(extra\)|kabaddi\ ticket\ benefit\ \(bonus\)|kabaddi\ ticket\ benefits\ \(bonus\)|kabaddi\ ticket\ benefit\ \(additional\)|kabaddi\ ticket\ benefits\ \(additional\)|kabaddi\ ticket\ benefit\ \(available\)|kabaddi\ ticket\ benefits\ \(available\)|kabaddi\ ticket\ benefit\ \(offered\)|kabaddi\ ticket\ benefits\ \(offered\)|kabaddi\ ticket\ benefit\ \(provided\)|kabaddi\ ticket\ benefits\ \(provided\)|kabaddi\ ticket\ benefit\ \(complimentary\)|kabaddi\ ticket\ benefits\ \(complimentary\)|kabaddi\ ticket\ benefit\ \(free\ of\ charge\)|kabaddi\ ticket\ benefits\ \(free\ of\ charge\)|kabaddi\ ticket\ benefit\ \(at\ no\ cost\)|kabaddi\ ticket\ benefits\ \(at\ no\ cost\)|kabaddi\ ticket\ benefit\ \(where\ applicable\)|kabaddi\ ticket\ benefits\ \(where\ applicable\)|kabaddi\ ticket\ benefit\ \(subject\ to\ availability\)|kabaddi\ ticket\ benefits\ \(subject\ to\ availability\)|kabaddi\ ticket\ benefit\ \(terms\ apply\)|kabaddi\ ticket\ benefits\ \(terms\ apply\)|kabaddi\ ticket\ benefit\ optional|kabaddi\ ticket\ benefits\ optional|optional\ kabaddi\ ticket\ benefit|optional\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ optional\ benefit|kabaddi\ ticket\ optional\ benefits|kabaddi\ ticket\ benefit\ as\ an\ extra|kabaddi\ ticket\ benefits\ as\ an\ extra|kabaddi\ ticket\ benefit\ as\ a\ bonus|kabaddi\ ticket\ benefits\ as\ a\ bonus|kabaddi\ ticket\ benefit\ where\ applicable|kabaddi\ ticket\ benefits\ where\ applicable|kabaddi\ ticket\ benefit\ subject\ to\ availability|kabaddi\ ticket\ benefits\ subject\ to\ availability|kabaddi\ ticket\ benefit\ terms\ apply|kabaddi\ ticket\ benefits\ terms\ apply|kabaddi\ ticket\ benefit\ at\ no\ extra\ cost|kabaddi\ ticket\ benefits\ at\ no\ extra\ cost|kabaddi\ ticket\ benefit\ free\ of\ charge|kabaddi\ ticket\ benefits\ free\ of\ charge|kabaddi\ ticket\ benefit\ at\ no\ charge|kabaddi\ ticket\ benefits\ at\ no\ charge|kabaddi\ ticket\ benefit\ as\ part\ of\ compensation|kabaddi\ ticket\ benefits\ as\ part\ of\ compensation|kabaddi\ ticket\ benefit\ available\ now|kabaddi\ ticket\ benefits\ available\ now|kabaddi\ ticket\ benefit\ to\ employees|kabaddi\ ticket\ benefits\ to\ employees|kabaddi\ ticket\ benefit\ offering|kabaddi\ ticket\ benefits\ offering|kabaddi\ ticket\ benefit\ as\ well|kabaddi\ ticket\ benefits\ as\ well|kabaddi\ ticket\ benefit\ daily|kabaddi\ ticket\ benefits\ daily|kabaddi\ ticket\ benefit\ at\ work|kabaddi\ ticket\ benefits\ at\ work|kabaddi\ ticket\ benefit\ on\ site|kabaddi\ ticket\ benefits\ on\ site|kabaddi\ ticket\ benefit\ program\ at\ work|kabaddi\ ticket\ benefit\ program\ on\ site|kabaddi\ ticket\ benefit—included|kabaddi\ ticket\ benefits—included|kabaddi\ ticket\ benefit\ \&\ program|kabaddi\ ticket\ benefits\ \&\ program|kabaddi\ ticket\ benefit\ \(no\ cost\)|kabaddi\ ticket\ benefits\ \(no\ cost\)|kabaddi\ ticket\ benefit\ for\ the\ season|kabaddi\ ticket\ benefits\ for\ the\ season|eligible\ for\ kabaddi\ ticket\ benefit|eligible\ for\ kabaddi\ ticket\ benefits|kabaddi\ ticket\ benefit\ eligible|kabaddi\ ticket\ benefits\ eligible|free\ kabaddi\ ticket\ benefit\ \(optional\)|free\ kabaddi\ ticket\ benefits\ \(optional\)|kabaddi\ ticket\ benefit\ \(perk\)|kabaddi\ ticket\ benefits\ \(perk\)|kabaddi\ ticket\ benefit\ \(yearly\)|kabaddi\ ticket\ benefits\ \(yearly\)|kabaddi\ ticket\ benefit\ \(seasonal\)|kabaddi\ ticket\ benefits\ \(seasonal\)|kabaddi\ ticket\ benefit\ \(unlimited\)|kabaddi\ ticket\ benefits\ \(unlimited\)|kabaddi\ ticket\ benefit\ \(for\ all\)|kabaddi\ ticket\ benefits\ \(for\ all\)|kabaddi\ ticket\ benefit\ \(season\)|kabaddi\ ticket\ benefits\ \(season\)|kabaddi\ ticket\ benefit\ for\ wife|kabaddi\ ticket\ benefits\ for\ wife|kabaddi\ ticket\ benefit\ for\ baby|kabaddi\ ticket\ benefits\ for\ baby|kabaddi\ ticket\ benefit\ for\ woman|kabaddi\ ticket\ benefits\ for\ woman|kabaddi\ ticket\ benefits\ for\ man)[.!)]?$/.test(x));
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
