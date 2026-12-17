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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gigue\ allowance\ benefit|gigue\ allowance\ benefit\ program|gigue\ allowance\ provided\ benefit|gigue\ allowance\ allowance\ benefit|gigue\ allowance\ stipend\ benefit|gigue\ allowance\ coverage\ benefit|gigue\ allowance\ perk\ benefit\ program|gigue\ allowance\ access\ benefit\ program|gigue\ allowance\ benefit\ provided|employee\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\ program\ provided|gigue\ allowance\ benefits|gigue\ allowance\ benefit\ included|gigue\ allowance\ benefit\ package|includes\ gigue\ allowance\ benefit|free\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\-program|gigue\-allowance\ benefit\-program|gigue\ allowance\ benefit\ plan|gigue\ allowance\ benefit\ offered|gigue\ allowance\ benefits\ program|gigue\ allowance\-benefit|gigue\-allowance\ benefit|gigue\-allowance\-benefit|gigue\ allowance\-benefit\ program|gigue\ allowance\ benefits\ package|employee\ gigue\ allowance\ benefits|gigue\ allowance\ benefits\ included|gigue\-allowance\ benefits|gigue\ allowance\ benefits\ plan|gigue\ allowance\ benefits\ offered|includes\ gigue\ allowance\ benefits|free\ gigue\ allowance\ benefits|a\ gigue\ allowance\ benefit|the\ gigue\ allowance\ benefit|\(gigue\ allowance\ benefit\)|gigue\ allowance\ benefit\?|gigue\ allowance\ benefit:|gigue–allowance\ benefit|a\ gigue\ allowance\ benefits|the\ gigue\ allowance\ benefits|free\ gigue\ allowance\ benefits\ program|includes\ gigue\ allowance\ benefit\ program|free\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ available|gigue\ allowance\ benefits\ available|our\ gigue\ allowance\ benefit|with\ gigue\ allowance\ benefit|gigue\ allowance–benefit|gigue\ allowance\ benefit\ for\ employees|gigue\ allowance\ benefits\ for\ employees|gigue\ allowance\ benefit\ for\ staff|gigue\ allowance\ benefits\ for\ staff|gigue\ allowance\ benefit\ for\ all\ staff|gigue\ allowance\ benefits\ for\ all\ staff|gigue—allowance\ benefit|gigue\ allowance—benefit|gigue—allowance\ benefits|gigue\ allowance—benefits|gigue–allowance\ benefits|gigue\ allowance–benefits|gigue\ allowance\-benefits|gigue\-allowance\-benefits|gigue\ allowance\-benefits\ program|gigue\-allowance\ benefits\ program|gigue\ allowance\ benefit\ for\ all\ employees|gigue\ allowance\ benefits\ for\ all\ employees|gigue\-allowance\ benefit\ program|gigue\-allowance\ benefit\ plan|gigue\-allowance\ benefits\ plan|gigue\ allowance\ benefit\ programs|gigue\ allowance\ benefits\ programs|gigue\ allowance\ benefits\-program|gigue–allowance\ benefit\ program|gigue—allowance\ benefit\ program|a\ gigue\ allowance\ benefit\ program|the\ gigue\ allowance\ benefit\ program|a\ gigue\ allowance\ benefits\ program|gigue–allowance–benefit|gigue–allowance–benefits|gigue—allowance—benefit|gigue\ allowance\ benefit\ for\ team|gigue\ allowance\ benefits\ for\ team|gigue\ allowance\ benefit\ for\ the\ team|gigue\ allowance\ benefits\ for\ the\ team|including\ gigue\ allowance\ benefit|including\ gigue\ allowance\ benefits|includes\ a\ gigue\ allowance\ benefit|includes\ the\ gigue\ allowance\ benefit|including\ a\ gigue\ allowance\ benefit|including\ the\ gigue\ allowance\ benefit|your\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\ packages|gigue\ allowance\ benefit\ plans|gigue\ allowance\ benefits\ packages|gigue\ allowance\ benefits\ plans|gigue\ allowance\ benefit\ for\ everyone|gigue\ allowance\ benefits\ for\ everyone|gigue\ allowance\ benefit\ for\ members|gigue\ allowance\ benefit\ for\ workers|gigue—allowance—benefits|gigue\ allowance\ benefit\ for\ team\ members|gigue\ allowance\ benefit\ for\ colleagues|gigue\ allowance\ benefits\ for\ colleagues|gigue\ allowance\ benefit\ for\ teammates|gigue\ allowance\ benefits\ for\ teammates|gigue\ allowance\ benefits\ for\ workers|gigue\ allowance\ benefit\ for\ all\ workers|gigue\ allowance\ benefit\ for\ personnel|gigue\ allowance\ benefits\ for\ personnel|gigue\ allowance\ benefits\ for\ all\ workers|gigue\ allowance\ benefits\ for\ all\ members|gigue\ allowance\ benefit\ for\ all\ members|gigue\ allowance\ benefit\ program\ for\ employees|gigue\ allowance\ benefits\ program\ for\ employees|gigue\ allowance\ benefit\ plan\ for\ staff|gigue\ allowance\ benefits\ plan\ for\ staff|gigue\ allowance\ benefit\ program\ for\ staff|gigue\ allowance\ benefit\ plan\ for\ employees|gigue\ allowance\ benefits\ program\ for\ staff|gigue\ allowance\ benefits\ plan\ for\ employees|gigue\ allowance\ benefit\ for\ our\ staff|gigue\ allowance\ benefits\ for\ our\ staff|gigue\ allowance\ benefit\ for\ our\ team|gigue\ allowance\ benefits\ for\ our\ team|gigue\ allowance\ benefit\ for\ our\ employees|employee\ gigue\ allowance\ benefit\ program|employee\ gigue\ allowance\ benefits\ program|employee\ gigue\ allowance\ benefit\ plan|employees\ gigue\ allowance\ benefit\ program|staff\ gigue\ allowance\ benefit\ program|monthly\ gigue\ allowance\ benefit|monthly\ gigue\ allowance\ benefits|monthly\ gigue\ allowance\ benefit\ program|monthly\ gigue\ allowance\ benefits\ program|monthly\ gigue\ allowance\ benefit\ plan|monthly\ gigue\ allowance\ benefits\ plan|free\ gigue\ allowance\ benefit\ plan|free\ gigue\ allowance\ benefits\ plan|gigue\ allowance\ benefit\ plan\ provided|gigue\ allowance\ benefits\ plan\ provided|gigue\ allowance\ benefit\ package\ provided|our\ gigue\ allowance\ benefits|gigue\-allowance\ benefit\ for\ staff|gigue\-allowance\ benefits\ for\ staff|gigue\-allowance\ benefit\ for\ employees|gigue\-allowance\ benefit\ for\ team|gigue\-allowance\ benefit\ for\ all\ employees|gigue\-allowance\ benefit\ for\ all\ staff|gigue\ allowance\ benefit\ for\ contractors|gigue\ allowance\ benefits\ for\ contractors|gigue\ allowance\ benefit\ scheme|gigue\ allowance\ benefits\ scheme|a\ gigue\-allowance\-benefit|a\ gigue\-allowance\ benefit|a\ gigue\ allowance\-benefit|the\ gigue\-allowance\-benefit|the\ gigue\-allowance\ benefits|the\ gigue\ allowance\-benefits|the\ gigue\-allowance\-benefits|gigue\-allowance\ benefits\ programs|gigue\-allowance\-benefits\ programs|gigue\ allowance\-benefits\ programs|annual\ gigue\ allowance\ benefit|annual\ gigue\ allowance\ benefits|annual\ gigue\ allowance\ benefit\ program|annual\ gigue\ allowance\ benefit\ plan|gigue\ allowance\ benefit\ for\ interns|gigue\ allowance\ benefits\ for\ interns|gigue\ allowance\ benefit\ program\ for\ interns|generous\ gigue\ allowance\ benefit|generous\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ for\ you|gigue\ allowance\ benefits\ for\ you|with\ a\ gigue\ allowance\ benefit|with\ a\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ program\ for\ team|gigue\ allowance\ benefits\ program\ for\ team|gigue\ allowance\ benefit\ plan\ for\ team|gigue\ allowance\ benefits\ plan\ for\ team|gigue\ allowance\ benefit\ program\ for\ the\ team|gigue\ allowance\ benefit\ plan\ for\ the\ team|gigue\ allowance\ benefit\ program\ for\ our\ team|gigue\ allowance\ benefit\ plan\ for\ our\ team|gigue\ allowance\ benefit\ package\ for\ team|gigue\ allowance\ benefits\ package\ for\ team|gigue\ allowance\ benefit\ programs\ for\ team|gigue\ allowance\ benefit\ plans\ for\ team|gigue\ allowance\ benefit\ for\ new\ hires|gigue\ allowance\ benefits\ for\ new\ hires|gigue\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ gigue\ allowance\ benefit|quarterly\ gigue\ allowance\ benefits|quarterly\ gigue\ allowance\ benefit\ program|quarterly\ gigue\ allowance\ benefit\ plan|gigue\ allowances\ benefit|gigue\ allowances\ benefits|gigue\ allowance\ benefit\ monthly|gigue\ allowance\ benefits\ monthly|wellness\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\.\.\.|gigue\ allowance\ benefit\ program\ for\ all\ employees|gigue\ allowance\ benefit\ plan\ for\ all\ staff|gigue\ allowance\ benefit\ package\ for\ employees|gigue\ allowance\ benefit\ program\ for\ contractors|gigue\ allowance\ benefit\ scheme\ for\ employees|gigue\ allowance\ benefit\ for\ all\ team\ members|gigue\ allowance\ benefit\ available\ for\ employees|gigue\ allowance\ benefit\ included\ for\ staff|gigue\ allowance\ benefit\ stipend|gigue\ allowance\ benefit\ of\ \$100|gigue\ allowance\ benefits\ program\ for\ all\ employees|gigue\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ gigue\ allowance\ benefit|free\ monthly\ gigue\ allowance\ benefits|monthly\ free\ gigue\ allowance\ benefit|free\ weekly\ gigue\ allowance\ benefit|free\ annual\ gigue\ allowance\ benefit|free\ quarterly\ gigue\ allowance\ benefit|weekly\ gigue\ allowance\ benefit|weekly\ gigue\ allowance\ benefits|daily\ gigue\ allowance\ benefit|daily\ gigue\ allowance\ benefits|generous\ gigue\ allowance\ benefit\ program|generous\ gigue\ allowance\ benefits\ program|generous\ gigue\ allowance\ benefit\ plan|generous\ gigue\ allowance\ benefit\ package|monthly\ gigue\ allowance\ benefit\ package|monthly\ gigue\ allowance\ benefits\ package|annual\ gigue\ allowance\ benefit\ package|quarterly\ gigue\ allowance\ benefit\ package|weekly\ gigue\ allowance\ benefit\ package|monthly\ gigue\ allowance\ stipend\ benefit|gigue\ allowance\ benefit\ entitlement|gigue\ allowance\ benefits\ entitlement|gigue\ allowance\ benefit\ offer|gigue\ allowance\ benefits\ offer|gigue\ allowance\ benefit\ perk|gigue\ allowance\ benefits\ perk|gigue\ allowance\ benefit\ available\ for\ staff|gigue\ allowance\ benefit\ \(included\)|gigue\ allowance\ benefits\ \(included\)|free\ gigue\ allowance\ benefit\ for\ staff|free\ gigue\ allowance\ benefits\ for\ staff|free\ gigue\ allowance\ benefit\ for\ employees|free\ gigue\ allowance\ benefits\ for\ employees|free\ gigue\ allowance\ benefit\ for\ team|free\ gigue\ allowance\ benefit\ for\ all\ staff|free\ gigue\ allowance\ benefit\ for\ our\ staff|free\ gigue\ allowance\ benefit\ for\ our\ team|our\ gigue\ allowance\ benefit\ program|our\ gigue\ allowance\ benefits\ program|our\ gigue\ allowance\ benefit\ plan|our\ gigue\ allowance\ benefits\ plan|our\ gigue\ allowance\ benefit\ package|our\ gigue\ allowance\ benefits\ package|your\ gigue\ allowance\ benefit\ program|your\ gigue\ allowance\ benefit\ plan|gigue\ allowance\ benefit\ for\ remote\ staff|gigue\ allowance\ benefits\ for\ remote\ staff|gigue\ allowance\ benefit\ for\ remote\ employees|gigue\ allowance\ benefits\ for\ remote\ employees|gigue\ allowance\ benefit\ for\ remote\ team|gigue\ allowance\ benefit\ for\ remote\ workers|gigue\ allowance\ benefit\ for\ remote\ team\ members|remote\ gigue\ allowance\ benefit|remote\ gigue\ allowance\ benefits|remote\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ for\ hybrid\ staff|gigue\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\ for\ on\-site\ staff|staff\ gigue\ allowance\ benefit|staff\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ schemes|gigue\ allowance\ benefits\ schemes|gigue\ allowance\ benefit\ of\ \$50|gigue\ allowance\ benefits\ of\ \$50|gigue\ allowance\ benefit\ of\ \$25|gigue\ allowance\ benefit\ of\ \$200|monthly\ free\ gigue\ allowance\ benefits|free\ monthly\ gigue\ allowance\ benefit\ program|with\ gigue\ allowance\ benefits|with\ the\ gigue\ allowance\ benefit|with\ the\ gigue\ allowance\ benefits|our\ gigue\ allowance\ benefit\ for\ staff|our\ gigue\ allowance\ benefits\ for\ staff|our\ gigue\ allowance\ benefit\ for\ employees|our\ gigue\ allowance\ benefit\ for\ team|your\ gigue\ allowance\ benefit\ for\ staff|gigue\ allowance\ benefits\ provided|gigue\ allowance\ benefit\ provided\ for\ staff|weekly\ gigue\ allowance\ benefit\ program|weekly\ gigue\ allowance\ benefits\ program|weekly\ gigue\ allowance\ benefit\ plan|daily\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ for\ part\-timers|gigue\ allowance\ benefits\ for\ part\-timers|gigue\ allowance\ benefit\ for\ part\-time\ staff|gigue\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ gigue\ allowance\ benefit|complimentary\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ for\ vendors|gigue\ allowance\ benefits\ for\ vendors|gigue\ allowance\ benefit\ onsite|gigue\ allowance\ benefits\ onsite|gigue\ allowance\ benefit\ on\-site|gigue\ allowance\ benefit\ for\ seasonal\ staff|gigue\ allowance\ benefits\ for\ seasonal\ staff|gigue\ allowance\ benefit\ for\ temporary\ staff|gigue\ allowance\ benefits\ for\ temporary\ staff|gigue\ allowance\ benefit\ for\ contract\ staff|gigue\ allowance\ benefits\ for\ contract\ staff|gigue\ allowance\ benefits\ for\ on\-site\ staff|gigue\ allowance\ benefits\ for\ on\-site\ employees|gigue\ allowance\ benefits\ for\ hybrid\ staff|gigue\ allowance\ benefits\ for\ hybrid\ employees|gigue\ allowance\ benefit\ for\ hybrid\ team|gigue\ allowance\ benefits\ for\ hybrid\ team|gigue\ allowance\ benefits\ for\ remote\ workers|gigue\ allowance\ benefit\ for\ on\-site\ team|gigue\ allowance\ benefits\ for\ on\-site\ team|gigue\ allowance\ benefit\ for\ on\-site\ workers|gigue\ allowance\ benefits\ for\ on\-site\ workers|gigue\ allowance\ benefit\ included\ for\ everyone|gigue\ allowance\ benefits\ included\ for\ everyone|gigue\ allowance\ benefit\ \(free\)|gigue\ allowance\ benefits\ \(free\)|gigue\ allowance\ benefit\ for\ seasonal\ employees|gigue\ allowance\ benefit\ for\ temporary\ employees|seasonal\ gigue\ allowance\ benefit|temporary\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\ for\ seasonal\ workers|gigue\ allowance\ benefits\ for\ seasonal\ workers|gigue\ allowance\ benefit\ for\ contract\ workers|gigue\ allowance\ benefits\ for\ contract\ workers|gigue\ allowance\ benefit\ for\ hybrid\ workers|gigue\ allowance\ benefits\ for\ hybrid\ workers|gigue\ allowance\ benefit\ options|gigue\ allowance\ benefits\ options|gigue\ allowance\ benefit\ option|gigue\ allowance\ benefit\ for\ volunteers|gigue\ allowance\ benefits\ for\ volunteers|gigue\ allowance\ benefits\?|gigue\ allowance\ benefits:|gigue\ allowance\ benefits\.|gigue\ allowance\ benefits!|gigue\ allowance\ benefits\)|gigue\ allowance\ benefit\ included\ for\ all|employees\ gigue\ allowance\ benefit|employees\ gigue\ allowance\ benefits|a\ gigue\ allowance\ benefit\ for\ employees|a\ gigue\ allowance\ benefit\ for\ staff|the\ gigue\ allowance\ benefit\ for\ employees|the\ gigue\ allowance\ benefit\ for\ staff|gigue\ allowance\ benefit\ for\ the\ whole\ team|gigue\ allowance\ benefits\ for\ the\ whole\ team|gigue\ allowance\ benefit\ for\ everybody|gigue\ allowance\ benefits\ for\ everybody|paid\ gigue\ allowance\ benefit|paid\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ reimbursement|gigue\ allowance\ benefits\ reimbursement|gigue\ allowance\ benefit\ for\ new\ staff|gigue\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ gigue\ allowance\ benefit|includes\ generous\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\ for\ new\ employees|gigue\ allowance\ benefits\ for\ new\ employees|gigue\ allowance\ benefit\ for\ all|gigue\ allowance\ benefits\ for\ all|gigue\ allowance\ benefit\ for\ the\ staff|gigue\ allowance\ benefits\ for\ the\ staff|gigue\ allowance\ benefit\ for\ the\ employees|gigue\ allowance\ benefits\ for\ the\ employees|gigue\ allowance\ benefit\ for\ people|gigue\ allowance\ benefits\ for\ people|gigue\ allowance\ benefit\ for\ the\ office|gigue\ allowance\ benefits\ for\ the\ office|offers\ gigue\ allowance\ benefit|offers\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ at\ no\ cost|gigue\ allowance\ benefits\ at\ no\ cost|gigue\ allowance\ benefit\ annually|gigue\ allowance\ benefits\ annually|gigue\ allowance\ benefit\ yearly|gigue\ allowance\ benefits\ yearly|gigue\ allowance\ benefit\ for\ staff\ members|gigue\ allowance\ benefits\ for\ staff\ members|gigue\ allowance\ benefit\ of\ \$75|gigue\ allowance\ benefit\ of\ \$150|gigue\ allowance\ benefit\ of\ \$1000|yearly\ gigue\ allowance\ benefit|yearly\ gigue\ allowance\ benefits|we\ offer\ a\ gigue\ allowance\ benefit|we\ offer\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\ applies|gigue\ allowance\ benefits\ apply|gigue\ allowance\ benefit\ eligibility|gigue\ allowance\ benefits\ eligibility|gigue\ allowance\ benefit\ for\ freelancers|gigue\ allowance\ benefits\ for\ freelancers|gigue\ allowance\ benefit\ for\ gig\ workers|gigue\ allowance\ benefit\ for\ shift\ workers|gigue\ allowance\ benefit\ for\ night\ staff|gigue\ allowance\ benefit\ for\ weekend\ staff|gigue\ allowance\ benefit\ for\ hourly\ staff|gigue\ allowance\ benefit\ for\ managers|gigue\ allowance\ benefit\ for\ directors|gigue\ allowance\ benefit\ for\ drivers|gigue\ allowance\ benefit\ for\ nurses|gigue\ allowance\ benefit\ for\ trainees|gigue\ allowance\ benefit\ for\ part\-time\ workers|gigue\ allowance\ benefits\ for\ part\-time\ workers|gigue\ allowance\ benefit\ for\ full\-time\ workers|gigue\ allowance\ benefits\ for\ full\-time\ workers|gigue\ allowance\ benefit\ for\ our\ contractors|gigue\ allowance\ benefits\ for\ our\ contractors|gigue\ allowance\ benefit\ of\ \$250|gigue\ allowance\ benefit\ of\ \$300|gigue\ allowance\ benefit\ worth\ \$100|gigue\ allowance\ benefit\ worth\ \$500|gigue\ allowance\ benefit\ up\ to\ \$100|gigue\ allowance\ benefits\ up\ to\ \$100|gigue\ allowance\ benefit\ \(monthly\)|gigue\ allowance\ benefits\ \(monthly\)|gigue\ allowance\ benefit\ \(remote\)|gigue\ allowance\ benefit\ \(for\ employees\)|gigue\ allowance\ benefit\ subsidy|gigue\ allowance\ benefit\ discount|gigue\ allowance\ benefit\ voucher|subsidized\ gigue\ allowance\ benefit|subsidized\ gigue\ allowance\ benefits|company\ gigue\ allowance\ benefit|company\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ –\ program|gigue\ allowance\ benefit\ –\ included|gigue\ allowance\ benefit!!|gigue\ allowance\ benefits!!|gigue\ allowance\ benefit!\?|gigue\ allowance\ benefit\ for\ students|gigue\ allowance\ benefits\ for\ students|gigue\ allowance\ benefit\ for\ learners|gigue\ allowance\ benefits\ for\ learners|gigue\ allowance\ benefit\ for\ pupils|gigue\ allowance\ benefit\ for\ teachers|gigue\ allowance\ benefit\ for\ parents|gigue\ allowance\ benefit\ for\ graduates|gigue\ allowance\ benefit\ for\ alumni|gigue\ allowance\ benefit\ for\ a\ student|student\ gigue\ allowance\ benefit|student\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ credit|gigue\ allowance\ benefits\ credit|gigue\ allowance\ benefit\ credits|gigue\ allowance\ benefit\ worth\ \$250|gigue\ allowance\ benefits\ worth\ \$250|gigue\ allowance\ benefit\ worth\ \$50|gigue\ allowance\ benefit\ worth\ \$200|gigue\ allowance\ benefit\ worth\ \$75|gigue\ allowance\ benefit\ worth\ \$150|gigue\ allowance\ benefit\ of\ \$500|gigue\ allowance\ benefits\ of\ \$500|gigue\ allowance\ benefit\ up\ to\ \$250|gigue\ allowance\ benefits\ up\ to\ \$250|gigue\ allowance\ benefit\ allowance|gigue\ allowance\ benefits\ allowance|gigue\ allowance\ benefit\ cashback|gigue\ allowance\ benefit\ rebate|gigue\ allowance\ benefit\ refund|gigue\ allowance\ benefit\-programs|gigue\ allowance\ benefits\-programs|gigue\ allowance\ benefit\-plans|gigue\ allowance\ benefit\-packages|gigue\ allowance\ benefit–program|gigue\ allowance\ benefit–programs|gigue\ allowance\ benefit–plan|gigue\ allowance\ benefit–plans|gigue\ allowance\ benefit–package|gigue\ allowance\ benefit–packages|gigue\ allowance\ benefits–program|gigue\ allowance\ benefits–programs|gigue\ allowance\ benefit—program|gigue\ allowance\ benefit—programs|gigue\ allowance\ benefit—plan|gigue\ allowance\ benefit—package|gigue\ allowance\ benefit\ \(staff\)|gigue\ allowance\ benefits\ \(staff\)|gigue\ allowance\ benefit\ \(employees\)|gigue\ allowance\ benefit\ \(team\)|gigue\ allowance\ benefit\ \(all\ staff\)|gigue\ allowance\ benefit\ \(everyone\)|gigue\ allowance\ benefit\ \(for\ staff\)|no\ gigue\ allowance\ benefit|no\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ policy|gigue\ allowance\ benefits\ policy|gigue\ allowance\ benefit\ policies|gigue\ allowance\ benefits–plan|gigue\ allowance\ benefits–plans|gigue\ allowance\ benefits–package|gigue\ allowance\ benefits–packages|gigue\ allowance\ benefits—program|gigue\ allowance\ benefits—programs|gigue\ allowance\ benefits—plan|gigue\ allowance\ benefits—plans|gigue\ allowance\ benefits—package|gigue\ allowance\ benefits—packages|gigue\ allowance\ benefit—plans|gigue\ allowance\ benefit—packages|gigue\ allowance\ benefit\-perk|gigue\ allowance\ benefit\-perks|gigue\ allowance\ benefits\-perk|gigue\ allowance\ benefit\-scheme|gigue\ allowance\ benefit\-schemes|gigue\ allowance\ benefit\-option|gigue\ allowance\ benefit\-options|gigue\ allowance\ benefit\-policy|gigue\ allowance\ benefit\-policies|gigue\ allowance\ benefit\-entitlement|gigue\ allowance\ benefit\-reimbursement|gigue\ allowance\ benefit\-stipend|gigue\ allowance\ benefit\-allowance|a\ gigue\ allowance\ benefit\ plan|a\ gigue\ allowance\ benefit\ plans|a\ gigue\ allowance\ benefit\ package|a\ gigue\ allowance\ benefit\ packages|a\ gigue\ allowance\ benefits\ plan|a\ gigue\ allowance\ benefits\ package|a\ gigue\ allowance\ benefit\ perk|a\ gigue\ allowance\ benefit\ scheme|a\ gigue\ allowance\ benefit\ policy|the\ gigue\ allowance\ benefit\ plan|the\ gigue\ allowance\ benefit\ package|the\ gigue\ allowance\ benefits\ plan|the\ gigue\ allowance\ benefits\ package|the\ gigue\ allowance\ benefit\ perk|the\ gigue\ allowance\ benefit\ scheme|gigue\ allowance\ benefit\ today|gigue\ allowance\ benefits\ today|gigue\ allowance\ benefit\ now|gigue\ allowance\ benefits\ now|gigue\ allowance\ benefit\ plan\ today|gigue\ allowance\ benefit\ program\ today|gigue\ allowance\ benefit\ of\ \$400|gigue\ allowance\ benefits\ of\ \$400|gigue\ allowance\ benefit\ worth\ \$400|gigue\ allowance\ benefits\ worth\ \$400|gigue\ allowance\ benefit\ up\ to\ \$400|gigue\ allowance\ benefits\ up\ to\ \$400|gigue\ allowance\ benefit\ of\ \$600|gigue\ allowance\ benefits\ of\ \$600|gigue\ allowance\ benefit\ worth\ \$600|gigue\ allowance\ benefits\ worth\ \$600|gigue\ allowance\ benefit\ up\ to\ \$600|gigue\ allowance\ benefits\ up\ to\ \$600|gigue\ allowance\ benefit\ of\ \$800|gigue\ allowance\ benefits\ of\ \$800|gigue\ allowance\ benefit\ worth\ \$800|gigue\ allowance\ benefits\ worth\ \$800|gigue\ allowance\ benefit\ up\ to\ \$800|gigue\ allowance\ benefits\ up\ to\ \$800|gigue\ allowance\ benefit\ for\ dads|gigue\ allowance\ benefits\ for\ dads|gigue\ allowance\ benefit\ for\ fathers|gigue\ allowance\ benefits\ for\ fathers|gigue\ allowance\ benefits\ for\ parents|gigue\ allowance\ benefit\ for\ crew|gigue\ allowance\ benefits\ for\ crew|gigue\ allowance\ benefit\ for\ aides|gigue\ allowance\ benefits\ for\ aides|gigue\ allowance\ benefit\ for\ temps|gigue\ allowance\ benefits\ for\ temps|gigue\ allowance\ benefit\ for\ helpers|gigue\ allowance\ benefits\ for\ helpers|gigue\ allowance\ benefit\ for\ apprentices|gigue\ allowance\ benefits\ for\ apprentices|gigue\ allowance\ benefit\ for\ applicants|gigue\ allowance\ benefits\ for\ applicants|gigue\ allowance\ benefit\ for\ candidates|gigue\ allowance\ benefits\ for\ candidates|gigue\ allowance\ benefit\ for\ executives|gigue\ allowance\ benefits\ for\ executives|gigue\ allowance\ benefit\ bonus|gigue\ allowance\ benefits\ bonus|gigue\ allowance\ benefit\ grant|gigue\ allowance\ benefits\ grant|gigue\ allowance\ benefit\ points|gigue\ allowance\ benefits\ points|gigue\ allowance\ benefit\ reward|gigue\ allowance\ benefits\ reward|gigue\ allowance\ benefit\ coverage|gigue\ allowance\ benefits\ coverage|gigue\ allowance\ benefit\ fund|gigue\ allowance\ benefits\ fund|gigue\ allowance\ benefit\ support|gigue\ allowance\ benefits\ support|additional\ gigue\ allowance\ benefit|additional\ gigue\ allowance\ benefits|extra\ gigue\ allowance\ benefit|extra\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ \$400|gigue\ allowance\ benefits\ \$400|gigue\ allowance\ benefit\ \$600|gigue\ allowance\ benefits\ \$600|gigue\ allowance\ benefit\ \$800|gigue\ allowance\ benefits\ \$800|gigue\ allowance\ benefit\ \$900|gigue\ allowance\ benefits\ \$900|gigue\ allowance\ benefit\ of\ \$900|gigue\ allowance\ benefits\ of\ \$900|gigue\ allowance\ benefit\ worth\ \$900|gigue\ allowance\ benefits\ worth\ \$900|gigue\ allowance\ benefit\ up\ to\ \$900|gigue\ allowance\ benefits\ up\ to\ \$900|gigue\ allowance\ benefit\ for\ moms|gigue\ allowance\ benefits\ for\ moms|gigue\ allowance\ benefit\ for\ mothers|gigue\ allowance\ benefits\ for\ mothers|gigue\ allowance\ benefit\ for\ kids|gigue\ allowance\ benefits\ for\ kids|gigue\ allowance\ benefit\ for\ children|gigue\ allowance\ benefits\ for\ children|gigue\ allowance\ benefit\ for\ seniors|gigue\ allowance\ benefits\ for\ seniors|gigue\ allowance\ benefit\ for\ retirees|gigue\ allowance\ benefits\ for\ retirees|gigue\ allowance\ benefit\ for\ veterans|gigue\ allowance\ benefits\ for\ veterans|gigue\ allowance\ benefit\ for\ spouses|gigue\ allowance\ benefits\ for\ spouses|gigue\ allowance\ benefit\ for\ partners|gigue\ allowance\ benefits\ for\ partners|gigue\ allowance\ benefit\ for\ families|gigue\ allowance\ benefits\ for\ families|gigue\ allowance\ benefit\ for\ dependents|gigue\ allowance\ benefits\ for\ dependents|gigue\ allowance\ benefit\ card|gigue\ allowance\ benefits\ card|gigue\ allowance\ benefit\ pass|gigue\ allowance\ benefits\ pass|gigue\ allowance\ benefit\ access|gigue\ allowance\ benefits\ access|gigue\ allowance\ benefit\ entry|gigue\ allowance\ benefits\ entry|gigue\ allowance\ benefit\ \$1000|gigue\ allowance\ benefits\ \$1000|gigue\ allowance\ benefit\ worth\ \$1000|gigue\ allowance\ benefits\ worth\ \$1000|gigue\ allowance\ benefit\ up\ to\ \$1000|gigue\ allowance\ benefits\ up\ to\ \$1000|gigue\ allowance\ benefit\ \$125|gigue\ allowance\ benefits\ \$125|gigue\ allowance\ benefit\ \$175|gigue\ allowance\ benefits\ \$175|gigue\ allowance\ benefit\ for\ grandparents|gigue\ allowance\ benefits\ for\ grandparents|gigue\ allowance\ benefit\ for\ toddlers|gigue\ allowance\ benefits\ for\ toddlers|gigue\ allowance\ benefit\ for\ infants|gigue\ allowance\ benefits\ for\ infants|gigue\ allowance\ benefit\ for\ babies|gigue\ allowance\ benefits\ for\ babies|gigue\ allowance\ benefit\ for\ teens|gigue\ allowance\ benefits\ for\ teens|gigue\ allowance\ benefit\ for\ teenagers|gigue\ allowance\ benefits\ for\ teenagers|gigue\ allowance\ benefit\ for\ adults|gigue\ allowance\ benefits\ for\ adults|gigue\ allowance\ benefit\ for\ women|gigue\ allowance\ benefits\ for\ women|gigue\ allowance\ benefit\ for\ men|gigue\ allowance\ benefits\ for\ men|gigue\ allowance\ benefit\ for\ girls|gigue\ allowance\ benefits\ for\ girls|gigue\ allowance\ benefit\ for\ boys|gigue\ allowance\ benefits\ for\ boys|gigue\ allowance\ benefit\ ticket|gigue\ allowance\ benefits\ ticket|gigue\ allowance\ benefits\ voucher|gigue\ allowance\ benefit\ membership|gigue\ allowance\ benefits\ membership|gigue\ allowance\ benefit\ subscription|gigue\ allowance\ benefits\ subscription|gigue\ allowance\ benefit\ \$1500|gigue\ allowance\ benefits\ \$1500|gigue\ allowance\ benefit\ worth\ \$1500|gigue\ allowance\ benefits\ worth\ \$1500|gigue\ allowance\ benefit\ up\ to\ \$1500|gigue\ allowance\ benefits\ up\ to\ \$1500|gigue\ allowance\ benefit\ \$225|gigue\ allowance\ benefits\ \$225|gigue\ allowance\ benefit\ \$275|gigue\ allowance\ benefits\ \$275|gigue\ allowance\ benefit\ is\ included|gigue\ allowance\ benefits\ are\ included|gigue\ allowance\ benefit\ is\ provided|gigue\ allowance\ benefits\ are\ provided|gigue\ allowance\ benefit\ \-\ included|gigue\ allowance\ benefits\ \-\ included|gigue\ allowance\ benefit\ \-\ provided|gigue\ allowance\ benefits\ \-\ provided|a\ monthly\ gigue\ allowance\ benefit|a\ monthly\ gigue\ allowance\ benefits|the\ monthly\ gigue\ allowance\ benefit|gigue\ allowance\ benefit\ per\ month|gigue\ allowance\ benefits\ per\ month|gigue\ allowance\ benefit\ per\ year|gigue\ allowance\ benefits\ per\ year|gigue\ allowance\ benefit\ \(worth\ \$100\)|gigue\ allowance\ benefits\ \(worth\ \$100\)|gigue\ allowance\ benefit\ \&\ more|gigue\ allowance\ benefits\ \&\ more|gigue\ allowance\ benefit\ from\ day\ one|gigue\ allowance\ benefits\ from\ day\ one|gigue\ allowance\ benefit\ for\ every\ employee|gigue\ allowance\ benefits\ for\ every\ employee|gigue\ allowance\ benefit\ for\ each\ employee|gigue\ allowance\ benefits\ for\ each\ employee|gigue\ allowance\ benefit\ for\ every\ worker|gigue\ allowance\ benefits\ for\ every\ worker|gigue\ allowance\ benefit\ for\ each\ worker|gigue\ allowance\ benefits\ for\ each\ worker|gigue\ allowance\ benefit\ for\ employee|gigue\ allowance\ benefits\ for\ employee|gigue\ allowance\ benefit\ for\ worker|gigue\ allowance\ benefits\ for\ worker|gigue\ allowance\ benefit\ for\ all\ the\ staff|gigue\ allowance\ benefits\ for\ all\ the\ staff|gigue\ allowance\ benefit\ for\ all\ the\ employees|gigue\ allowance\ benefits\ for\ all\ the\ employees|gigue\ allowance\ benefit\ perks|gigue\ allowance\ benefits\ perks|gigue\ allowance\ benefit\ weekly|gigue\ allowance\ benefits\ weekly|gigue\ allowance\ benefit\ \$700|gigue\ allowance\ benefits\ \$700|gigue\ allowance\ benefit\ \$500|gigue\ allowance\ benefits\ \$500|gigue\ allowance\ benefit\ worth\ \$950|gigue\ allowance\ benefits\ worth\ \$950|gigue\ allowance\ benefit\ worth\ \$700|gigue\ allowance\ benefits\ worth\ \$700|gigue\ allowance\ benefit\ up\ to\ \$700|gigue\ allowance\ benefits\ up\ to\ \$700|gigue\ allowance\ benefit\ for\ sons|gigue\ allowance\ benefits\ for\ sons|gigue\ allowance\ benefit\ for\ daughters|gigue\ allowance\ benefits\ for\ daughters|gigue\ allowance\ benefit\ for\ siblings|gigue\ allowance\ benefits\ for\ siblings|gigue\ allowance\ benefit\ for\ brothers|gigue\ allowance\ benefits\ for\ brothers|gigue\ allowance\ benefit\ for\ sisters|gigue\ allowance\ benefits\ for\ sisters|gigue\ allowance\ benefit\ for\ husbands|gigue\ allowance\ benefits\ for\ husbands|gigue\ allowance\ benefit\ for\ wives|gigue\ allowance\ benefits\ for\ wives|gigue\ allowance\ benefit\ for\ grandchildren|gigue\ allowance\ benefits\ for\ grandchildren|gigue\ allowance\ benefit\ for\ nieces|gigue\ allowance\ benefits\ for\ nieces|gigue\ allowance\ benefit\ for\ nephews|gigue\ allowance\ benefits\ for\ nephews|gigue\ allowance\ benefit\ for\ uncles|gigue\ allowance\ benefits\ for\ uncles|gigue\ allowance\ benefit\ for\ aunts|gigue\ allowance\ benefits\ for\ aunts|gigue\ allowance\ benefit\ for\ cousins|gigue\ allowance\ benefits\ for\ cousins|gigue\ allowance\ benefit\ wallet|gigue\ allowance\ benefits\ wallet|gigue\ allowance\ benefit\ gift|gigue\ allowance\ benefits\ gift|gigue\ allowance\ benefit\ coupon|gigue\ allowance\ benefits\ coupon|gigue\ allowance\ benefit\ deal|gigue\ allowance\ benefits\ deal|gigue\ allowance\ benefit\ credit\ card|gigue\ allowance\ benefits\ credit\ card|gigue\ allowance\ benefit\ gift\ card|gigue\ allowance\ benefits\ gift\ card|gigue\ allowance\ benefit\ \$2000|gigue\ allowance\ benefits\ \$2000|gigue\ allowance\ benefit\ worth\ \$2000|gigue\ allowance\ benefits\ worth\ \$2000|gigue\ allowance\ benefit\ up\ to\ \$2000|gigue\ allowance\ benefits\ up\ to\ \$2000|gigue\ allowance\ benefit\ \$325|gigue\ allowance\ benefits\ \$325|gigue\ allowance\ benefit\ \$375|gigue\ allowance\ benefits\ \$375|gigue\ allowance\ benefit…|gigue\ allowance\ benefits…|gigue\ allowance\ benefit\ …|gigue\ allowance\ benefits\ …|gigue\ allowance\ benefit\-|gigue\ allowance\ benefits\-|gigue\ allowance\ benefit\ \-|gigue\ allowance\ benefits\ \-|gigue\ allowance\ benefit–|gigue\ allowance\ benefits–|gigue\ allowance\ benefit—|gigue\ allowance\ benefits—|gigue\ allowance\ benefit\ wallet\ for\ employees|gigue\ allowance\ benefits\ wallet\ for\ employees|gigue\ allowance\ benefit\ wallet\ for\ staff|gigue\ allowance\ benefits\ wallet\ for\ staff|gigue\ allowance\ benefit\ for\ in\-laws|gigue\ allowance\ benefits\ for\ in\-laws|gigue\ allowance\ benefit\ for\ stepchildren|gigue\ allowance\ benefits\ for\ stepchildren|gigue\ allowance\ benefit\ for\ stepkids|gigue\ allowance\ benefits\ for\ stepkids|gigue\ allowance\ benefit\ for\ foster\ children|gigue\ allowance\ benefits\ for\ foster\ children|gigue\ allowance\ benefit\ for\ adopted\ children|gigue\ allowance\ benefits\ for\ adopted\ children|gigue\ allowance\ benefit\ for\ godchildren|gigue\ allowance\ benefits\ for\ godchildren|gigue\ allowance\ benefit\ for\ grandsons|gigue\ allowance\ benefits\ for\ grandsons|gigue\ allowance\ benefit\ for\ granddaughters|gigue\ allowance\ benefits\ for\ granddaughters|gigue\ allowance\ benefit\ for\ great\-grandchildren|gigue\ allowance\ benefits\ for\ great\-grandchildren|gigue\ allowance\ benefit\ for\ parents\-in\-law|gigue\ allowance\ benefits\ for\ parents\-in\-law|gigue\ allowance\ benefit\ for\ mothers\-in\-law|gigue\ allowance\ benefits\ for\ mothers\-in\-law|gigue\ allowance\ benefit\ for\ fathers\-in\-law|gigue\ allowance\ benefits\ for\ fathers\-in\-law|gigue\ allowance\ benefit\ for\ sisters\-in\-law|gigue\ allowance\ benefits\ for\ sisters\-in\-law|gigue\ allowance\ benefit\ for\ brothers\-in\-law|gigue\ allowance\ benefits\ for\ brothers\-in\-law|gigue\ allowance\ benefit\ check|gigue\ allowance\ benefits\ check|gigue\ allowance\ benefit\ payout|gigue\ allowance\ benefits\ payout|gigue\ allowance\ benefit\ app|gigue\ allowance\ benefits\ app|gigue\ allowance\ benefit\ portal|gigue\ allowance\ benefits\ portal|gigue\ allowance\ benefit\ account|gigue\ allowance\ benefits\ account|gigue\ allowance\ benefit\ balance|gigue\ allowance\ benefits\ balance|gigue\ allowance\ benefit\ \$2500|gigue\ allowance\ benefits\ \$2500|gigue\ allowance\ benefit\ worth\ \$2500|gigue\ allowance\ benefits\ worth\ \$2500|gigue\ allowance\ benefit\ up\ to\ \$2500|gigue\ allowance\ benefits\ up\ to\ \$2500|gigue\ allowance\ benefit\ \$100|gigue\ allowance\ benefits\ \$100|gigue\ allowance\ benefit\ \$425|gigue\ allowance\ benefits\ \$425|gigue\ allowance\ benefit\ \$475|gigue\ allowance\ benefits\ \$475|gigue\ allowance\ benefit\ each\ month|gigue\ allowance\ benefits\ each\ month|gigue\ allowance\ benefit\ every\ month|gigue\ allowance\ benefits\ every\ month|gigue\ allowance\ benefit\ each\ year|gigue\ allowance\ benefits\ each\ year|gigue\ allowance\ benefit\ every\ year|gigue\ allowance\ benefits\ every\ year|gigue\ allowance\ benefit\ each\ week|gigue\ allowance\ benefits\ each\ week|gigue\ allowance\ benefit\ every\ week|gigue\ allowance\ benefits\ every\ week|gigue\ allowance\ benefit\ each\ day|gigue\ allowance\ benefits\ each\ day|gigue\ allowance\ benefit\ every\ day|gigue\ allowance\ benefits\ every\ day|gigue\ allowance\ benefit\ per\ week|gigue\ allowance\ benefits\ per\ week|gigue\ allowance\ benefit\ per\ day|gigue\ allowance\ benefits\ per\ day|gigue\ allowance\ benefit;|gigue\ allowance\ benefits;|gigue\ allowance\ benefit,|gigue\ allowance\ benefits,|gigue\ allowance\ benefit\ check\ for\ employees|gigue\ allowance\ benefits\ check\ for\ employees|gigue\ allowance\ benefit\ account\ for\ staff|gigue\ allowance\ benefits\ account\ for\ staff|free\ gigue\ allowance\ benefits\ for\ all\ staff|free\ gigue\ allowance\ benefit\ for\ all\ employees|free\ gigue\ allowance\ benefits\ for\ all\ employees|free\ gigue\ allowance\ benefits\ for\ team|free\ gigue\ allowance\ benefit\ for\ volunteers|free\ gigue\ allowance\ benefits\ for\ volunteers|free\ gigue\ allowance\ benefit\ for\ workers|free\ gigue\ allowance\ benefits\ for\ workers|free\ gigue\ allowance\ benefit\ for\ everyone|free\ gigue\ allowance\ benefits\ for\ everyone|free\ gigue\ allowance\ benefit\ for\ team\ members|free\ gigue\ allowance\ benefits\ for\ team\ members|free\ gigue\ allowance\ benefit\ for\ colleagues|free\ gigue\ allowance\ benefits\ for\ colleagues|includes\ gigue\ allowance\ benefit\ for\ staff|includes\ gigue\ allowance\ benefits\ for\ staff|includes\ gigue\ allowance\ benefit\ for\ employees|includes\ gigue\ allowance\ benefits\ for\ employees|includes\ gigue\ allowance\ benefit\ for\ all\ staff|includes\ gigue\ allowance\ benefits\ for\ all\ staff|includes\ gigue\ allowance\ benefit\ for\ all\ employees|includes\ gigue\ allowance\ benefits\ for\ all\ employees|includes\ gigue\ allowance\ benefit\ for\ team|includes\ gigue\ allowance\ benefits\ for\ team|includes\ gigue\ allowance\ benefit\ for\ volunteers|includes\ gigue\ allowance\ benefits\ for\ volunteers|includes\ gigue\ allowance\ benefit\ for\ workers|includes\ gigue\ allowance\ benefits\ for\ workers|includes\ gigue\ allowance\ benefit\ for\ everyone|includes\ gigue\ allowance\ benefits\ for\ everyone|includes\ gigue\ allowance\ benefit\ for\ team\ members|includes\ gigue\ allowance\ benefits\ for\ team\ members|includes\ gigue\ allowance\ benefit\ for\ colleagues|includes\ gigue\ allowance\ benefits\ for\ colleagues|with\ gigue\ allowance\ benefit\ for\ staff|with\ gigue\ allowance\ benefits\ for\ staff|with\ gigue\ allowance\ benefit\ for\ employees|with\ gigue\ allowance\ benefits\ for\ employees|with\ gigue\ allowance\ benefit\ for\ all\ staff|with\ gigue\ allowance\ benefits\ for\ all\ staff|with\ gigue\ allowance\ benefit\ for\ all\ employees|with\ gigue\ allowance\ benefits\ for\ all\ employees|with\ gigue\ allowance\ benefit\ for\ team|with\ gigue\ allowance\ benefits\ for\ team|with\ gigue\ allowance\ benefit\ for\ volunteers|with\ gigue\ allowance\ benefits\ for\ volunteers|with\ gigue\ allowance\ benefit\ for\ workers|with\ gigue\ allowance\ benefits\ for\ workers|with\ gigue\ allowance\ benefit\ for\ everyone|with\ gigue\ allowance\ benefits\ for\ everyone|with\ gigue\ allowance\ benefit\ for\ team\ members|with\ gigue\ allowance\ benefits\ for\ team\ members|with\ gigue\ allowance\ benefit\ for\ colleagues|with\ gigue\ allowance\ benefits\ for\ colleagues|our\ gigue\ allowance\ benefits\ for\ employees|our\ gigue\ allowance\ benefit\ for\ all\ staff|our\ gigue\ allowance\ benefits\ for\ all\ staff|our\ gigue\ allowance\ benefit\ for\ all\ employees|our\ gigue\ allowance\ benefits\ for\ all\ employees|our\ gigue\ allowance\ benefits\ for\ team|our\ gigue\ allowance\ benefit\ for\ volunteers|our\ gigue\ allowance\ benefits\ for\ volunteers|our\ gigue\ allowance\ benefit\ for\ workers|our\ gigue\ allowance\ benefits\ for\ workers|our\ gigue\ allowance\ benefit\ for\ everyone|our\ gigue\ allowance\ benefits\ for\ everyone|our\ gigue\ allowance\ benefit\ for\ team\ members|our\ gigue\ allowance\ benefits\ for\ team\ members|our\ gigue\ allowance\ benefit\ for\ colleagues|our\ gigue\ allowance\ benefits\ for\ colleagues|your\ gigue\ allowance\ benefits\ for\ staff|your\ gigue\ allowance\ benefit\ for\ employees|your\ gigue\ allowance\ benefits\ for\ employees|your\ gigue\ allowance\ benefit\ for\ all\ staff|your\ gigue\ allowance\ benefits\ for\ all\ staff|your\ gigue\ allowance\ benefit\ for\ all\ employees|your\ gigue\ allowance\ benefits\ for\ all\ employees|your\ gigue\ allowance\ benefit\ for\ team|your\ gigue\ allowance\ benefits\ for\ team|your\ gigue\ allowance\ benefit\ for\ volunteers|your\ gigue\ allowance\ benefits\ for\ volunteers|your\ gigue\ allowance\ benefit\ for\ workers|your\ gigue\ allowance\ benefits\ for\ workers|your\ gigue\ allowance\ benefit\ for\ everyone|your\ gigue\ allowance\ benefits\ for\ everyone|your\ gigue\ allowance\ benefit\ for\ team\ members|your\ gigue\ allowance\ benefits\ for\ team\ members|your\ gigue\ allowance\ benefit\ for\ colleagues|your\ gigue\ allowance\ benefits\ for\ colleagues|gigue\ allowance\ benefit\ for\ widows|gigue\ allowance\ benefits\ for\ widows|gigue\ allowance\ benefit\ for\ widowers|gigue\ allowance\ benefits\ for\ widowers|gigue\ allowance\ benefit\ for\ orphans|gigue\ allowance\ benefits\ for\ orphans|gigue\ allowance\ benefit\ for\ foster\ parents|gigue\ allowance\ benefits\ for\ foster\ parents|gigue\ allowance\ benefit\ for\ single\ parents|gigue\ allowance\ benefits\ for\ single\ parents|gigue\ allowance\ benefit\ for\ new\ parents|gigue\ allowance\ benefits\ for\ new\ parents|gigue\ allowance\ benefit\ for\ expecting\ mothers|gigue\ allowance\ benefits\ for\ expecting\ mothers|gigue\ allowance\ benefit\ for\ pregnant\ women|gigue\ allowance\ benefits\ for\ pregnant\ women|gigue\ allowance\ benefit\ helpline|gigue\ allowance\ benefits\ helpline|gigue\ allowance\ benefit\ hotline|gigue\ allowance\ benefits\ hotline|gigue\ allowance\ benefit\ center|gigue\ allowance\ benefits\ center|gigue\ allowance\ benefit\ centre|gigue\ allowance\ benefits\ centre|gigue\ allowance\ benefit\ office|gigue\ allowance\ benefits\ office|gigue\ allowance\ benefit\ desk|gigue\ allowance\ benefits\ desk|gigue\ allowance\ benefit\ line|gigue\ allowance\ benefits\ line|gigue\ allowance\ benefit\ \$3000|gigue\ allowance\ benefits\ \$3000|gigue\ allowance\ benefit\ worth\ \$3000|gigue\ allowance\ benefits\ worth\ \$3000|gigue\ allowance\ benefit\ up\ to\ \$3000|gigue\ allowance\ benefits\ up\ to\ \$3000|gigue\ allowance\ benefit\ \$525|gigue\ allowance\ benefits\ \$525|gigue\ allowance\ benefit\ \$575|gigue\ allowance\ benefits\ \$575|gigue\ allowance\ benefit\ twice\ a\ month|gigue\ allowance\ benefits\ twice\ a\ month|gigue\ allowance\ benefit\ twice\ a\ year|gigue\ allowance\ benefits\ twice\ a\ year|gigue\ allowance\ benefit\ once\ a\ month|gigue\ allowance\ benefits\ once\ a\ month|gigue\ allowance\ benefit\ once\ a\ year|gigue\ allowance\ benefits\ once\ a\ year|gigue\ allowance\ benefit\.\.|gigue\ allowance\ benefits\.\.|free\ gigue\-allowance\ benefit|free\ gigue\-allowance\ benefits|includes\ gigue\-allowance\ benefit|includes\ gigue\-allowance\ benefits|with\ gigue\-allowance\ benefit|with\ gigue\-allowance\ benefits|our\ gigue\-allowance\ benefit|our\ gigue\-allowance\ benefits|your\ gigue\-allowance\ benefit|your\ gigue\-allowance\ benefits|a\ gigue\-allowance\ benefits|the\ gigue\-allowance\ benefit|monthly\ gigue\-allowance\ benefit|monthly\ gigue\-allowance\ benefits|annual\ gigue\-allowance\ benefit|annual\ gigue\-allowance\ benefits|generous\ gigue\-allowance\ benefit|generous\ gigue\-allowance\ benefits|paid\ gigue\-allowance\ benefit|paid\ gigue\-allowance\ benefits|gigue\-allowance\ benefits\ for\ employees|gigue\-allowance\ benefits\ for\ all\ staff|gigue\-allowance\ benefits\ for\ all\ employees|gigue\-allowance\ benefits\ for\ team|gigue\-allowance\ benefit\ for\ volunteers|gigue\-allowance\ benefits\ for\ volunteers|gigue\-allowance\ benefit\ for\ workers|gigue\-allowance\ benefits\ for\ workers|gigue\-allowance\ benefit\ for\ everyone|gigue\-allowance\ benefits\ for\ everyone|gigue\-allowance\ benefit\ for\ team\ members|gigue\-allowance\ benefits\ for\ team\ members|gigue\-allowance\ benefit\ for\ colleagues|gigue\-allowance\ benefits\ for\ colleagues|gigue\-allowance\ benefit\ for\ contractors|gigue\-allowance\ benefits\ for\ contractors|gigue\-allowance\ benefit\ for\ interns|gigue\-allowance\ benefits\ for\ interns|gigue\-allowance\ benefit\ package|gigue\-allowance\ benefits\ package|gigue\-allowance\ benefit\ scheme|gigue\-allowance\ benefits\ scheme|gigue\-allowance\ benefit\ policy|gigue\-allowance\ benefits\ policy|gigue\-allowance\ benefit\ perk|gigue\-allowance\ benefits\ perk|gigue\-allowance\ benefit\ options|gigue\-allowance\ benefits\ options|gigue\ allowance\ benefit\ \$3500|gigue\ allowance\ benefits\ \$3500|gigue\ allowance\ benefit\ worth\ \$3500|gigue\ allowance\ benefits\ worth\ \$3500|gigue\ allowance\ benefit\ up\ to\ \$3500|gigue\ allowance\ benefits\ up\ to\ \$3500|gigue\ allowance\ benefit\ \$625|gigue\ allowance\ benefits\ \$625|gigue\ allowance\ benefit\ \$675|gigue\ allowance\ benefits\ \$675|gigue\ allowance\ benefit\ for\ stepparents|gigue\ allowance\ benefits\ for\ stepparents|gigue\ allowance\ benefit\ for\ stepmothers|gigue\ allowance\ benefits\ for\ stepmothers|gigue\ allowance\ benefit\ for\ stepfathers|gigue\ allowance\ benefits\ for\ stepfathers|gigue\ allowance\ benefit\ for\ godparents|gigue\ allowance\ benefits\ for\ godparents|gigue\ allowance\ benefit\ for\ godmothers|gigue\ allowance\ benefits\ for\ godmothers|gigue\ allowance\ benefit\ for\ godfathers|gigue\ allowance\ benefits\ for\ godfathers|gigue\ allowance\ benefit\ for\ boyfriends|gigue\ allowance\ benefits\ for\ boyfriends|gigue\ allowance\ benefit\ for\ girlfriends|gigue\ allowance\ benefits\ for\ girlfriends|gigue\ allowance\ benefit\ marketplace|gigue\ allowance\ benefits\ marketplace|gigue\ allowance\ benefit\ store|gigue\ allowance\ benefits\ store|gigue\ allowance\ benefit\ shop|gigue\ allowance\ benefits\ shop|gigue\ allowance\ benefit\ catalog|gigue\ allowance\ benefits\ catalog|gigue\ allowance\ benefit\ catalogue|gigue\ allowance\ benefits\ catalogue|gigue\ allowance\ benefit\ directory|gigue\ allowance\ benefits\ directory|gigue\ allowance\ benefit\ guide|gigue\ allowance\ benefits\ guide|gigue\ allowance\ benefit\ handbook|gigue\ allowance\ benefits\ handbook|gigue\ allowance\ benefit\ every\ other\ month|gigue\ allowance\ benefits\ every\ other\ month|gigue\ allowance\ benefit\ every\ other\ year|gigue\ allowance\ benefits\ every\ other\ year|gigue\ allowance\ benefit\ every\ other\ week|gigue\ allowance\ benefits\ every\ other\ week|gigue\ allowance\ benefit\ twice\ weekly|gigue\ allowance\ benefits\ twice\ weekly|gigue\ allowance\ benefit\ twice\ monthly|gigue\ allowance\ benefits\ twice\ monthly|gigue\ allowance\ benefit\ twice\ yearly|gigue\ allowance\ benefits\ twice\ yearly|gigue\ allowance\ benefit\ once\ weekly|gigue\ allowance\ benefits\ once\ weekly|gigue\ allowance\ benefits\.\.\.|"gigue\ allowance\ benefit"|"gigue\ allowance\ benefits"|'gigue\ allowance\ benefit'|'gigue\ allowance\ benefits'|“gigue\ allowance\ benefit”|“gigue\ allowance\ benefits”|‘gigue\ allowance\ benefit’|‘gigue\ allowance\ benefits’|\[gigue\ allowance\ benefit\]|\[gigue\ allowance\ benefits\]|\{gigue\ allowance\ benefit\}|\{gigue\ allowance\ benefits\}|«gigue\ allowance\ benefit»|«gigue\ allowance\ benefits»|\(gigue\ allowance\ benefit|\(gigue\ allowance\ benefits|\[gigue\ allowance\ benefit|\[gigue\ allowance\ benefits|gigue​\ allowance\ benefit|gigue​\ allowance\ benefits|gigue\ allowance\ bene​fit|gigue\ allowance\ bene​fits|gigue‌\ allowance\ benefit|gigue‌\ allowance\ benefits|gigue\ allowance\ bene‌fit|gigue\ allowance\ bene‌fits|gigue‍\ allowance\ benefit|gigue‍\ allowance\ benefits|gigue\ allowance\ bene‍fit|gigue\ allowance\ bene‍fits|gigue­\ allowance\ benefit|gigue­\ allowance\ benefits|gigue\ allowance\ bene­fit|gigue\ allowance\ bene­fits|gigue⁠\ allowance\ benefit|gigue⁠\ allowance\ benefits|gigue\ allowance\ bene⁠fit|gigue\ allowance\ bene⁠fits|gigue﻿\ allowance\ benefit|gigue﻿\ allowance\ benefits|gigue\ allowance\ bene﻿fit|gigue\ allowance\ bene﻿fits|gigue\ allowance\ benefit\ \&\ perks|gigue\ allowance\ benefits\ \&\ perks|gigue\ allowance\ benefit\ \+\ perks|gigue\ allowance\ benefits\ \+\ perks|gigue\ allowance\ benefit\ \&\ benefits|gigue\ allowance\ benefits\ \&\ benefits|gigue\ allowance\ benefit\ \+\ benefits|gigue\ allowance\ benefits\ \+\ benefits|gigue\ allowance\ benefit\ \&\ extras|gigue\ allowance\ benefits\ \&\ extras|gigue\ allowance\ benefit\ \+\ extras|gigue\ allowance\ benefits\ \+\ extras|plus\ gigue\ allowance\ benefit|plus\ gigue\ allowance\ benefits|plus\ gigue\ allowance\ benefit\ program|plus\ gigue\ allowance\ benefits\ program|also\ gigue\ allowance\ benefit|also\ gigue\ allowance\ benefits|also\ gigue\ allowance\ benefit\ program|also\ gigue\ allowance\ benefits\ program|our\ gigue\ allowance\ benefit\ scheme|our\ gigue\ allowance\ benefits\ scheme|our\ gigue\ allowance\ benefit\ perk|our\ gigue\ allowance\ benefits\ perk|your\ gigue\ allowance\ benefits\ program|your\ gigue\ allowance\ benefits\ plan|your\ gigue\ allowance\ benefit\ package|your\ gigue\ allowance\ benefits\ package|your\ gigue\ allowance\ benefit\ scheme|your\ gigue\ allowance\ benefits\ scheme|your\ gigue\ allowance\ benefit\ perk|your\ gigue\ allowance\ benefits\ perk|the\ gigue\ allowance\ benefits\ program|the\ gigue\ allowance\ benefits\ scheme|the\ gigue\ allowance\ benefits\ perk|a\ gigue\ allowance\ benefits\ scheme|a\ gigue\ allowance\ benefits\ perk|free\ gigue\ allowance\ benefit\ package|free\ gigue\ allowance\ benefits\ package|free\ gigue\ allowance\ benefit\ scheme|free\ gigue\ allowance\ benefits\ scheme|free\ gigue\ allowance\ benefit\ perk|free\ gigue\ allowance\ benefits\ perk|staff\ gigue\ allowance\ benefits\ program|staff\ gigue\ allowance\ benefit\ plan|staff\ gigue\ allowance\ benefits\ plan|staff\ gigue\ allowance\ benefit\ package|staff\ gigue\ allowance\ benefits\ package|staff\ gigue\ allowance\ benefit\ scheme|staff\ gigue\ allowance\ benefits\ scheme|staff\ gigue\ allowance\ benefit\ perk|staff\ gigue\ allowance\ benefits\ perk|employee\ gigue\ allowance\ benefits\ plan|employee\ gigue\ allowance\ benefit\ package|employee\ gigue\ allowance\ benefits\ package|employee\ gigue\ allowance\ benefit\ scheme|employee\ gigue\ allowance\ benefits\ scheme|employee\ gigue\ allowance\ benefit\ perk|employee\ gigue\ allowance\ benefits\ perk|monthly\ gigue\ allowance\ benefit\ scheme|monthly\ gigue\ allowance\ benefits\ scheme|monthly\ gigue\ allowance\ benefit\ perk|monthly\ gigue\ allowance\ benefits\ perk|annual\ gigue\ allowance\ benefits\ program|annual\ gigue\ allowance\ benefits\ plan|annual\ gigue\ allowance\ benefits\ package|annual\ gigue\ allowance\ benefit\ scheme|annual\ gigue\ allowance\ benefits\ scheme|annual\ gigue\ allowance\ benefit\ perk|annual\ gigue\ allowance\ benefits\ perk|generous\ gigue\ allowance\ benefits\ plan|generous\ gigue\ allowance\ benefits\ package|generous\ gigue\ allowance\ benefit\ scheme|generous\ gigue\ allowance\ benefits\ scheme|generous\ gigue\ allowance\ benefit\ perk|generous\ gigue\ allowance\ benefits\ perk|paid\ gigue\ allowance\ benefit\ program|paid\ gigue\ allowance\ benefits\ program|paid\ gigue\ allowance\ benefit\ plan|paid\ gigue\ allowance\ benefits\ plan|paid\ gigue\ allowance\ benefit\ package|paid\ gigue\ allowance\ benefits\ package|paid\ gigue\ allowance\ benefit\ scheme|paid\ gigue\ allowance\ benefits\ scheme|paid\ gigue\ allowance\ benefit\ perk|paid\ gigue\ allowance\ benefits\ perk|includes\ gigue\ allowance\ benefits\ program|includes\ gigue\ allowance\ benefit\ plan|includes\ gigue\ allowance\ benefits\ plan|includes\ gigue\ allowance\ benefit\ package|includes\ gigue\ allowance\ benefits\ package|includes\ gigue\ allowance\ benefit\ scheme|includes\ gigue\ allowance\ benefits\ scheme|includes\ gigue\ allowance\ benefit\ perk|includes\ gigue\ allowance\ benefits\ perk|with\ gigue\ allowance\ benefit\ program|with\ gigue\ allowance\ benefits\ program|with\ gigue\ allowance\ benefit\ plan|with\ gigue\ allowance\ benefits\ plan|with\ gigue\ allowance\ benefit\ package|with\ gigue\ allowance\ benefits\ package|with\ gigue\ allowance\ benefit\ scheme|with\ gigue\ allowance\ benefits\ scheme|with\ gigue\ allowance\ benefit\ perk|with\ gigue\ allowance\ benefits\ perk|gigue\ allowance\ benefit\ for\ fiances|gigue\ allowance\ benefits\ for\ fiances|gigue\ allowance\ benefit\ for\ fiancees|gigue\ allowance\ benefits\ for\ fiancees|gigue\ allowance\ benefit\ for\ roommates|gigue\ allowance\ benefits\ for\ roommates|gigue\ allowance\ benefit\ for\ housemates|gigue\ allowance\ benefits\ for\ housemates|gigue\ allowance\ benefit\ for\ neighbors|gigue\ allowance\ benefits\ for\ neighbors|gigue\ allowance\ benefit\ for\ neighbours|gigue\ allowance\ benefits\ for\ neighbours|gigue\ allowance\ benefit\ for\ guests|gigue\ allowance\ benefits\ for\ guests|gigue\ allowance\ benefit\ for\ visitors|gigue\ allowance\ benefits\ for\ visitors|gigue\ allowance\ benefit\ lounge|gigue\ allowance\ benefits\ lounge|gigue\ allowance\ benefit\ room|gigue\ allowance\ benefits\ room|gigue\ allowance\ benefit\ space|gigue\ allowance\ benefits\ space|gigue\ allowance\ benefit\ area|gigue\ allowance\ benefits\ area|gigue\ allowance\ benefit\ zone|gigue\ allowance\ benefits\ zone|gigue\ allowance\ benefit\ corner|gigue\ allowance\ benefits\ corner|gigue\ allowance\ benefit\ hub|gigue\ allowance\ benefits\ hub|gigue\ allowance\ benefit\ club|gigue\ allowance\ benefits\ club|gigue\ allowance\ benefit\ \$4000|gigue\ allowance\ benefits\ \$4000|gigue\ allowance\ benefit\ worth\ \$4000|gigue\ allowance\ benefits\ worth\ \$4000|gigue\ allowance\ benefit\ up\ to\ \$4000|gigue\ allowance\ benefits\ up\ to\ \$4000|gigue\ allowance\ benefit\ \$725|gigue\ allowance\ benefits\ \$725|gigue\ allowance\ benefit\ \$775|gigue\ allowance\ benefits\ \$775|gigue\ allowance\ benefit\ every\ fortnight|gigue\ allowance\ benefits\ every\ fortnight|gigue\ allowance\ benefit\ fortnightly|gigue\ allowance\ benefits\ fortnightly|gigue\ allowance\ benefit\ biweekly|gigue\ allowance\ benefits\ biweekly|gigue\ allowance\ benefit\ every\ two\ weeks|gigue\ allowance\ benefits\ every\ two\ weeks|gigue\ allowance\ benefit\ every\ two\ months|gigue\ allowance\ benefits\ every\ two\ months|gigue\ allowance\ benefit\~|gigue\ allowance\ benefits\~|gigue\ allowance\ benefit\*|gigue\ allowance\ benefits\*|gigue\ allowance\ benefit\ for\ landlords|gigue\ allowance\ benefits\ for\ landlords|gigue\ allowance\ benefit\ for\ landladies|gigue\ allowance\ benefits\ for\ landladies|gigue\ allowance\ benefit\ for\ tenants|gigue\ allowance\ benefits\ for\ tenants|gigue\ allowance\ benefit\ for\ renters|gigue\ allowance\ benefits\ for\ renters|gigue\ allowance\ benefit\ for\ homeowners|gigue\ allowance\ benefits\ for\ homeowners|gigue\ allowance\ benefit\ for\ residents|gigue\ allowance\ benefits\ for\ residents|gigue\ allowance\ benefit\ for\ occupants|gigue\ allowance\ benefits\ for\ occupants|gigue\ allowance\ benefit\ for\ dwellers|gigue\ allowance\ benefits\ for\ dwellers|gigue\ allowance\ benefit\ for\ lodgers|gigue\ allowance\ benefits\ for\ lodgers|gigue\ allowance\ benefit\ for\ boarders|gigue\ allowance\ benefits\ for\ boarders|gigue\ allowance\ benefit\ arena|gigue\ allowance\ benefits\ arena|gigue\ allowance\ benefit\ stadium|gigue\ allowance\ benefits\ stadium|gigue\ allowance\ benefit\ venue|gigue\ allowance\ benefits\ venue|gigue\ allowance\ benefit\ campus|gigue\ allowance\ benefits\ campus|gigue\ allowance\ benefit\ facility|gigue\ allowance\ benefits\ facility|gigue\ allowance\ benefit\ complex|gigue\ allowance\ benefits\ complex|gigue\ allowance\ benefit\ pavilion|gigue\ allowance\ benefits\ pavilion|gigue\ allowance\ benefit\ terrace|gigue\ allowance\ benefits\ terrace|gigue\ allowance\ benefit\ balcony|gigue\ allowance\ benefits\ balcony|gigue\ allowance\ benefit\ deck|gigue\ allowance\ benefits\ deck|gigue\ allowance\ benefit\ patio|gigue\ allowance\ benefits\ patio|gigue\ allowance\ benefit\ \$4500|gigue\ allowance\ benefits\ \$4500|gigue\ allowance\ benefit\ worth\ \$4500|gigue\ allowance\ benefits\ worth\ \$4500|gigue\ allowance\ benefit\ up\ to\ \$4500|gigue\ allowance\ benefits\ up\ to\ \$4500|gigue\ allowance\ benefit\ \$825|gigue\ allowance\ benefits\ \$825|gigue\ allowance\ benefit\ \$875|gigue\ allowance\ benefits\ \$875|gigue\ allowance\ benefit\ each\ quarter|gigue\ allowance\ benefits\ each\ quarter|gigue\ allowance\ benefit\ per\ quarter|gigue\ allowance\ benefits\ per\ quarter|gigue\ allowance\ benefit\ every\ semester|gigue\ allowance\ benefits\ every\ semester|gigue\ allowance\ benefit\ each\ semester|gigue\ allowance\ benefits\ each\ semester|gigue\ allowance\ benefit\ per\ semester|gigue\ allowance\ benefits\ per\ semester|gigue\ allowance\ benefit\ every\ trimester|gigue\ allowance\ benefits\ every\ trimester|gigue\ allowance\ benefit\^|gigue\ allowance\ benefits\^|gigue\ allowance\ benefit\#|gigue\ allowance\ benefits\#|gigue\ allowance\ benefit@|gigue\ allowance\ benefits@|•gigue\ allowance\ benefit|•gigue\ allowance\ benefits|\*\ gigue\ allowance\ benefit|\*\ gigue\ allowance\ benefits|>\ gigue\ allowance\ benefit|>\ gigue\ allowance\ benefits|—\ gigue\ allowance\ benefit|—\ gigue\ allowance\ benefits|–\ gigue\ allowance\ benefit|–\ gigue\ allowance\ benefits|enjoy\ gigue\ allowance\ benefit|enjoy\ gigue\ allowance\ benefits|enjoy\ gigue\ allowance\ benefit\ program|enjoy\ gigue\ allowance\ benefits\ program|get\ gigue\ allowance\ benefit|get\ gigue\ allowance\ benefits|get\ gigue\ allowance\ benefit\ program|get\ gigue\ allowance\ benefits\ program|receive\ gigue\ allowance\ benefit|receive\ gigue\ allowance\ benefits|receive\ gigue\ allowance\ benefit\ program|receive\ gigue\ allowance\ benefits\ program|offering\ gigue\ allowance\ benefit|offering\ gigue\ allowance\ benefits|offering\ gigue\ allowance\ benefit\ program|offering\ gigue\ allowance\ benefits\ program|providing\ gigue\ allowance\ benefit|providing\ gigue\ allowance\ benefits|providing\ gigue\ allowance\ benefit\ program|providing\ gigue\ allowance\ benefits\ program|featuring\ gigue\ allowance\ benefit|featuring\ gigue\ allowance\ benefits|featuring\ gigue\ allowance\ benefit\ program|featuring\ gigue\ allowance\ benefits\ program|gigue\ allowance\ benefit\ \&\ rewards|gigue\ allowance\ benefits\ \&\ rewards|gigue\ allowance\ benefit\ \+\ rewards|gigue\ allowance\ benefits\ \+\ rewards|gigue\ allowance\ benefit\ \&\ savings|gigue\ allowance\ benefits\ \&\ savings|gigue\ allowance\ benefit\ \+\ savings|gigue\ allowance\ benefits\ \+\ savings|gigue\ allowance\ benefit\ \&\ discounts|gigue\ allowance\ benefits\ \&\ discounts|gigue\ allowance\ benefit\ \+\ discounts|gigue\ allowance\ benefits\ \+\ discounts|‹gigue\ allowance\ benefit›|‹gigue\ allowance\ benefits›|„gigue\ allowance\ benefit“|„gigue\ allowance\ benefits“|〈gigue\ allowance\ benefit〉|〈gigue\ allowance\ benefits〉|​gigue\ allowance\ benefit|​gigue\ allowance\ benefits|gigue\ allowance\ benefit​|gigue\ allowance\ benefits​|⁠gigue\ allowance\ benefit|⁠gigue\ allowance\ benefits|gigue\ allowance\ benefit⁠|gigue\ allowance\ benefits⁠|﻿gigue\ allowance\ benefit|﻿gigue\ allowance\ benefits|gigue\ allowance\ benefit﻿|gigue\ allowance\ benefits﻿|great\ gigue\ allowance\ benefit|great\ gigue\ allowance\ benefits|great\ gigue\ allowance\ benefit\ program|discounted\ gigue\ allowance\ benefit|discounted\ gigue\ allowance\ benefits|discounted\ gigue\ allowance\ benefit\ program|employer\-paid\ gigue\ allowance\ benefit|employer\-paid\ gigue\ allowance\ benefits|employer\-paid\ gigue\ allowance\ benefit\ program|company\-paid\ gigue\ allowance\ benefit|company\-paid\ gigue\ allowance\ benefits|company\-paid\ gigue\ allowance\ benefit\ program|exclusive\ gigue\ allowance\ benefit|exclusive\ gigue\ allowance\ benefits|exclusive\ gigue\ allowance\ benefit\ program|premium\ gigue\ allowance\ benefit|premium\ gigue\ allowance\ benefits|premium\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ after\ probation|gigue\ allowance\ benefits\ after\ probation|gigue\ allowance\ benefit\ for\ part\-time\ employees|gigue\ allowance\ benefits\ for\ part\-time\ employees|gigue\ allowance\ benefit\ for\ full\-time\ employees|gigue\ allowance\ benefits\ for\ full\-time\ employees|gigue\ allowance\ benefit\?\?|gigue\ allowance\ benefits\?\?|gigue\ allowance\ benefits!\?|gigue\ allowance\ benefit\ for\ customers|gigue\ allowance\ benefits\ for\ customers|gigue\ allowance\ benefit\ for\ clients|gigue\ allowance\ benefits\ for\ clients|gigue\ allowance\ benefits\ for\ members|gigue\ allowance\ benefit\ for\ subscribers|gigue\ allowance\ benefits\ for\ subscribers|gigue\ allowance\ benefit\ for\ patrons|gigue\ allowance\ benefits\ for\ patrons|gigue\ allowance\ benefit\ for\ shoppers|gigue\ allowance\ benefits\ for\ shoppers|gigue\ allowance\ benefit\ for\ buyers|gigue\ allowance\ benefits\ for\ buyers|gigue\ allowance\ benefit\ for\ users|gigue\ allowance\ benefits\ for\ users|gigue\ allowance\ benefit\ studio|gigue\ allowance\ benefits\ studio|gigue\ allowance\ benefit\ gymnasium|gigue\ allowance\ benefits\ gymnasium|gigue\ allowance\ benefit\ courtyard|gigue\ allowance\ benefits\ courtyard|gigue\ allowance\ benefit\ garden|gigue\ allowance\ benefits\ garden|gigue\ allowance\ benefit\ rooftop|gigue\ allowance\ benefits\ rooftop|gigue\ allowance\ benefit\ clubhouse|gigue\ allowance\ benefits\ clubhouse|gigue\ allowance\ benefit\ lodge|gigue\ allowance\ benefits\ lodge|gigue\ allowance\ benefit\ resort|gigue\ allowance\ benefits\ resort|gigue\ allowance\ benefit\ \$5000|gigue\ allowance\ benefits\ \$5000|gigue\ allowance\ benefit\ worth\ \$5000|gigue\ allowance\ benefits\ worth\ \$5000|gigue\ allowance\ benefit\ up\ to\ \$5000|gigue\ allowance\ benefits\ up\ to\ \$5000|gigue\ allowance\ benefit\ \$925|gigue\ allowance\ benefits\ \$925|gigue\ allowance\ benefit\ \$975|gigue\ allowance\ benefits\ \$975|gigue\ allowance\ benefit\ per\ annum|gigue\ allowance\ benefits\ per\ annum|gigue\ allowance\ benefit\ each\ trimester|gigue\ allowance\ benefits\ each\ trimester|gigue\ allowance\ benefit\ per\ trimester|gigue\ allowance\ benefits\ per\ trimester|gigue\ allowance\ benefit\ every\ academic\ year|gigue\ allowance\ benefits\ every\ academic\ year|gigue\ allowance\ benefit\ each\ academic\ year|gigue\ allowance\ benefits\ each\ academic\ year|claim\ gigue\ allowance\ benefit|claim\ gigue\ allowance\ benefits|redeem\ gigue\ allowance\ benefit|redeem\ gigue\ allowance\ benefits|unlock\ gigue\ allowance\ benefit|unlock\ gigue\ allowance\ benefits|access\ gigue\ allowance\ benefit|access\ gigue\ allowance\ benefits|explore\ gigue\ allowance\ benefit|explore\ gigue\ allowance\ benefits|discover\ gigue\ allowance\ benefit|discover\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ \&\ bonuses|gigue\ allowance\ benefits\ \&\ bonuses|gigue\ allowance\ benefit\ \+\ bonuses|gigue\ allowance\ benefits\ \+\ bonuses|gigue\ allowance\ benefit\ \&\ offers|gigue\ allowance\ benefits\ \&\ offers|gigue\ allowance\ benefit\ \+\ offers|gigue\ allowance\ benefits\ \+\ offers|gigue\ allowance\ benefit\ \&\ deals|gigue\ allowance\ benefits\ \&\ deals|gigue\ allowance\ benefit\ \+\ deals|gigue\ allowance\ benefits\ \+\ deals|《gigue\ allowance\ benefit》|《gigue\ allowance\ benefits》|「gigue\ allowance\ benefit」|「gigue\ allowance\ benefits」|【gigue\ allowance\ benefit】|【gigue\ allowance\ benefits】|gigue\ allowance\ benefit%|gigue\ allowance\ benefits%|amazing\ gigue\ allowance\ benefit|amazing\ gigue\ allowance\ benefits|amazing\ gigue\ allowance\ benefit\ program|wonderful\ gigue\ allowance\ benefit|wonderful\ gigue\ allowance\ benefits|wonderful\ gigue\ allowance\ benefit\ program|outstanding\ gigue\ allowance\ benefit|outstanding\ gigue\ allowance\ benefits|outstanding\ gigue\ allowance\ benefit\ program|exceptional\ gigue\ allowance\ benefit|exceptional\ gigue\ allowance\ benefits|exceptional\ gigue\ allowance\ benefit\ program|special\ gigue\ allowance\ benefit|special\ gigue\ allowance\ benefits|special\ gigue\ allowance\ benefit\ program|unique\ gigue\ allowance\ benefit|unique\ gigue\ allowance\ benefits|unique\ gigue\ allowance\ benefit\ program|\$200\ gigue\ allowance\ benefit|\$200\ gigue\ allowance\ benefits|\$500\ gigue\ allowance\ benefit|\$500\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ up\ to\ \$500|gigue\ allowance\ benefits\ up\ to\ \$500|gigue\ allowance\ benefit\ on\ fridays|gigue\ allowance\ benefits\ on\ fridays|gigue\ allowance\ benefit\ on\ weekends|gigue\ allowance\ benefits\ on\ weekends|gigue\ allowance\ benefit\ every\ friday|gigue\ allowance\ benefit\ each\ friday|gigue\ allowance\ benefit\ for\ athletes|gigue\ allowance\ benefits\ for\ athletes|gigue\ allowance\ benefit\ for\ players|gigue\ allowance\ benefits\ for\ players|gigue\ allowance\ benefit\ for\ coaches|gigue\ allowance\ benefits\ for\ coaches|gigue\ allowance\ benefit\ for\ referees|gigue\ allowance\ benefits\ for\ referees|gigue\ allowance\ benefit\ for\ spectators|gigue\ allowance\ benefits\ for\ spectators|gigue\ allowance\ benefit\ for\ fans|gigue\ allowance\ benefits\ for\ fans|gigue\ allowance\ benefit\ for\ supporters|gigue\ allowance\ benefits\ for\ supporters|gigue\ allowance\ benefit\ field|gigue\ allowance\ benefits\ field|gigue\ allowance\ benefit\ court|gigue\ allowance\ benefits\ court|gigue\ allowance\ benefit\ pitch|gigue\ allowance\ benefits\ pitch|gigue\ allowance\ benefit\ rink|gigue\ allowance\ benefits\ rink|gigue\ allowance\ benefit\ pool|gigue\ allowance\ benefits\ pool|gigue\ allowance\ benefit\ track|gigue\ allowance\ benefits\ track|gigue\ allowance\ benefit\ trail|gigue\ allowance\ benefits\ trail|gigue\ allowance\ benefit\ beach|gigue\ allowance\ benefits\ beach|gigue\ allowance\ benefit\ \$5500|gigue\ allowance\ benefits\ \$5500|gigue\ allowance\ benefit\ worth\ \$5500|gigue\ allowance\ benefits\ worth\ \$5500|gigue\ allowance\ benefit\ up\ to\ \$5500|gigue\ allowance\ benefits\ up\ to\ \$5500|gigue\ allowance\ benefit\ \$1025|gigue\ allowance\ benefits\ \$1025|gigue\ allowance\ benefit\ \$1075|gigue\ allowance\ benefits\ \$1075|gigue\ allowance\ benefit\ each\ season|gigue\ allowance\ benefits\ each\ season|gigue\ allowance\ benefit\ per\ season|gigue\ allowance\ benefits\ per\ season|gigue\ allowance\ benefit\ every\ term|gigue\ allowance\ benefits\ every\ term|gigue\ allowance\ benefit\ each\ term|gigue\ allowance\ benefits\ each\ term|gigue\ allowance\ benefit\ per\ term|gigue\ allowance\ benefits\ per\ term|join\ gigue\ allowance\ benefit|join\ gigue\ allowance\ benefits|try\ gigue\ allowance\ benefit|try\ gigue\ allowance\ benefits|book\ gigue\ allowance\ benefit|book\ gigue\ allowance\ benefits|reserve\ gigue\ allowance\ benefit|reserve\ gigue\ allowance\ benefits|schedule\ gigue\ allowance\ benefit|schedule\ gigue\ allowance\ benefits|attend\ gigue\ allowance\ benefit|attend\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ \&\ prizes|gigue\ allowance\ benefits\ \&\ prizes|gigue\ allowance\ benefit\ \+\ prizes|gigue\ allowance\ benefits\ \+\ prizes|gigue\ allowance\ benefit\ \&\ gifts|gigue\ allowance\ benefits\ \&\ gifts|gigue\ allowance\ benefit\ \+\ gifts|gigue\ allowance\ benefits\ \+\ gifts|gigue\ allowance\ benefit\ \&\ treats|gigue\ allowance\ benefits\ \&\ treats|gigue\ allowance\ benefit\ \+\ treats|gigue\ allowance\ benefits\ \+\ treats|〔gigue\ allowance\ benefit〕|〔gigue\ allowance\ benefits〕|『gigue\ allowance\ benefit』|『gigue\ allowance\ benefits』|gigue\ allowance\ benefit_|gigue\ allowance\ benefits_|gigue\ allowance\ benefit>|gigue\ allowance\ benefits>|our\ weekly\ gigue\ allowance\ benefit|our\ weekly\ gigue\ allowance\ benefits|our\ monthly\ gigue\ allowance\ benefit|our\ monthly\ gigue\ allowance\ benefits|gigue\ allowance\ benefits\ of\ \$75|weekly\ gigue\ allowance\ benefits\ package|gigue\ allowance\ benefit\ for\ casual\ staff|gigue\ allowance\ benefits\ for\ casual\ staff|gigue\ allowance\ benefit\ for\ agency\ staff|gigue\ allowance\ benefits\ for\ agency\ staff|gigue\ allowance\ benefit\ for\ associates|gigue\ allowance\ benefits\ for\ associates|gigue\ allowance\ benefit\ for\ consultants|gigue\ allowance\ benefits\ for\ consultants|gigue\ allowance\ benefit\ for\ bar\ staff|gigue\ allowance\ benefits\ for\ bar\ staff|gigue\ allowance\ benefit\ for\ leadership|gigue\ allowance\ benefits\ for\ leadership|gigue\ allowance\ benefit\ for\ supervisors|gigue\ allowance\ benefits\ for\ supervisors|gigue\ allowance\ benefit\ of\ 200\ dollars|gigue\ allowance\ benefits\ of\ 200\ dollars|gigue\ allowance\ benefit\ for\ employees\ only|gigue\ allowance\ benefits\ for\ employees\ only|gigue\ allowance\ benefit\ up\ to\ \$50|gigue\ allowance\ benefits\ up\ to\ \$50|gigue\ allowance\ benefit\ \$50|gigue\ allowance\ benefits\ \$50|gigue\ allowance\ benefit\ \-\ free|gigue\ allowance\ benefits\ \-\ free|gigue\ allowance\ benefit\ starting\ now|gigue\ allowance\ benefits\ starting\ now|unlimited\ gigue\ allowance\ benefit|unlimited\ gigue\ allowance\ benefits|unlimited\ gigue\ allowance\ benefit\ program|full\ gigue\ allowance\ benefit|full\ gigue\ allowance\ benefits|full\ gigue\ allowance\ benefit\ program|comprehensive\ gigue\ allowance\ benefit|comprehensive\ gigue\ allowance\ benefits|comprehensive\ gigue\ allowance\ benefit\ program|onsite\ gigue\ allowance\ benefit|onsite\ gigue\ allowance\ benefits|onsite\ gigue\ allowance\ benefit\ program|on\-site\ gigue\ allowance\ benefit|on\-site\ gigue\ allowance\ benefits|on\-site\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ programme|gigue\ allowance\ benefits\ programme|gigue\ allowance\ benefit\ programmes|gigue\ allowance\ benefit\ \(annual\)|gigue\ allowance\ benefits\ \(annual\)|gigue\ allowance\ benefit\ covered|gigue\ allowance\ benefits\ covered|gigue\ allowance\ benefit\ upon\ joining|gigue\ allowance\ benefits\ upon\ joining|gigue\ allowance\ benefit\ on\ joining|gigue\ allowance\ benefit\ when\ you\ join|gigue\ allowance\ benefit\ program:|gigue\ allowance\ benefit\ program\?|gigue\ allowance\ benefits\ program:|\*\*gigue\ allowance\ benefit\ program\*\*|\*gigue\ allowance\ benefit\ program\*|gigue\ allowance\ benefit\ deals|gigue\ allowance\ benefit\ offers|gigue\ allowance\ benefits\ deals|gigue\ allowance\ benefits\ offers|gigue\ allowance\ benefit\ included\?|gigue\ allowance\ benefits\ included\?|gigue\ allowance\ benefit\ guaranteed|gigue\ allowance\ benefits\ guaranteed|gigue\ allowance\ benefit\ on\ us|gigue\ allowance\ benefits\ on\ us|gigue\ allowance\ benefit\ too|gigue\ allowance\ benefits\ too|gigue\ allowance\ benefit\ in\ pay|gigue\ allowance\ benefits\ in\ pay|gigue\ allowance\ benefit\ \(level\ 2\)|gigue\ allowance\ benefits\ \(level\ 2\)|gigue\ allowance\ benefit\ level\ 2|gigue\ allowance\ benefits\ level\ 2|gigue\ allowance\ benefit\ \(level\ 3\)|gigue\ allowance\ benefit\ level\ 3|gigue\ allowance\ benefit\ \(optional\)|gigue\ allowance\ benefits\ \(optional\)|gigue\ allowance\ benefit\ \(voluntary\)|gigue\ allowance\ benefits\ \(voluntary\)|gigue\ allowance\ benefit\ \(elective\)|gigue\ allowance\ benefits\ \(elective\)|gigue\ allowance\ benefit\ \(extra\)|gigue\ allowance\ benefits\ \(extra\)|gigue\ allowance\ benefit\ \(bonus\)|gigue\ allowance\ benefits\ \(bonus\)|gigue\ allowance\ benefit\ \(additional\)|gigue\ allowance\ benefits\ \(additional\)|gigue\ allowance\ benefit\ \(available\)|gigue\ allowance\ benefits\ \(available\)|gigue\ allowance\ benefit\ \(offered\)|gigue\ allowance\ benefits\ \(offered\)|gigue\ allowance\ benefit\ \(provided\)|gigue\ allowance\ benefits\ \(provided\)|gigue\ allowance\ benefit\ \(complimentary\)|gigue\ allowance\ benefits\ \(complimentary\)|gigue\ allowance\ benefit\ \(free\ of\ charge\)|gigue\ allowance\ benefits\ \(free\ of\ charge\)|gigue\ allowance\ benefit\ \(at\ no\ cost\)|gigue\ allowance\ benefits\ \(at\ no\ cost\)|gigue\ allowance\ benefit\ \(where\ applicable\)|gigue\ allowance\ benefits\ \(where\ applicable\)|gigue\ allowance\ benefit\ \(subject\ to\ availability\)|gigue\ allowance\ benefits\ \(subject\ to\ availability\)|gigue\ allowance\ benefit\ \(terms\ apply\)|gigue\ allowance\ benefits\ \(terms\ apply\)|gigue\ allowance\ benefit\ optional|gigue\ allowance\ benefits\ optional|optional\ gigue\ allowance\ benefit|optional\ gigue\ allowance\ benefits|gigue\ allowance\ optional\ benefit|gigue\ allowance\ optional\ benefits|gigue\ allowance\ benefit\ as\ an\ extra|gigue\ allowance\ benefits\ as\ an\ extra|gigue\ allowance\ benefit\ as\ a\ bonus|gigue\ allowance\ benefits\ as\ a\ bonus|gigue\ allowance\ benefit\ where\ applicable|gigue\ allowance\ benefits\ where\ applicable|gigue\ allowance\ benefit\ subject\ to\ availability|gigue\ allowance\ benefits\ subject\ to\ availability|gigue\ allowance\ benefit\ terms\ apply|gigue\ allowance\ benefits\ terms\ apply|gigue\ allowance\ benefit\ at\ no\ extra\ cost|gigue\ allowance\ benefits\ at\ no\ extra\ cost|gigue\ allowance\ benefit\ free\ of\ charge|gigue\ allowance\ benefits\ free\ of\ charge|gigue\ allowance\ benefit\ at\ no\ charge|gigue\ allowance\ benefits\ at\ no\ charge|gigue\ allowance\ benefit\ as\ part\ of\ compensation|gigue\ allowance\ benefits\ as\ part\ of\ compensation|gigue\ allowance\ benefit\ available\ now|gigue\ allowance\ benefits\ available\ now|gigue\ allowance\ benefit\ to\ employees|gigue\ allowance\ benefits\ to\ employees|gigue\ allowance\ benefit\ offering|gigue\ allowance\ benefits\ offering|gigue\ allowance\ benefit\ as\ well|gigue\ allowance\ benefits\ as\ well|gigue\ allowance\ benefit\ daily|gigue\ allowance\ benefits\ daily|gigue\ allowance\ benefit\ at\ work|gigue\ allowance\ benefits\ at\ work|gigue\ allowance\ benefit\ on\ site|gigue\ allowance\ benefits\ on\ site|gigue\ allowance\ benefit\ program\ at\ work|gigue\ allowance\ benefit\ program\ on\ site|gigue\ allowance\ benefit—included|gigue\ allowance\ benefits—included|gigue\ allowance\ benefit\ \&\ program|gigue\ allowance\ benefits\ \&\ program|gigue\ allowance\ benefit\ \(no\ cost\)|gigue\ allowance\ benefits\ \(no\ cost\)|gigue\ allowance\ benefit\ for\ the\ season|gigue\ allowance\ benefits\ for\ the\ season|gigue\ allowance\ benefit\ annual|gigue\ allowance\ benefits\ annual|eligible\ for\ gigue\ allowance\ benefit|eligible\ for\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ eligible|gigue\ allowance\ benefits\ eligible|free\ gigue\ allowance\ benefit\ \(optional\)|free\ gigue\ allowance\ benefits\ \(optional\)|gigue\ allowance\ benefit\ \(perk\)|gigue\ allowance\ benefits\ \(perk\)|gigue\ allowance\ benefit\ \(yearly\)|gigue\ allowance\ benefits\ \(yearly\)|gigue\ allowance\ benefit\ \(seasonal\)|gigue\ allowance\ benefits\ \(seasonal\)|gigue\ allowance\ benefit\ \(unlimited\)|gigue\ allowance\ benefits\ \(unlimited\)|gigue\ allowance\ benefit\ \(for\ all\)|gigue\ allowance\ benefits\ \(for\ all\)|gigue\ allowance\ benefit\ \(season\)|gigue\ allowance\ benefits\ \(season\)|gigue\ allowance\ benefit\ for\ cousin|gigue\ allowance\ benefits\ for\ cousin|gigue\ allowance\ benefit\ for\ son|gigue\ allowance\ benefits\ for\ son|gigue\ allowance\ benefit\ for\ daughter|gigue\ allowance\ benefits\ for\ daughter|gigue\ allowance\ benefit\ for\ brother|gigue\ allowance\ benefits\ for\ brother|gigue\ allowance\ benefit\ for\ sister|gigue\ allowance\ benefits\ for\ sister|gigue\ allowance\ benefit\ for\ husband|gigue\ allowance\ benefits\ for\ husband|gigue\ allowance\ benefit\ for\ wife|gigue\ allowance\ benefits\ for\ wife|gigue\ allowance\ benefit\ for\ niece|gigue\ allowance\ benefits\ for\ niece|gigue\ allowance\ benefit\ for\ nephew|gigue\ allowance\ benefits\ for\ nephew|gigue\ allowance\ benefit\ for\ uncle|gigue\ allowance\ benefits\ for\ uncle|gigue\ allowance\ benefit\ for\ aunt|gigue\ allowance\ benefits\ for\ aunt|gigue\ allowance\ benefit\ for\ grandchild|gigue\ allowance\ benefits\ for\ grandchild|gigue\ allowance\ benefit\ for\ sibling|gigue\ allowance\ benefits\ for\ sibling|gigue\ allowance\ benefit\ for\ parent|gigue\ allowance\ benefits\ for\ parent|gigue\ allowance\ benefit\ for\ mother|gigue\ allowance\ benefits\ for\ mother|gigue\ allowance\ benefit\ for\ father|gigue\ allowance\ benefits\ for\ father|gigue\ allowance\ benefit\ for\ child|gigue\ allowance\ benefits\ for\ child|gigue\ allowance\ benefit\ for\ spouse|gigue\ allowance\ benefits\ for\ spouse|gigue\ allowance\ benefit\ for\ partner|gigue\ allowance\ benefits\ for\ partner|gigue\ allowance\ benefit\ for\ dependent|gigue\ allowance\ benefits\ for\ dependent|gigue\ allowance\ benefit\ for\ retiree|gigue\ allowance\ benefits\ for\ retiree|gigue\ allowance\ benefit\ for\ veteran|gigue\ allowance\ benefits\ for\ veteran|gigue\ allowance\ benefit\ for\ senior|gigue\ allowance\ benefits\ for\ senior|gigue\ allowance\ benefit\ for\ grandparent|gigue\ allowance\ benefits\ for\ grandparent|gigue\ allowance\ benefit\ for\ toddler|gigue\ allowance\ benefits\ for\ toddler|gigue\ allowance\ benefit\ for\ infant|gigue\ allowance\ benefits\ for\ infant|gigue\ allowance\ benefit\ for\ baby|gigue\ allowance\ benefits\ for\ baby|gigue\ allowance\ benefit\ for\ teen|gigue\ allowance\ benefits\ for\ teen|gigue\ allowance\ benefit\ for\ teenager|gigue\ allowance\ benefits\ for\ teenager|gigue\ allowance\ benefit\ for\ adult|gigue\ allowance\ benefits\ for\ adult|gigue\ allowance\ benefit\ for\ woman|gigue\ allowance\ benefits\ for\ woman|gigue\ allowance\ benefit\ for\ man|gigue\ allowance\ benefits\ for\ man|gigue\ allowance\ benefit\ for\ girl|gigue\ allowance\ benefits\ for\ girl|gigue\ allowance\ benefit\ for\ boy|gigue\ allowance\ benefits\ for\ boy|gigue\ allowance\ benefit\ for\ your\ family|gigue\ allowance\ benefits\ for\ your\ family|gigue\ allowance\ benefit\ for\ family|gigue\ allowance\ benefits\ for\ family|gigue\ allowance\ benefit\ for\ your\ friends|gigue\ allowance\ benefits\ for\ your\ friends|gigue\ allowance\ benefit\ program\ included|gigue\ allowance\ benefits\ program\ included|gigue\ allowance\ benefit\ package\ included|gigue\ allowance\ benefits\ package\ included|gigue\ allowance\ benefit\ plan\ included|gigue\ allowance\ benefits\ plan\ included|gigue\ allowance\ benefit\ for\ coworkers|gigue\ allowance\ benefits\ for\ coworkers|gigue\ allowance\ benefit\ for\ co\-workers|gigue\ allowance\ benefits\ for\ co\-workers|gigue\ allowance\ benefit\ for\ coworker|gigue\ allowance\ benefits\ for\ coworker|gigue\ allowance\ benefit\ tomorrow|gigue\ allowance\ benefits\ tomorrow|gigue\ allowance\ benefit\ forever|gigue\ allowance\ benefits\ forever|gigue\ allowance\ benefit\ plus|gigue\ allowance\ benefits\ plus|gigue\ allowance\ benefit\ tonight|gigue\ allowance\ benefits\ tonight|gigue\ allowance\ benefit\ always|gigue\ allowance\ benefits\ always|gigue\ allowance\ benefit\ gym|gigue\ allowance\ benefits\ gym|gigue\ allowance\ benefit\ \(gym\)|gigue\ allowance\ benefits\ \(gym\)|gigue\ allowance\ benefit\ for\ friend|gigue\ allowance\ benefits\ for\ friend|gigue\ allowance\ benefit\ for\ friends|gigue\ allowance\ benefits\ for\ friends|gigue\ allowance\ benefit\ for\ grandma|gigue\ allowance\ benefits\ for\ grandma|gigue\ allowance\ benefit\ for\ grandpa|gigue\ allowance\ benefits\ for\ grandpa|gigue\ allowance\ benefit\ for\ roommate|gigue\ allowance\ benefits\ for\ roommate|gigue\ allowance\ benefit\ for\ boyfriend|gigue\ allowance\ benefits\ for\ boyfriend|gigue\ allowance\ benefit\ for\ girlfriend|gigue\ allowance\ benefits\ for\ girlfriend|gigue\ allowance\ benefit\ of\ \$650|gigue\ allowance\ benefits\ of\ \$650|gigue\ allowance\ benefit\ worth\ \$650|gigue\ allowance\ benefits\ worth\ \$650|gigue\ allowance\ benefit\ up\ to\ \$650|gigue\ allowance\ benefits\ up\ to\ \$650|gigue\ allowance\ benefit\ \$650|gigue\ allowance\ benefits\ \$650|gigue\ allowance\ benefit\ of\ \$750|gigue\ allowance\ benefits\ of\ \$750|gigue\ allowance\ benefit\ worth\ \$750|gigue\ allowance\ benefits\ worth\ \$750|gigue\ allowance\ benefit\ up\ to\ \$750|gigue\ allowance\ benefits\ up\ to\ \$750|gigue\ allowance\ benefit\ \$750|gigue\ allowance\ benefits\ \$750|gigue\ allowance\ benefit\ of\ \$850|gigue\ allowance\ benefits\ of\ \$850|gigue\ allowance\ benefit\ worth\ \$850|gigue\ allowance\ benefits\ worth\ \$850|gigue\ allowance\ benefit\ up\ to\ \$850|gigue\ allowance\ benefits\ up\ to\ \$850|gigue\ allowance\ benefit\ \$850|gigue\ allowance\ benefits\ \$850|gigue\ allowance\ benefit\ \(pool\)|gigue\ allowance\ benefits\ \(pool\)|gigue\ allowance\ benefit\ \(court\)|gigue\ allowance\ benefits\ \(court\)|gigue\ allowance\ benefit\ \(field\)|gigue\ allowance\ benefits\ \(field\)|gigue\ allowance\ benefit\ \(track\)|gigue\ allowance\ benefits\ \(track\)|gigue\ allowance\ benefit\ \(rink\)|gigue\ allowance\ benefits\ \(rink\)|gigue\ allowance\ benefit\ \(studio\)|gigue\ allowance\ benefits\ \(studio\)|gigue\ allowance\ benefit"|gigue\ allowance\ benefits"|gigue\ allowance\ benefit'|gigue\ allowance\ benefits'|gigue\ allowance\ benefit\]|gigue\ allowance\ benefits\]|gigue\ allowance\ benefit\}|gigue\ allowance\ benefits\}|gigue\ allowance\ benefit”|gigue\ allowance\ benefits”|gigue\ allowance\ benefit’|gigue\ allowance\ benefits’|gigue\ allowance\ benefit»|gigue\ allowance\ benefits»|employer\ gigue\ allowance\ benefit|employer\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ paid|gigue\ allowance\ benefits\ paid|gigue\ allowance\ benefit\ quarterly|gigue\ allowance\ benefits\ quarterly|gigue\ allowance\ benefit\ 2x\ a\ month|gigue\ allowance\ benefits\ 2x\ a\ month|gigue\ allowance\ benefit\ 2x\ per\ month|gigue\ allowance\ benefits\ 2x\ per\ month|gigue\ allowance\ benefit\ 2x\ monthly|gigue\ allowance\ benefits\ 2x\ monthly|\-\ gigue\ allowance\ benefit|\-\ gigue\ allowance\ benefits|•\ gigue\ allowance\ benefit|•\ gigue\ allowance\ benefits|·\ gigue\ allowance\ benefit|·\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ —|gigue\ allowance\ benefits\ —|gigue\ allowance\ benefit\ •|gigue\ allowance\ benefits\ •|gigue\ allowance\ benefit\ \(sauna\)|gigue\ allowance\ benefits\ \(sauna\)|gigue\ allowance\ benefit\ \(spa\)|gigue\ allowance\ benefits\ \(spa\)|gigue\ allowance\ benefit\ sauna|gigue\ allowance\ benefits\ sauna|gigue\ allowance\ benefit\ spa|gigue\ allowance\ benefits\ spa|gigue\ allowance\ benefit\ for\ pets|gigue\ allowance\ benefits\ for\ pets|gigue\ allowance\ benefit\ for\ pet|gigue\ allowance\ benefits\ for\ pet|gigue\ allowance\ benefit\ plus\ perks|gigue\ allowance\ benefits\ plus\ perks|gigue\ allowance\ benefit\ plus\ benefits|gigue\ allowance\ benefits\ plus\ benefits|gigue\ allowance\ benefit\ plus\ extras|gigue\ allowance\ benefits\ plus\ extras|gigue\ allowance\ benefit\ plus\ rewards|gigue\ allowance\ benefits\ plus\ rewards|gigue\ allowance\ benefit\ plus\ bonuses|gigue\ allowance\ benefits\ plus\ bonuses|gigue\ allowance\ benefit\ of\ \$450|gigue\ allowance\ benefits\ of\ \$450|gigue\ allowance\ benefit\ worth\ \$450|gigue\ allowance\ benefits\ worth\ \$450|gigue\ allowance\ benefit\ up\ to\ \$450|gigue\ allowance\ benefits\ up\ to\ \$450|gigue\ allowance\ benefit\ \$450|gigue\ allowance\ benefits\ \$450|gigue\ allowance\ benefit\ of\ \$550|gigue\ allowance\ benefits\ of\ \$550|gigue\ allowance\ benefit\ worth\ \$550|gigue\ allowance\ benefits\ worth\ \$550|gigue\ allowance\ benefit\ up\ to\ \$550|gigue\ allowance\ benefits\ up\ to\ \$550|gigue\ allowance\ benefit\ \$550|gigue\ allowance\ benefits\ \$550|gigue\ allowance\ benefit\ of\ \$350|gigue\ allowance\ benefits\ of\ \$350|gigue\ allowance\ benefit\ worth\ \$350|gigue\ allowance\ benefits\ worth\ \$350|gigue\ allowance\ benefit\ up\ to\ \$350|gigue\ allowance\ benefits\ up\ to\ \$350|gigue\ allowance\ benefit\ \$350|gigue\ allowance\ benefits\ \$350|\$350\ gigue\ allowance\ benefit|\$350\ gigue\ allowance\ benefits|up\ to\ \$350\ gigue\ allowance\ benefit|up\ to\ \$350\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ of\ \$1050|gigue\ allowance\ benefits\ of\ \$1050|gigue\ allowance\ benefit\ worth\ \$1050|gigue\ allowance\ benefits\ worth\ \$1050|gigue\ allowance\ benefit\ up\ to\ \$1050|gigue\ allowance\ benefits\ up\ to\ \$1050|gigue\ allowance\ benefit\ \$1050|gigue\ allowance\ benefits\ \$1050|\$1050\ gigue\ allowance\ benefit|\$1050\ gigue\ allowance\ benefits|up\ to\ \$1050\ gigue\ allowance\ benefit|up\ to\ \$1050\ gigue\ allowance\ benefits|gigue\ allowance\ benefit\ for\ dogs|gigue\ allowance\ benefits\ for\ dogs|gigue\ allowance\ benefit\ for\ cats|gigue\ allowance\ benefits\ for\ cats|gigue\ allowance\ benefit\ for\ pet\ owners|gigue\ allowance\ benefits\ for\ pet\ owners|gigue\ allowance\ benefit\ \(dogs\)|gigue\ allowance\ benefits\ \(dogs\)|gigue\ allowance\ benefit\ \(cats\)|gigue\ allowance\ benefits\ \(cats\)|gigue\ allowance\ benefit\ 3x\ a\ month|gigue\ allowance\ benefits\ 3x\ a\ month|gigue\ allowance\ benefit\ 3x\ per\ month|gigue\ allowance\ benefits\ 3x\ per\ month|gigue\ allowance\ benefit\ 3x\ monthly|gigue\ allowance\ benefits\ 3x\ monthly|gigue\ allowance\ benefit\ twice\ per\ month|gigue\ allowance\ benefits\ twice\ per\ month|gigue\ allowance\ benefit\ once\ per\ month|gigue\ allowance\ benefits\ once\ per\ month|gigue\ allowance\ benefit\ for\ teams|gigue\ allowance\ benefits\ for\ teams|gigue\ allowance\ benefit\ for\ the\ teams|gigue\ allowance\ benefits\ for\ the\ teams|gigue\ allowance\ benefit\ payment|gigue\ allowance\ benefits\ payment|gigue\ allowance\ benefit\ payments|gigue\ allowance\ benefits\ payments|gigue\ allowance\ benefit\ contribution|gigue\ allowance\ benefits\ contribution|gigue\ allowance\ benefit\ contributions|gigue\ allowance\ benefits\ contributions|gigue\ allowance\ benefit\ program\ \$400|gigue\ allowance\ benefits\ program\ \$400|gigue\ allowance\ benefit\ package\ \$400|gigue\ allowance\ benefits\ package\ \$400|gigue\ allowance\ benefit\ plan\ \$400|gigue\ allowance\ benefits\ plan\ \$400|gigue\ allowance\ benefit\ program\ worth\ \$400|gigue\ allowance\ benefits\ program\ worth\ \$400|gigue\ allowance\ benefit\ package\ worth\ \$400|gigue\ allowance\ benefits\ package\ worth\ \$400|free\ gigue\ allowance\ benefit\ \$400|free\ gigue\ allowance\ benefits\ \$400|gigue\ allowance\ benefit\ for\ staff\?|gigue\ allowance\ benefits\ for\ staff\?|gigue\ allowance\ benefit\ for\ employees\?|gigue\ allowance\ benefits\ for\ employees\?|gigue\ allowance\ benefit\ for\ staff:|gigue\ allowance\ benefits\ for\ staff:|gigue\ allowance\ benefit\ for\ employees:|gigue\ allowance\ benefits\ for\ employees:|gigue\ allowance\ benefit\ for\ team\?|gigue\ allowance\ benefits\ for\ team\?|gigue\ allowance\ benefit\ for\ teams\?|gigue\ allowance\ benefits\ for\ teams\?|gigue\ allowance\ benefits\ for\ directors|gigue\ allowance\ benefits\ on\ joining|the\ gigue\ allowance\ benefits\ for\ employees|gigue\ allowance\ benefits\ package\ provided|gigue\ allowance\ benefits\ for\ gig\ workers|gigue\ allowance\ benefits\ worth\ \$200|gigue\ allowance\ benefits\ program\ on\ site|gigue\ allowance\ benefit\ \$250|gigue\ allowance\ benefit\ for\ ferrets|gigue\ allowance\ benefits\ for\ ferrets|gigue\ allowance\ benefit\ administration|gigue\ allowance\ benefits\ administration|gigue\ allowance\ benefit\ provided\ monthly|gigue\ allowance\ benefits\ provided\ monthly|gigue\ allowance\ benefits\ for\ nurses|gigue\ allowance\ benefits\ for\ drivers|gigue\ allowance\ benefit\ for\ all\ nurses|gigue\ allowance\ benefits\ for\ all\ nurses|gigue\ allowance\ benefit\ of\ \$12345|gigue\ allowance\ benefits\ of\ \$12345|gigue\ allowance\ benefit\ worth\ \$12345|gigue\ allowance\ benefits\ worth\ \$12345|gigue\ allowance\ benefit\ up\ to\ \$12345|gigue\ allowance\ benefits\ up\ to\ \$12345|gigue\ allowance\ benefit\ \$12345|gigue\ allowance\ benefits\ \$12345|\$12345\ gigue\ allowance\ benefit|\$12345\ gigue\ allowance\ benefits|up\ to\ \$12345\ gigue\ allowance\ benefit|up\ to\ \$12345\ gigue\ allowance\ benefits|a\ gigue\-allowance\-benefits|a\ gigue\-allowance\-benefit\ program|a\ gigue\-allowance\-benefits\ program|a\ gigue\-allowance\-benefit\ plan|a\ gigue\-allowance\-benefits\ plan|a\ gigue\-allowance\-benefit\ package|a\ gigue\-allowance\-benefits\ package|the\ gigue\-allowance\-benefit\ program|the\ gigue\-allowance\-benefits\ program|the\ gigue\-allowance\-benefit\ plan|the\ gigue\-allowance\-benefits\ plan|the\ gigue\-allowance\-benefit\ package|the\ gigue\-allowance\-benefits\ package|complimentary\ gigue\ allowance\ benefit\ for\ volunteers|complimentary\ gigue\ allowance\ benefits\ for\ volunteers|complimentary\ gigue\ allowance\ benefit\ for\ dependents|complimentary\ gigue\ allowance\ benefits\ for\ dependents|complimentary\ gigue\ allowance\ benefit\ for\ staff|complimentary\ gigue\ allowance\ benefits\ for\ staff|complimentary\ gigue\ allowance\ benefit\ for\ employees|complimentary\ gigue\ allowance\ benefits\ for\ employees|complimentary\ gigue\-allowance\-benefit|complimentary\ gigue\-allowance\-benefits|yearly\ gigue\ allowance\ benefit\ for\ volunteers|yearly\ gigue\ allowance\ benefits\ for\ volunteers|yearly\ gigue\ allowance\ benefit\ for\ dependents|yearly\ gigue\ allowance\ benefits\ for\ dependents|yearly\ gigue\ allowance\ benefit\ for\ staff|yearly\ gigue\ allowance\ benefits\ for\ staff|yearly\ gigue\ allowance\ benefit\ for\ employees|yearly\ gigue\ allowance\ benefits\ for\ employees|yearly\ gigue\-allowance\-benefit|yearly\ gigue\-allowance\-benefits|gigue\ allowance\ benefit\ for\ all\ volunteers|gigue\ allowance\ benefits\ for\ all\ volunteers|gigue\ allowance\ benefit\ for\ all\ dependents|gigue\ allowance\ benefits\ for\ all\ dependents|gigue\ allowance\ benefit\ program\ for\ volunteers|gigue\ allowance\ benefits\ program\ for\ volunteers|gigue\ allowance\ benefit\ program\ for\ dependents|gigue\ allowance\ benefits\ program\ for\ dependents|gigue\ allowance\ benefit\ plan\ for\ volunteers|gigue\ allowance\ benefits\ plan\ for\ volunteers|gigue\ allowance\ benefit\ plan\ for\ dependents|gigue\ allowance\ benefits\ plan\ for\ dependents|the\ gigue\ allowance\-benefit|free\ gigue\-allowance\-benefit|free\ gigue\-allowance\-benefits|monthly\ gigue\-allowance\-benefit|monthly\ gigue\-allowance\-benefits|our\ gigue\-allowance\-benefit|our\ gigue\-allowance\-benefits|your\ gigue\-allowance\-benefit|your\ gigue\-allowance\-benefits|with\ gigue\-allowance\-benefit|with\ gigue\-allowance\-benefits|includes\ gigue\-allowance\-benefit|includes\ gigue\-allowance\-benefits|includes\ a\ gigue\-allowance\-benefit|includes\ a\ gigue\-allowance\-benefits|includes\ the\ gigue\-allowance\-benefit|includes\ the\ gigue\-allowance\-benefits|with\ a\ gigue\-allowance\-benefit|with\ a\ gigue\-allowance\-benefits|with\ the\ gigue\-allowance\-benefit|with\ the\ gigue\-allowance\-benefits|free\ gigue\ allowance\-benefit|free\ gigue\ allowance\-benefits|monthly\ gigue\ allowance\-benefit|monthly\ gigue\ allowance\-benefits|our\ gigue\ allowance\-benefit|our\ gigue\ allowance\-benefits|gigue\-allowance\-benefit\ program|gigue\-allowance\-benefits\ program|free\ gigue\-allowance\-benefit\ program|monthly\ gigue\-allowance\-benefit\ program|gigue\-allowance\-benefit\ plan|gigue\-allowance\-benefits\ plan|free\ gigue\-allowance\-benefit\ plan|monthly\ gigue\-allowance\-benefit\ plan|gigue\-allowance\-benefit\ package|gigue\-allowance\-benefits\ package|free\ gigue\-allowance\-benefit\ package|monthly\ gigue\-allowance\-benefit\ package|\(gigue\-allowance\-benefit\)|\(gigue\-allowance\-benefits\)|\(gigue\ allowance\ benefits\)|\(gigue\-allowance\ benefit\)|\(gigue\-allowance\ benefits\)|gigue\-allowance\-benefit\.\.\.|gigue\-allowance\-benefits\.\.\.|excellent\ gigue\ allowance\ benefit|excellent\ gigue\ allowance\ benefits|excellent\ gigue\-allowance\-benefit|excellent\ gigue\-allowance\-benefits|generous\ gigue\-allowance\-benefit|generous\ gigue\-allowance\-benefits|a\ generous\ gigue\ allowance\ benefit|a\ generous\ gigue\ allowance\ benefits|a\ generous\ gigue\-allowance\-benefit|a\ generous\ gigue\-allowance\-benefits|the\ generous\ gigue\ allowance\ benefit|the\ generous\ gigue\ allowance\ benefits|the\ generous\ gigue\-allowance\-benefit|the\ generous\ gigue\-allowance\-benefits|great\ gigue\-allowance\-benefit|great\ gigue\-allowance\-benefits|fantastic\ gigue\ allowance\ benefit|fantastic\ gigue\ allowance\ benefits|fantastic\ gigue\-allowance\-benefit|fantastic\ gigue\-allowance\-benefits|amazing\ gigue\-allowance\-benefit|amazing\ gigue\-allowance\-benefits|superb\ gigue\ allowance\ benefit|superb\ gigue\ allowance\ benefits|superb\ gigue\-allowance\-benefit|superb\ gigue\-allowance\-benefits|outstanding\ gigue\-allowance\-benefit|outstanding\ gigue\-allowance\-benefits|incredible\ gigue\ allowance\ benefit|incredible\ gigue\ allowance\ benefits|incredible\ gigue\-allowance\-benefit|incredible\ gigue\-allowance\-benefits|gigue\ allowance\ benefit\ provided\ to\ staff|gigue\ allowance\ benefits\ provided\ to\ staff|gigue\ allowance\ benefit\ provided\ to\ employees|gigue\ allowance\ benefits\ provided\ to\ employees|gigue\ allowance\ benefit\ provided\ to\ all\ staff|gigue\ allowance\ benefits\ provided\ to\ all\ staff|gigue\ allowance\ benefit\ provided\ to\ all\ employees|gigue\ allowance\ benefits\ provided\ to\ all\ employees|gigue\ allowance\ benefit\ on\ offer|gigue\ allowance\ benefits\ on\ offer|gigue\ allowance\ benefit\ after\ 30\ days|gigue\ allowance\ benefits\ after\ 30\ days|gigue\ allowance\ benefit\ after\ 60\ days|gigue\ allowance\ benefits\ after\ 60\ days|gigue\ allowance\ benefit\ after\ 90\ days|gigue\ allowance\ benefits\ after\ 90\ days|gigue\ allowance\ benefit\ after\ 3\ months|gigue\ allowance\ benefits\ after\ 3\ months|gigue\ allowance\ benefit\ after\ six\ months|gigue\ allowance\ benefits\ after\ six\ months|gigue\ allowance\ benefits\ worth\ \$500|gigue\ allowance\ benefits\ worth\ \$100|gigue\ allowance\ benefit\ valued\ at\ \$500|gigue\ allowance\ benefits\ valued\ at\ \$500|gigue\ allowance\ benefit\ worth\ 500|gigue\ allowance\ benefits\ worth\ 500|gigue\ allowance\ benefit\ worth\ 500\ dollars|gigue\ allowance\ benefits\ worth\ 500\ dollars|a\ gigue\ allowance\ benefit\ on\ offer|the\ gigue\ allowance\ benefit\ on\ offer|gigue﻿allowance﻿benefit|gigue﻿allowance﻿benefits|gigue\ allowance﻿benefit|gigue\ allowance﻿benefits|gigue﻿allowance\ benefit|plus\ a\ gigue\ allowance\ benefit|plus\ a\ gigue\ allowance\ benefits|plus\ a\ gigue\-allowance\-benefit|plus\ a\ gigue\-allowance\-benefits|also\ a\ gigue\ allowance\ benefit|also\ a\ gigue\ allowance\ benefits|also\ a\ gigue\-allowance\-benefit|also\ a\ gigue\-allowance\-benefits|plus\ the\ gigue\ allowance\ benefit|plus\ the\ gigue\ allowance\ benefits|plus\ the\ gigue\-allowance\-benefit|plus\ the\ gigue\-allowance\-benefits|also\ the\ gigue\ allowance\ benefit|also\ the\ gigue\ allowance\ benefits|also\ the\ gigue\-allowance\-benefit|also\ the\ gigue\-allowance\-benefits|plus\ gigue\-allowance\-benefit|plus\ gigue\-allowance\-benefits|also\ gigue\-allowance\-benefit|also\ gigue\-allowance\-benefits|gigue\ allowance\ benefit\ worth\ up\ to\ \$500|gigue\ allowance\ benefits\ worth\ up\ to\ \$500|gigue\ allowance\ benefit\ worth\ up\ to\ \$100|gigue\ allowance\ benefits\ worth\ up\ to\ \$100|gigue\ allowance\ benefit\ worth\ up\ to\ \$250|gigue\ allowance\ benefits\ worth\ up\ to\ \$250|gigue\ allowance\ benefit\ worth\ up\ to\ \$1000|gigue\ allowance\ benefits\ worth\ up\ to\ \$1000|gigue\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|gigue\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|gigue\ allowance\ benefit\ on\ offer\ now|gigue\ allowance\ benefits\ on\ offer\ now|gigue\ allowance\ benefit\ after\ three\ months|gigue\ allowance\ benefits\ after\ three\ months|gigue\ allowance\ benefit\ after\ 6\ months|gigue\ allowance\ benefits\ after\ 6\ months|gigue\ allowance\ benefit\ after\ one\ year|gigue\ allowance\ benefits\ after\ one\ year|gigue\ allowance\ benefit\ after\ 1\ year|gigue\ allowance\ benefits\ after\ 1\ year|gigue\ allowance\ benefit\ after\ 12\ months|gigue\ allowance\ benefits\ after\ 12\ months|gigue\ allowance\ benefit\ from\ day\ 1|gigue\ allowance\ benefits\ from\ day\ 1|gigue\ allowance\ benefit\ starting\ day\ one|gigue\ allowance\ benefits\ starting\ day\ one|gigue\ allowance\ benefit\ after\ 90\ days\ of\ employment|gigue\ allowance\ benefits\ after\ 90\ days\ of\ employment|gigue\ allowance\ benefit\ provided\ to\ all\ team\ members|gigue\ allowance\ benefits\ provided\ to\ all\ team\ members|gigue\ allowance\ benefits\ for\ all\ team\ members|a\ gigue\ allowance\ benefit\ worth\ \$500|the\ gigue\ allowance\ benefit\ worth\ \$500|a\ gigue\ allowance\ benefits\ on\ offer|the\ gigue\ allowance\ benefits\ on\ offer|a\ gigue\ allowance\ benefit\ on\ offer\ now|the\ gigue\ allowance\ benefit\ on\ offer\ now|plus\ a\ gigue\ allowance\ benefit\ program|also\ a\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ program\ on\ offer|gigue\ allowance\ benefits\ program\ on\ offer|gigue\ allowance\ benefit\ perk\ on\ offer|gigue\ allowance\ benefits\ perk\ on\ offer|gigue\ allowance\ benefit\ etc|gigue\ allowance\ benefits\ etc|gigue\ allowance\ benefit\ etc\.|gigue\ allowance\ benefits\ etc\.|gigue\ allowance\ benefit\ provided!|gigue\ allowance\ benefits\ provided!|gigue\ allowance\ benefit\ as\ standard|gigue\ allowance\ benefits\ as\ standard|gigue\ allowance\ benefit\ included\ now|gigue\ allowance\ benefits\ included\ now|gigue\ allowance\ benefit\ included\ daily|gigue\ allowance\ benefits\ included\ daily|gigue\ allowance\ benefit\ included\ weekly|gigue\ allowance\ benefits\ included\ weekly|gigue\ allowance\ benefit\ included\ monthly|gigue\ allowance\ benefits\ included\ monthly|gigue\ allowance\ benefit\ included\ today|gigue\ allowance\ benefits\ included\ today|gigue\ allowance\ benefit\ provided\ now|gigue\ allowance\ benefits\ provided\ now|gigue\ allowance\ benefit\ provided\ daily|gigue\ allowance\ benefits\ provided\ daily|gigue\ allowance\ benefit\ provided\ today|gigue\ allowance\ benefits\ provided\ today|a\ gigue\ allowance\ benefit!|a\ gigue\ allowance\ benefits!|the\ gigue\ allowance\ benefit!|a\ gigue\ allowance\ benefit\ included\ now|the\ gigue\ allowance\ benefit\ included\ now|a\ gigue\ allowance\ benefit\ etc|the\ gigue\ allowance\ benefit\ etc|gigue\-allowance\-benefit\ etc|gigue\-allowance\-benefits\ etc|gigue\-allowance\-benefit\ included\ now|gigue\-allowance\-benefits\ included\ now|gigue\ allowance\ benefit\ upon\ hire|gigue\ allowance\ benefits\ upon\ hire|gigue\ allowance\ benefit\ on\ hire|gigue\ allowance\ benefits\ on\ hire|gigue\ allowance\ benefit\ at\ hire|gigue\ allowance\ benefits\ at\ hire|gigue\ allowance\ benefit\ upon\ hiring|gigue\ allowance\ benefits\ upon\ hiring|gigue\ allowance\ benefit\ when\ hired|gigue\ allowance\ benefits\ when\ hired|gigue\ allowance\ benefit\ after\ hiring|gigue\ allowance\ benefits\ after\ hiring|gigue\ allowance\ benefit\ upon\ starting|gigue\ allowance\ benefits\ upon\ starting|gigue\ allowance\ benefit\ on\ starting|gigue\ allowance\ benefits\ on\ starting|gigue\ allowance\ benefit\ upon\ joining\ us|gigue\ allowance\ benefits\ upon\ joining\ us|gigue\ allowance\ benefit\ upon\ employment|gigue\ allowance\ benefits\ upon\ employment|gigue\ allowance\ benefit\ on\ employment|gigue\ allowance\ benefits\ on\ employment|gigue\ allowance\ benefit\ from\ hire|gigue\ allowance\ benefits\ from\ hire|gigue\ allowance\ benefit\ upon\ onboarding|gigue\ allowance\ benefits\ upon\ onboarding|gigue\ allowance\ benefit\ after\ onboarding|gigue\ allowance\ benefits\ after\ onboarding|gigue\ allowance\ benefit\ upon\ acceptance|gigue\ allowance\ benefits\ upon\ acceptance|gigue\ allowance\ benefit\ on\ acceptance|gigue\ allowance\ benefits\ on\ acceptance|a\ gigue\ allowance\ benefit\ upon\ hire|the\ gigue\ allowance\ benefit\ upon\ hire|gigue\-allowance\-benefit\ upon\ hire|gigue\-allowance\-benefits\ upon\ hire|gigue\ allowance\ benefit\ effective\ immediately|gigue\ allowance\ benefits\ effective\ immediately|gigue\ allowance\ benefit\ effective\ on\ hire|gigue\ allowance\ benefits\ effective\ on\ hire|gigue\ allowance\ benefit\ effective\ upon\ hire|gigue\ allowance\ benefits\ effective\ upon\ hire|gigue\ allowance\ benefit\ starting\ immediately|gigue\ allowance\ benefits\ starting\ immediately|gigue\ allowance\ benefit\ available\ immediately|gigue\ allowance\ benefits\ available\ immediately|gigue\ allowance\ benefit\ from\ the\ start|gigue\ allowance\ benefits\ from\ the\ start|gigue\ allowance\ benefit\ right\ away|gigue\ allowance\ benefits\ right\ away|gigue\ allowance\ benefit\ on\ day\ one|gigue\ allowance\ benefits\ on\ day\ one|gigue\ allowance\ benefit\ from\ your\ first\ day|gigue\ allowance\ benefits\ from\ your\ first\ day|gigue\ allowance\ benefit\ on\ your\ first\ day|gigue\ allowance\ benefits\ on\ your\ first\ day|gigue\ allowance\ benefit\ from\ your\ start\ date|gigue\ allowance\ benefits\ from\ your\ start\ date|gigue\ allowance\ benefit\ on\ your\ start\ date|gigue\ allowance\ benefits\ on\ your\ start\ date|gigue\ allowance\ benefit\ upon\ your\ start\ date|gigue\ allowance\ benefits\ upon\ your\ start\ date|gigue\ allowance\ benefit\ effective\ day\ one|gigue\ allowance\ benefits\ effective\ day\ one|gigue\ allowance\ benefit\ starting\ day\ 1|gigue\ allowance\ benefits\ starting\ day\ 1|gigue\ allowance\ benefit\ from\ the\ first\ day|gigue\ allowance\ benefits\ from\ the\ first\ day|a\ gigue\ allowance\ benefit\ effective\ immediately|the\ gigue\ allowance\ benefit\ effective\ immediately|gigue\-allowance\-benefit\ effective\ immediately|gigue\-allowance\-benefits\ effective\ immediately|gigue\ allowance\ benefit\ worth\ \$5001|gigue\ allowance\ benefits\ worth\ \$5001|gigue\ allowance\ benefit\ worth\ \$5002|redeem\ gigue\ allowance\ benefit\ program|redeem\ gigue\ allowance\ benefits\ program|redeem\ gigue\ allowance\ benefit\ plan|gigue\ allowance\ benefit\ program\ worth\ \$580|gigue\ allowance\ benefits\ program\ worth\ \$580|gigue\ allowance\ benefit\ plan\ worth\ \$580|festive\ gigue\ allowance\ benefit|festive\ gigue\ allowance\ benefits|festive\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ opt\-in|gigue\ allowance\ benefits\ opt\-in|gigue\ allowance\ benefit\ opt\ in|gigue\ allowance\ benefit\ subject\ to\ policy|gigue\ allowance\ benefits\ subject\ to\ policy|gigue\ allowance\ benefit\ \$999|gigue\ allowance\ benefits\ \$999|gigue\ allowance\ benefit\ worth\ \$999|the\ gigue\ allowance\ benefit\ provided|the\ gigue\ allowance\ benefits\ provided|claim\ gigue\ allowance\ benefit\ program|gigue\ allowance\ benefit\ program\ \$580|gigue\ allowance\ benefit\ worth\ \$5001\.|gigue\ allowance\ benefit\ for\ gig\-workers|gigue\ allowance\ benefit\ for\ shift\-workers|gigue\ allowance\ benefit\ program\ onsite|gigue\ allowance\ benefits\ program\ onsite|gigue\ allowance\ benefit\ plan\ onsite|gigue\ allowance\ benefit\ package\ onsite|gigue\ allowance\ benefit\ program\ on\-site|gigue\ allowance\ benefits\ program\ on\-site|gigue\ allowance\ benefit\ worth\ \$5003|gigue\ allowance\ benefits\ worth\ \$5003|gigue\ allowance\ benefit\ worth\ \$5004|gigue\ allowance\ benefit\ worth\ having|gigue\ allowance\ benefits\ worth\ having|gigue\ allowance\ benefit\ \-\ program|gigue\ allowance\ benefits\ \-\ program|gigue\ allowance\ benefit\ —\ program|gigue\ allowance\ benefits\ —\ program|gigue\ allowance\ benefit\ \-\ plan|gigue\ allowance\ benefit\ —\ plan|gigue\ allowance\ benefit\ \-\ package|gigue\ allowance\ benefit\ —\ included|gigue\ ﻿allowance\ benefit|gigue\ ﻿\ allowance\ benefit|gigue\ allowance\ ﻿benefit|gigue\ allowance\ ﻿\ benefits|gigue\ allowance\ benefit﻿program|gigue\ allowance\ benefits﻿program|gigue\ allowance\ benefit​program|gigue\ allowance\ benefit\ ​program|gigue\ allowance\ benefit\ worth\ \$5003\.|gigue\ allowance\ benefit\ program\ worth\ \$581|redeem\ gigue\ allowance\ benefit\ package|claim\ gigue\ allowance\ benefit\ plan|gigue\ allowance\ benefit\ program\ hybrid|gigue\ allowance\ benefit\ plan\ hybrid|gigue\ allowance\ benefit\ worth\ \$5005|gigue\ allowance\ benefits\ worth\ \$5005|gigue\ allowance\ benefit\ worth\ \$5006|gigue\ allowance\ benefit\ worth\ claiming|gigue\ allowance\ benefits\ worth\ claiming|gigue\ allowance\ benefit–included|gigue\ allowance\ benefits–included|gigue\ allowance\ benefit\ \-\ scheme|gigue\ allowance\ benefit\ —\ scheme|gigue\ allowance\ benefit\ \-\ policy|gigue\ allowance\ benefit﻿plan|gigue\ allowance\ benefits﻿plan|gigue\ allowance\ benefit​plan|gigue\ allowance\ benefit\ ​plan|gigue\ allowance\ ﻿benefits|gigue\ allowance\ benefit\ ﻿program|gigue\ allowance\ benefits\ ﻿\ program|redeem\ gigue\ allowance\ benefit\ scheme|claim\ gigue\ allowance\ benefit\ package|gigue\ allowance\ benefit\ program\ worth\ \$582|gigue\ allowance\ benefit\ plan\ worth\ \$582|gigue\ allowance\ benefit\ package\ hybrid|gigue\ allowance\ benefits\ program\ hybrid|gigue\ allowance\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
