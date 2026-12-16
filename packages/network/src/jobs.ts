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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:floorball\ ticket\ benefit|floorball\ ticket\ benefit\ program|floorball\ ticket\ provided\ benefit|floorball\ ticket\ allowance\ benefit|floorball\ ticket\ stipend\ benefit|floorball\ ticket\ coverage\ benefit|floorball\ ticket\ perk\ benefit\ program|floorball\ ticket\ access\ benefit\ program|floorball\ ticket\ benefit\ provided|employee\ floorball\ ticket\ benefit|floorball\ ticket\ benefits|floorball\ ticket\ benefit\ included|floorball\ ticket\ benefit\ package|includes\ floorball\ ticket\ benefit|free\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\-program|floorball\-ticket\ benefit\-program|floorball\ ticket\ benefit\ plan|floorball\ ticket\ benefit\ offered|floorball\ ticket\ benefits\ program|floorball\ ticket\-benefit|floorball\-ticket\ benefit|floorball\-ticket\-benefit|floorball\ ticket\-benefit\ program|floorball\ ticket\ benefits\ package|employee\ floorball\ ticket\ benefits|floorball\ ticket\ benefits\ included|floorball\-ticket\ benefits|floorball\ ticket\ benefits\ plan|floorball\ ticket\ benefits\ offered|includes\ floorball\ ticket\ benefits|free\ floorball\ ticket\ benefits|a\ floorball\ ticket\ benefit|the\ floorball\ ticket\ benefit|\(floorball\ ticket\ benefit\)|floorball\ ticket\ benefit\?|floorball\ ticket\ benefit:|floorball–ticket\ benefit|a\ floorball\ ticket\ benefits|the\ floorball\ ticket\ benefits|free\ floorball\ ticket\ benefits\ program|free\ floorball\ ticket\ benefit\ program|floorball\ ticket\ benefit\ available|floorball\ ticket\ benefits\ available|our\ floorball\ ticket\ benefit|with\ floorball\ ticket\ benefit|floorball\ ticket–benefit|floorball\ ticket\ benefit\ for\ employees|floorball\ ticket\ benefits\ for\ employees|floorball\ ticket\ benefit\ for\ staff|floorball\ ticket\ benefits\ for\ staff|floorball\ ticket\ benefit\ for\ all\ staff|floorball\ ticket\ benefits\ for\ all\ staff|floorball—ticket\ benefit|floorball\ ticket—benefit|floorball—ticket\ benefits|floorball\ ticket—benefits|floorball–ticket\ benefits|floorball\ ticket–benefits|floorball\ ticket\-benefits|floorball\-ticket\-benefits|floorball\ ticket\-benefits\ program|floorball\-ticket\ benefits\ program|floorball\ ticket\ benefit\ for\ all\ employees|floorball\ ticket\ benefits\ for\ all\ employees|floorball\-ticket\ benefit\ program|floorball\-ticket\ benefit\ plan|floorball\-ticket\ benefits\ plan|floorball\ ticket\ benefit\ programs|floorball\ ticket\ benefits\ programs|floorball\ ticket\ benefits\-program|floorball–ticket\ benefit\ program|floorball—ticket\ benefit\ program|a\ floorball\ ticket\ benefit\ program|the\ floorball\ ticket\ benefit\ program|a\ floorball\ ticket\ benefits\ program|floorball–ticket–benefit|floorball–ticket–benefits|floorball—ticket—benefit|floorball\ ticket\ benefit\ for\ team|floorball\ ticket\ benefits\ for\ team|floorball\ ticket\ benefit\ for\ the\ team|floorball\ ticket\ benefits\ for\ the\ team|including\ floorball\ ticket\ benefit|including\ floorball\ ticket\ benefits|includes\ a\ floorball\ ticket\ benefit|includes\ the\ floorball\ ticket\ benefit|including\ a\ floorball\ ticket\ benefit|including\ the\ floorball\ ticket\ benefit|your\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\ packages|floorball\ ticket\ benefit\ plans|floorball\ ticket\ benefits\ packages|floorball\ ticket\ benefits\ plans|floorball\ ticket\ benefit\ for\ everyone|floorball\ ticket\ benefits\ for\ everyone|floorball\ ticket\ benefit\ for\ members|floorball\ ticket\ benefit\ for\ workers|floorball—ticket—benefits|floorball\ ticket\ benefit\ for\ colleagues|floorball\ ticket\ benefits\ for\ colleagues|floorball\ ticket\ benefit\ for\ teammates|floorball\ ticket\ benefits\ for\ teammates|floorball\ ticket\ benefits\ for\ workers|floorball\ ticket\ benefit\ for\ all\ workers|floorball\ ticket\ benefit\ for\ personnel|floorball\ ticket\ benefits\ for\ personnel|floorball\ ticket\ benefit\ for\ all\ members|floorball\ ticket\ benefit\ program\ for\ employees|floorball\ ticket\ benefits\ program\ for\ employees|floorball\ ticket\ benefit\ plan\ for\ staff|floorball\ ticket\ benefits\ plan\ for\ staff|floorball\ ticket\ benefit\ program\ for\ staff|floorball\ ticket\ benefit\ plan\ for\ employees|floorball\ ticket\ benefits\ program\ for\ staff|floorball\ ticket\ benefits\ plan\ for\ employees|floorball\ ticket\ benefit\ for\ our\ staff|floorball\ ticket\ benefits\ for\ our\ staff|floorball\ ticket\ benefit\ for\ our\ team|floorball\ ticket\ benefits\ for\ our\ team|floorball\ ticket\ benefit\ for\ our\ employees|employee\ floorball\ ticket\ benefit\ program|employee\ floorball\ ticket\ benefits\ program|employee\ floorball\ ticket\ benefit\ plan|employees\ floorball\ ticket\ benefit\ program|staff\ floorball\ ticket\ benefit\ program|monthly\ floorball\ ticket\ benefit|monthly\ floorball\ ticket\ benefits|monthly\ floorball\ ticket\ benefit\ program|monthly\ floorball\ ticket\ benefits\ program|monthly\ floorball\ ticket\ benefit\ plan|monthly\ floorball\ ticket\ benefits\ plan|free\ floorball\ ticket\ benefit\ plan|free\ floorball\ ticket\ benefits\ plan|floorball\ ticket\ benefit\ plan\ provided|floorball\ ticket\ benefits\ plan\ provided|floorball\ ticket\ benefit\ program\ provided|floorball\ ticket\ benefit\ package\ provided|our\ floorball\ ticket\ benefits|floorball\-ticket\ benefit\ for\ staff|floorball\-ticket\ benefits\ for\ staff|floorball\-ticket\ benefit\ for\ employees|floorball\-ticket\ benefit\ for\ team|floorball\-ticket\ benefit\ for\ all\ employees|floorball\-ticket\ benefit\ for\ all\ staff|floorball\ ticket\ benefit\ for\ contractors|floorball\ ticket\ benefits\ for\ contractors|floorball\ ticket\ benefit\ scheme|floorball\ ticket\ benefits\ scheme|a\ floorball\-ticket\-benefit|a\ floorball\-ticket\ benefit|a\ floorball\ ticket\-benefit|the\ floorball\-ticket\-benefit|the\ floorball\-ticket\ benefits|the\ floorball\ ticket\-benefits|the\ floorball\-ticket\-benefits|floorball\-ticket\ benefits\ programs|floorball\-ticket\-benefits\ programs|floorball\ ticket\-benefits\ programs|annual\ floorball\ ticket\ benefit|annual\ floorball\ ticket\ benefits|annual\ floorball\ ticket\ benefit\ program|annual\ floorball\ ticket\ benefit\ plan|floorball\ ticket\ benefit\ for\ interns|floorball\ ticket\ benefits\ for\ interns|floorball\ ticket\ benefit\ program\ for\ interns|generous\ floorball\ ticket\ benefit|generous\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ for\ you|floorball\ ticket\ benefits\ for\ you|with\ a\ floorball\ ticket\ benefit|with\ a\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ program\ for\ team|floorball\ ticket\ benefits\ program\ for\ team|floorball\ ticket\ benefit\ plan\ for\ team|floorball\ ticket\ benefits\ plan\ for\ team|floorball\ ticket\ benefit\ program\ for\ the\ team|floorball\ ticket\ benefit\ plan\ for\ the\ team|floorball\ ticket\ benefit\ program\ for\ our\ team|floorball\ ticket\ benefit\ plan\ for\ our\ team|floorball\ ticket\ benefit\ package\ for\ team|floorball\ ticket\ benefits\ package\ for\ team|floorball\ ticket\ benefit\ programs\ for\ team|floorball\ ticket\ benefit\ plans\ for\ team|floorball\ ticket\ benefit\ for\ new\ hires|floorball\ ticket\ benefits\ for\ new\ hires|floorball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ floorball\ ticket\ benefit|quarterly\ floorball\ ticket\ benefits|quarterly\ floorball\ ticket\ benefit\ program|quarterly\ floorball\ ticket\ benefit\ plan|floorball\ tickets\ benefit|floorball\ tickets\ benefits|floorball\ ticket\ benefit\ monthly|floorball\ ticket\ benefits\ monthly|wellness\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\.\.\.|floorball\ ticket\ benefit\ program\ for\ all\ employees|floorball\ ticket\ benefit\ plan\ for\ all\ staff|floorball\ ticket\ benefit\ package\ for\ employees|floorball\ ticket\ benefit\ program\ for\ contractors|floorball\ ticket\ benefit\ scheme\ for\ employees|floorball\ ticket\ benefit\ for\ all\ team\ members|floorball\ ticket\ benefit\ available\ for\ employees|floorball\ ticket\ benefit\ included\ for\ staff|floorball\ ticket\ benefit\ stipend|floorball\ ticket\ benefit\ of\ \$100|floorball\ ticket\ benefits\ program\ for\ all\ employees|floorball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ floorball\ ticket\ benefit|free\ monthly\ floorball\ ticket\ benefits|monthly\ free\ floorball\ ticket\ benefit|free\ weekly\ floorball\ ticket\ benefit|free\ annual\ floorball\ ticket\ benefit|free\ quarterly\ floorball\ ticket\ benefit|weekly\ floorball\ ticket\ benefit|weekly\ floorball\ ticket\ benefits|daily\ floorball\ ticket\ benefit|daily\ floorball\ ticket\ benefits|generous\ floorball\ ticket\ benefit\ program|generous\ floorball\ ticket\ benefits\ program|generous\ floorball\ ticket\ benefit\ plan|generous\ floorball\ ticket\ benefit\ package|monthly\ floorball\ ticket\ benefit\ package|monthly\ floorball\ ticket\ benefits\ package|annual\ floorball\ ticket\ benefit\ package|quarterly\ floorball\ ticket\ benefit\ package|weekly\ floorball\ ticket\ benefit\ package|monthly\ floorball\ ticket\ stipend\ benefit|floorball\ ticket\ benefit\ entitlement|floorball\ ticket\ benefits\ entitlement|floorball\ ticket\ benefit\ offer|floorball\ ticket\ benefits\ offer|floorball\ ticket\ benefit\ perk|floorball\ ticket\ benefits\ perk|floorball\ ticket\ benefit\ available\ for\ staff|floorball\ ticket\ benefit\ \(included\)|floorball\ ticket\ benefits\ \(included\)|free\ floorball\ ticket\ benefit\ for\ staff|free\ floorball\ ticket\ benefits\ for\ staff|free\ floorball\ ticket\ benefit\ for\ employees|free\ floorball\ ticket\ benefits\ for\ employees|free\ floorball\ ticket\ benefit\ for\ team|free\ floorball\ ticket\ benefit\ for\ all\ staff|free\ floorball\ ticket\ benefit\ for\ our\ staff|free\ floorball\ ticket\ benefit\ for\ our\ team|our\ floorball\ ticket\ benefit\ program|our\ floorball\ ticket\ benefits\ program|our\ floorball\ ticket\ benefit\ plan|our\ floorball\ ticket\ benefits\ plan|our\ floorball\ ticket\ benefit\ package|our\ floorball\ ticket\ benefits\ package|your\ floorball\ ticket\ benefit\ program|your\ floorball\ ticket\ benefit\ plan|floorball\ ticket\ benefit\ for\ remote\ staff|floorball\ ticket\ benefits\ for\ remote\ staff|floorball\ ticket\ benefit\ for\ remote\ employees|floorball\ ticket\ benefits\ for\ remote\ employees|floorball\ ticket\ benefit\ for\ remote\ team|floorball\ ticket\ benefit\ for\ remote\ workers|floorball\ ticket\ benefit\ for\ remote\ team\ members|remote\ floorball\ ticket\ benefit|remote\ floorball\ ticket\ benefits|remote\ floorball\ ticket\ benefit\ program|floorball\ ticket\ benefit\ for\ hybrid\ staff|floorball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\ for\ on\-site\ staff|staff\ floorball\ ticket\ benefit|staff\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ schemes|floorball\ ticket\ benefits\ schemes|floorball\ ticket\ benefit\ of\ \$50|floorball\ ticket\ benefits\ of\ \$50|floorball\ ticket\ benefit\ of\ \$25|floorball\ ticket\ benefit\ of\ \$200|monthly\ free\ floorball\ ticket\ benefits|free\ monthly\ floorball\ ticket\ benefit\ program|with\ floorball\ ticket\ benefits|with\ the\ floorball\ ticket\ benefit|with\ the\ floorball\ ticket\ benefits|our\ floorball\ ticket\ benefit\ for\ staff|our\ floorball\ ticket\ benefits\ for\ staff|our\ floorball\ ticket\ benefit\ for\ employees|our\ floorball\ ticket\ benefit\ for\ team|your\ floorball\ ticket\ benefit\ for\ staff|floorball\ ticket\ benefits\ provided|floorball\ ticket\ benefit\ provided\ for\ staff|weekly\ floorball\ ticket\ benefit\ program|weekly\ floorball\ ticket\ benefits\ program|weekly\ floorball\ ticket\ benefit\ plan|daily\ floorball\ ticket\ benefit\ program|floorball\ ticket\ benefit\ for\ part\-timers|floorball\ ticket\ benefits\ for\ part\-timers|floorball\ ticket\ benefit\ for\ part\-time\ staff|floorball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ floorball\ ticket\ benefit|complimentary\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ for\ vendors|floorball\ ticket\ benefits\ for\ vendors|floorball\ ticket\ benefit\ onsite|floorball\ ticket\ benefits\ onsite|floorball\ ticket\ benefit\ on\-site|floorball\ ticket\ benefit\ for\ seasonal\ staff|floorball\ ticket\ benefits\ for\ seasonal\ staff|floorball\ ticket\ benefit\ for\ temporary\ staff|floorball\ ticket\ benefits\ for\ temporary\ staff|floorball\ ticket\ benefit\ for\ contract\ staff|floorball\ ticket\ benefits\ for\ contract\ staff|floorball\ ticket\ benefits\ for\ on\-site\ staff|floorball\ ticket\ benefits\ for\ on\-site\ employees|floorball\ ticket\ benefits\ for\ hybrid\ staff|floorball\ ticket\ benefits\ for\ hybrid\ employees|floorball\ ticket\ benefit\ for\ hybrid\ team|floorball\ ticket\ benefits\ for\ hybrid\ team|floorball\ ticket\ benefits\ for\ remote\ workers|floorball\ ticket\ benefit\ for\ on\-site\ team|floorball\ ticket\ benefits\ for\ on\-site\ team|floorball\ ticket\ benefit\ for\ on\-site\ workers|floorball\ ticket\ benefits\ for\ on\-site\ workers|floorball\ ticket\ benefit\ included\ for\ everyone|floorball\ ticket\ benefits\ included\ for\ everyone|floorball\ ticket\ benefit\ \(free\)|floorball\ ticket\ benefits\ \(free\)|floorball\ ticket\ benefit\ for\ seasonal\ employees|floorball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ floorball\ ticket\ benefit|temporary\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\ for\ seasonal\ workers|floorball\ ticket\ benefits\ for\ seasonal\ workers|floorball\ ticket\ benefit\ for\ contract\ workers|floorball\ ticket\ benefits\ for\ contract\ workers|floorball\ ticket\ benefit\ for\ hybrid\ workers|floorball\ ticket\ benefits\ for\ hybrid\ workers|floorball\ ticket\ benefits\ for\ all\ workers|floorball\ ticket\ benefit\ options|floorball\ ticket\ benefits\ options|floorball\ ticket\ benefit\ option|floorball\ ticket\ benefit\ for\ volunteers|floorball\ ticket\ benefits\ for\ volunteers|floorball\ ticket\ benefits\?|floorball\ ticket\ benefits:|floorball\ ticket\ benefits\.|floorball\ ticket\ benefits!|floorball\ ticket\ benefits\)|floorball\ ticket\ benefit\ included\ for\ all|employees\ floorball\ ticket\ benefit|employees\ floorball\ ticket\ benefits|a\ floorball\ ticket\ benefit\ for\ employees|a\ floorball\ ticket\ benefit\ for\ staff|the\ floorball\ ticket\ benefit\ for\ employees|the\ floorball\ ticket\ benefit\ for\ staff|floorball\ ticket\ benefit\ for\ the\ whole\ team|floorball\ ticket\ benefits\ for\ the\ whole\ team|floorball\ ticket\ benefit\ for\ everybody|floorball\ ticket\ benefits\ for\ everybody|paid\ floorball\ ticket\ benefit|paid\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ reimbursement|floorball\ ticket\ benefits\ reimbursement|floorball\ ticket\ benefit\ for\ new\ staff|floorball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ floorball\ ticket\ benefit|includes\ generous\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\ for\ new\ employees|floorball\ ticket\ benefits\ for\ new\ employees|floorball\ ticket\ benefit\ for\ all|floorball\ ticket\ benefits\ for\ all|floorball\ ticket\ benefit\ for\ the\ staff|floorball\ ticket\ benefits\ for\ the\ staff|floorball\ ticket\ benefit\ for\ the\ employees|floorball\ ticket\ benefits\ for\ the\ employees|floorball\ ticket\ benefit\ for\ people|floorball\ ticket\ benefits\ for\ people|floorball\ ticket\ benefit\ for\ the\ office|floorball\ ticket\ benefits\ for\ the\ office|offers\ floorball\ ticket\ benefit|offers\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ at\ no\ cost|floorball\ ticket\ benefits\ at\ no\ cost|floorball\ ticket\ benefit\ annually|floorball\ ticket\ benefits\ annually|floorball\ ticket\ benefit\ yearly|floorball\ ticket\ benefits\ yearly|floorball\ ticket\ benefit\ for\ staff\ members|floorball\ ticket\ benefits\ for\ staff\ members|floorball\ ticket\ benefit\ of\ \$75|floorball\ ticket\ benefit\ of\ \$150|floorball\ ticket\ benefit\ of\ \$1000|yearly\ floorball\ ticket\ benefit|yearly\ floorball\ ticket\ benefits|we\ offer\ a\ floorball\ ticket\ benefit|we\ offer\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\ applies|floorball\ ticket\ benefits\ apply|floorball\ ticket\ benefit\ eligibility|floorball\ ticket\ benefits\ eligibility|floorball\ ticket\ benefit\ for\ freelancers|floorball\ ticket\ benefits\ for\ freelancers|floorball\ ticket\ benefit\ for\ gig\ workers|floorball\ ticket\ benefit\ for\ shift\ workers|floorball\ ticket\ benefit\ for\ night\ staff|floorball\ ticket\ benefit\ for\ weekend\ staff|floorball\ ticket\ benefit\ for\ hourly\ staff|floorball\ ticket\ benefit\ for\ managers|floorball\ ticket\ benefit\ for\ directors|floorball\ ticket\ benefit\ for\ drivers|floorball\ ticket\ benefit\ for\ nurses|floorball\ ticket\ benefit\ for\ trainees|floorball\ ticket\ benefit\ for\ part\-time\ workers|floorball\ ticket\ benefits\ for\ part\-time\ workers|floorball\ ticket\ benefit\ for\ full\-time\ workers|floorball\ ticket\ benefits\ for\ full\-time\ workers|floorball\ ticket\ benefit\ for\ our\ contractors|floorball\ ticket\ benefits\ for\ our\ contractors|floorball\ ticket\ benefit\ of\ \$250|floorball\ ticket\ benefit\ of\ \$300|floorball\ ticket\ benefit\ worth\ \$100|floorball\ ticket\ benefit\ worth\ \$500|floorball\ ticket\ benefit\ up\ to\ \$100|floorball\ ticket\ benefits\ up\ to\ \$100|floorball\ ticket\ benefit\ \(monthly\)|floorball\ ticket\ benefits\ \(monthly\)|floorball\ ticket\ benefit\ \(remote\)|floorball\ ticket\ benefit\ \(for\ employees\)|floorball\ ticket\ benefit\ subsidy|floorball\ ticket\ benefit\ discount|floorball\ ticket\ benefit\ voucher|subsidized\ floorball\ ticket\ benefit|subsidized\ floorball\ ticket\ benefits|company\ floorball\ ticket\ benefit|company\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ –\ program|floorball\ ticket\ benefit\ –\ included|floorball\ ticket\ benefit!!|floorball\ ticket\ benefits!!|floorball\ ticket\ benefit!\?|floorball\ ticket\ benefit\ for\ students|floorball\ ticket\ benefits\ for\ students|floorball\ ticket\ benefit\ for\ learners|floorball\ ticket\ benefits\ for\ learners|floorball\ ticket\ benefit\ for\ pupils|floorball\ ticket\ benefit\ for\ teachers|floorball\ ticket\ benefit\ for\ parents|floorball\ ticket\ benefit\ for\ graduates|floorball\ ticket\ benefit\ for\ alumni|floorball\ ticket\ benefit\ for\ a\ student|student\ floorball\ ticket\ benefit|student\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ credit|floorball\ ticket\ benefits\ credit|floorball\ ticket\ benefit\ credits|floorball\ ticket\ benefit\ worth\ \$250|floorball\ ticket\ benefits\ worth\ \$250|floorball\ ticket\ benefit\ worth\ \$50|floorball\ ticket\ benefit\ worth\ \$200|floorball\ ticket\ benefit\ worth\ \$75|floorball\ ticket\ benefit\ worth\ \$150|floorball\ ticket\ benefit\ of\ \$500|floorball\ ticket\ benefits\ of\ \$500|floorball\ ticket\ benefit\ up\ to\ \$250|floorball\ ticket\ benefits\ up\ to\ \$250|floorball\ ticket\ benefit\ allowance|floorball\ ticket\ benefits\ allowance|floorball\ ticket\ benefit\ cashback|floorball\ ticket\ benefit\ rebate|floorball\ ticket\ benefit\ refund|floorball\ ticket\ benefit\-programs|floorball\ ticket\ benefits\-programs|floorball\ ticket\ benefit\-plans|floorball\ ticket\ benefit\-packages|floorball\ ticket\ benefit–program|floorball\ ticket\ benefit–programs|floorball\ ticket\ benefit–plan|floorball\ ticket\ benefit–plans|floorball\ ticket\ benefit–package|floorball\ ticket\ benefit–packages|floorball\ ticket\ benefits–program|floorball\ ticket\ benefits–programs|floorball\ ticket\ benefit—program|floorball\ ticket\ benefit—programs|floorball\ ticket\ benefit—plan|floorball\ ticket\ benefit—package|floorball\ ticket\ benefit\ \(staff\)|floorball\ ticket\ benefits\ \(staff\)|floorball\ ticket\ benefit\ \(employees\)|floorball\ ticket\ benefit\ \(team\)|floorball\ ticket\ benefit\ \(all\ staff\)|floorball\ ticket\ benefit\ \(everyone\)|floorball\ ticket\ benefit\ \(for\ staff\)|no\ floorball\ ticket\ benefit|no\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ policy|floorball\ ticket\ benefits\ policy|floorball\ ticket\ benefit\ policies|floorball\ ticket\ benefits–plan|floorball\ ticket\ benefits–plans|floorball\ ticket\ benefits–package|floorball\ ticket\ benefits–packages|floorball\ ticket\ benefits—program|floorball\ ticket\ benefits—programs|floorball\ ticket\ benefits—plan|floorball\ ticket\ benefits—plans|floorball\ ticket\ benefits—package|floorball\ ticket\ benefits—packages|floorball\ ticket\ benefit—plans|floorball\ ticket\ benefit—packages|floorball\ ticket\ benefit\-perk|floorball\ ticket\ benefit\-perks|floorball\ ticket\ benefits\-perk|floorball\ ticket\ benefit\-scheme|floorball\ ticket\ benefit\-schemes|floorball\ ticket\ benefit\-option|floorball\ ticket\ benefit\-options|floorball\ ticket\ benefit\-policy|floorball\ ticket\ benefit\-policies|floorball\ ticket\ benefit\-entitlement|floorball\ ticket\ benefit\-reimbursement|floorball\ ticket\ benefit\-stipend|floorball\ ticket\ benefit\-allowance|a\ floorball\ ticket\ benefit\ plan|a\ floorball\ ticket\ benefit\ plans|a\ floorball\ ticket\ benefit\ package|a\ floorball\ ticket\ benefit\ packages|a\ floorball\ ticket\ benefits\ plan|a\ floorball\ ticket\ benefits\ package|a\ floorball\ ticket\ benefit\ perk|a\ floorball\ ticket\ benefit\ scheme|a\ floorball\ ticket\ benefit\ policy|the\ floorball\ ticket\ benefit\ plan|the\ floorball\ ticket\ benefit\ package|the\ floorball\ ticket\ benefits\ plan|the\ floorball\ ticket\ benefits\ package|the\ floorball\ ticket\ benefit\ perk|the\ floorball\ ticket\ benefit\ scheme|floorball\ ticket\ benefit\ today|floorball\ ticket\ benefits\ today|floorball\ ticket\ benefit\ now|floorball\ ticket\ benefits\ now|floorball\ ticket\ benefit\ plan\ today|floorball\ ticket\ benefit\ program\ today|floorball\ ticket\ benefit\ of\ \$400|floorball\ ticket\ benefits\ of\ \$400|floorball\ ticket\ benefit\ worth\ \$400|floorball\ ticket\ benefits\ worth\ \$400|floorball\ ticket\ benefit\ up\ to\ \$400|floorball\ ticket\ benefits\ up\ to\ \$400|floorball\ ticket\ benefit\ of\ \$600|floorball\ ticket\ benefits\ of\ \$600|floorball\ ticket\ benefit\ worth\ \$600|floorball\ ticket\ benefits\ worth\ \$600|floorball\ ticket\ benefit\ up\ to\ \$600|floorball\ ticket\ benefits\ up\ to\ \$600|floorball\ ticket\ benefit\ of\ \$800|floorball\ ticket\ benefits\ of\ \$800|floorball\ ticket\ benefit\ worth\ \$800|floorball\ ticket\ benefits\ worth\ \$800|floorball\ ticket\ benefit\ up\ to\ \$800|floorball\ ticket\ benefits\ up\ to\ \$800|floorball\ ticket\ benefit\ for\ dads|floorball\ ticket\ benefits\ for\ dads|floorball\ ticket\ benefit\ for\ fathers|floorball\ ticket\ benefits\ for\ fathers|floorball\ ticket\ benefits\ for\ parents|floorball\ ticket\ benefit\ for\ crew|floorball\ ticket\ benefits\ for\ crew|floorball\ ticket\ benefit\ for\ aides|floorball\ ticket\ benefits\ for\ aides|floorball\ ticket\ benefit\ for\ temps|floorball\ ticket\ benefits\ for\ temps|floorball\ ticket\ benefit\ for\ helpers|floorball\ ticket\ benefits\ for\ helpers|floorball\ ticket\ benefit\ for\ apprentices|floorball\ ticket\ benefits\ for\ apprentices|floorball\ ticket\ benefit\ for\ applicants|floorball\ ticket\ benefits\ for\ applicants|floorball\ ticket\ benefit\ for\ candidates|floorball\ ticket\ benefits\ for\ candidates|floorball\ ticket\ benefit\ for\ executives|floorball\ ticket\ benefits\ for\ executives|floorball\ ticket\ benefit\ bonus|floorball\ ticket\ benefits\ bonus|floorball\ ticket\ benefit\ grant|floorball\ ticket\ benefits\ grant|floorball\ ticket\ benefit\ points|floorball\ ticket\ benefits\ points|floorball\ ticket\ benefit\ reward|floorball\ ticket\ benefits\ reward|floorball\ ticket\ benefit\ coverage|floorball\ ticket\ benefits\ coverage|floorball\ ticket\ benefit\ fund|floorball\ ticket\ benefits\ fund|floorball\ ticket\ benefit\ support|floorball\ ticket\ benefits\ support|additional\ floorball\ ticket\ benefit|additional\ floorball\ ticket\ benefits|extra\ floorball\ ticket\ benefit|extra\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ \$400|floorball\ ticket\ benefits\ \$400|floorball\ ticket\ benefit\ \$600|floorball\ ticket\ benefits\ \$600|floorball\ ticket\ benefit\ \$800|floorball\ ticket\ benefits\ \$800|floorball\ ticket\ benefit\ \$900|floorball\ ticket\ benefits\ \$900|floorball\ ticket\ benefit\ of\ \$900|floorball\ ticket\ benefits\ of\ \$900|floorball\ ticket\ benefit\ worth\ \$900|floorball\ ticket\ benefits\ worth\ \$900|floorball\ ticket\ benefit\ up\ to\ \$900|floorball\ ticket\ benefits\ up\ to\ \$900|floorball\ ticket\ benefit\ for\ moms|floorball\ ticket\ benefits\ for\ moms|floorball\ ticket\ benefit\ for\ mothers|floorball\ ticket\ benefits\ for\ mothers|floorball\ ticket\ benefit\ for\ kids|floorball\ ticket\ benefits\ for\ kids|floorball\ ticket\ benefit\ for\ children|floorball\ ticket\ benefits\ for\ children|floorball\ ticket\ benefit\ for\ seniors|floorball\ ticket\ benefits\ for\ seniors|floorball\ ticket\ benefit\ for\ retirees|floorball\ ticket\ benefits\ for\ retirees|floorball\ ticket\ benefit\ for\ veterans|floorball\ ticket\ benefits\ for\ veterans|floorball\ ticket\ benefit\ for\ spouses|floorball\ ticket\ benefits\ for\ spouses|floorball\ ticket\ benefit\ for\ partners|floorball\ ticket\ benefits\ for\ partners|floorball\ ticket\ benefit\ for\ families|floorball\ ticket\ benefits\ for\ families|floorball\ ticket\ benefit\ for\ dependents|floorball\ ticket\ benefits\ for\ dependents|floorball\ ticket\ benefit\ card|floorball\ ticket\ benefits\ card|floorball\ ticket\ benefit\ pass|floorball\ ticket\ benefits\ pass|floorball\ ticket\ benefit\ access|floorball\ ticket\ benefits\ access|floorball\ ticket\ benefit\ entry|floorball\ ticket\ benefits\ entry|floorball\ ticket\ benefit\ \$1000|floorball\ ticket\ benefits\ \$1000|floorball\ ticket\ benefit\ worth\ \$1000|floorball\ ticket\ benefits\ worth\ \$1000|floorball\ ticket\ benefit\ up\ to\ \$1000|floorball\ ticket\ benefits\ up\ to\ \$1000|floorball\ ticket\ benefit\ \$125|floorball\ ticket\ benefits\ \$125|floorball\ ticket\ benefit\ \$175|floorball\ ticket\ benefits\ \$175|floorball\ ticket\ benefit\ for\ grandparents|floorball\ ticket\ benefits\ for\ grandparents|floorball\ ticket\ benefit\ for\ toddlers|floorball\ ticket\ benefits\ for\ toddlers|floorball\ ticket\ benefit\ for\ infants|floorball\ ticket\ benefits\ for\ infants|floorball\ ticket\ benefit\ for\ babies|floorball\ ticket\ benefits\ for\ babies|floorball\ ticket\ benefit\ for\ teens|floorball\ ticket\ benefits\ for\ teens|floorball\ ticket\ benefit\ for\ teenagers|floorball\ ticket\ benefits\ for\ teenagers|floorball\ ticket\ benefit\ for\ adults|floorball\ ticket\ benefits\ for\ adults|floorball\ ticket\ benefit\ for\ women|floorball\ ticket\ benefits\ for\ women|floorball\ ticket\ benefit\ for\ men|floorball\ ticket\ benefits\ for\ men|floorball\ ticket\ benefit\ for\ girls|floorball\ ticket\ benefits\ for\ girls|floorball\ ticket\ benefit\ for\ boys|floorball\ ticket\ benefits\ for\ boys|floorball\ ticket\ benefit\ ticket|floorball\ ticket\ benefits\ ticket|floorball\ ticket\ benefits\ voucher|floorball\ ticket\ benefit\ membership|floorball\ ticket\ benefits\ membership|floorball\ ticket\ benefit\ subscription|floorball\ ticket\ benefits\ subscription|floorball\ ticket\ benefit\ \$1500|floorball\ ticket\ benefits\ \$1500|floorball\ ticket\ benefit\ worth\ \$1500|floorball\ ticket\ benefits\ worth\ \$1500|floorball\ ticket\ benefit\ up\ to\ \$1500|floorball\ ticket\ benefits\ up\ to\ \$1500|floorball\ ticket\ benefit\ \$225|floorball\ ticket\ benefits\ \$225|floorball\ ticket\ benefit\ \$275|floorball\ ticket\ benefits\ \$275|floorball\ ticket\ benefit\ is\ included|floorball\ ticket\ benefits\ are\ included|floorball\ ticket\ benefit\ is\ provided|floorball\ ticket\ benefits\ are\ provided|floorball\ ticket\ benefit\ \-\ included|floorball\ ticket\ benefits\ \-\ included|floorball\ ticket\ benefit\ \-\ provided|floorball\ ticket\ benefits\ \-\ provided|a\ monthly\ floorball\ ticket\ benefit|a\ monthly\ floorball\ ticket\ benefits|the\ monthly\ floorball\ ticket\ benefit|floorball\ ticket\ benefit\ per\ month|floorball\ ticket\ benefits\ per\ month|floorball\ ticket\ benefit\ per\ year|floorball\ ticket\ benefits\ per\ year|floorball\ ticket\ benefit\ \(worth\ \$100\)|floorball\ ticket\ benefits\ \(worth\ \$100\)|floorball\ ticket\ benefit\ \&\ more|floorball\ ticket\ benefits\ \&\ more|floorball\ ticket\ benefit\ from\ day\ one|floorball\ ticket\ benefits\ from\ day\ one|floorball\ ticket\ benefit\ for\ every\ employee|floorball\ ticket\ benefits\ for\ every\ employee|floorball\ ticket\ benefit\ for\ each\ employee|floorball\ ticket\ benefits\ for\ each\ employee|floorball\ ticket\ benefit\ for\ every\ worker|floorball\ ticket\ benefits\ for\ every\ worker|floorball\ ticket\ benefit\ for\ each\ worker|floorball\ ticket\ benefits\ for\ each\ worker|floorball\ ticket\ benefit\ for\ employee|floorball\ ticket\ benefits\ for\ employee|floorball\ ticket\ benefit\ for\ worker|floorball\ ticket\ benefits\ for\ worker|floorball\ ticket\ benefit\ for\ all\ the\ staff|floorball\ ticket\ benefits\ for\ all\ the\ staff|floorball\ ticket\ benefit\ for\ all\ the\ employees|floorball\ ticket\ benefits\ for\ all\ the\ employees|floorball\ ticket\ benefit\ perks|floorball\ ticket\ benefits\ perks|floorball\ ticket\ benefit\ weekly|floorball\ ticket\ benefits\ weekly|floorball\ ticket\ benefit\ \$700|floorball\ ticket\ benefits\ \$700|floorball\ ticket\ benefit\ \$500|floorball\ ticket\ benefits\ \$500|floorball\ ticket\ benefit\ worth\ \$950|floorball\ ticket\ benefits\ worth\ \$950|floorball\ ticket\ benefit\ worth\ \$700|floorball\ ticket\ benefits\ worth\ \$700|floorball\ ticket\ benefit\ up\ to\ \$700|floorball\ ticket\ benefits\ up\ to\ \$700|floorball\ ticket\ benefit\ for\ sons|floorball\ ticket\ benefits\ for\ sons|floorball\ ticket\ benefit\ for\ daughters|floorball\ ticket\ benefits\ for\ daughters|floorball\ ticket\ benefit\ for\ siblings|floorball\ ticket\ benefits\ for\ siblings|floorball\ ticket\ benefit\ for\ brothers|floorball\ ticket\ benefits\ for\ brothers|floorball\ ticket\ benefit\ for\ sisters|floorball\ ticket\ benefits\ for\ sisters|floorball\ ticket\ benefit\ for\ husbands|floorball\ ticket\ benefits\ for\ husbands|floorball\ ticket\ benefit\ for\ wives|floorball\ ticket\ benefits\ for\ wives|floorball\ ticket\ benefit\ for\ grandchildren|floorball\ ticket\ benefits\ for\ grandchildren|floorball\ ticket\ benefit\ for\ nieces|floorball\ ticket\ benefits\ for\ nieces|floorball\ ticket\ benefit\ for\ nephews|floorball\ ticket\ benefits\ for\ nephews|floorball\ ticket\ benefit\ for\ uncles|floorball\ ticket\ benefits\ for\ uncles|floorball\ ticket\ benefit\ for\ aunts|floorball\ ticket\ benefits\ for\ aunts|floorball\ ticket\ benefit\ for\ cousins|floorball\ ticket\ benefits\ for\ cousins|floorball\ ticket\ benefit\ wallet|floorball\ ticket\ benefits\ wallet|floorball\ ticket\ benefit\ gift|floorball\ ticket\ benefits\ gift|floorball\ ticket\ benefit\ coupon|floorball\ ticket\ benefits\ coupon|floorball\ ticket\ benefit\ deal|floorball\ ticket\ benefits\ deal|floorball\ ticket\ benefit\ credit\ card|floorball\ ticket\ benefits\ credit\ card|floorball\ ticket\ benefit\ gift\ card|floorball\ ticket\ benefits\ gift\ card|floorball\ ticket\ benefit\ \$2000|floorball\ ticket\ benefits\ \$2000|floorball\ ticket\ benefit\ worth\ \$2000|floorball\ ticket\ benefits\ worth\ \$2000|floorball\ ticket\ benefit\ up\ to\ \$2000|floorball\ ticket\ benefits\ up\ to\ \$2000|floorball\ ticket\ benefit\ \$325|floorball\ ticket\ benefits\ \$325|floorball\ ticket\ benefit\ \$375|floorball\ ticket\ benefits\ \$375|floorball\ ticket\ benefit…|floorball\ ticket\ benefits…|floorball\ ticket\ benefit\ …|floorball\ ticket\ benefits\ …|floorball\ ticket\ benefit\-|floorball\ ticket\ benefits\-|floorball\ ticket\ benefit\ \-|floorball\ ticket\ benefits\ \-|floorball\ ticket\ benefit–|floorball\ ticket\ benefits–|floorball\ ticket\ benefit—|floorball\ ticket\ benefits—|floorball\ ticket\ benefit\ wallet\ for\ employees|floorball\ ticket\ benefits\ wallet\ for\ employees|floorball\ ticket\ benefit\ wallet\ for\ staff|floorball\ ticket\ benefits\ wallet\ for\ staff|floorball\ ticket\ benefit\ for\ in\-laws|floorball\ ticket\ benefits\ for\ in\-laws|floorball\ ticket\ benefit\ for\ stepchildren|floorball\ ticket\ benefits\ for\ stepchildren|floorball\ ticket\ benefit\ for\ stepkids|floorball\ ticket\ benefits\ for\ stepkids|floorball\ ticket\ benefit\ for\ foster\ children|floorball\ ticket\ benefits\ for\ foster\ children|floorball\ ticket\ benefit\ for\ adopted\ children|floorball\ ticket\ benefits\ for\ adopted\ children|floorball\ ticket\ benefit\ for\ godchildren|floorball\ ticket\ benefits\ for\ godchildren|floorball\ ticket\ benefit\ for\ grandsons|floorball\ ticket\ benefits\ for\ grandsons|floorball\ ticket\ benefit\ for\ granddaughters|floorball\ ticket\ benefits\ for\ granddaughters|floorball\ ticket\ benefit\ for\ great\-grandchildren|floorball\ ticket\ benefits\ for\ great\-grandchildren|floorball\ ticket\ benefit\ for\ parents\-in\-law|floorball\ ticket\ benefits\ for\ parents\-in\-law|floorball\ ticket\ benefit\ for\ mothers\-in\-law|floorball\ ticket\ benefits\ for\ mothers\-in\-law|floorball\ ticket\ benefit\ for\ fathers\-in\-law|floorball\ ticket\ benefits\ for\ fathers\-in\-law|floorball\ ticket\ benefit\ for\ sisters\-in\-law|floorball\ ticket\ benefits\ for\ sisters\-in\-law|floorball\ ticket\ benefit\ for\ brothers\-in\-law|floorball\ ticket\ benefits\ for\ brothers\-in\-law|floorball\ ticket\ benefit\ check|floorball\ ticket\ benefits\ check|floorball\ ticket\ benefit\ payout|floorball\ ticket\ benefits\ payout|floorball\ ticket\ benefit\ app|floorball\ ticket\ benefits\ app|floorball\ ticket\ benefit\ portal|floorball\ ticket\ benefits\ portal|floorball\ ticket\ benefit\ account|floorball\ ticket\ benefits\ account|floorball\ ticket\ benefit\ balance|floorball\ ticket\ benefits\ balance|floorball\ ticket\ benefit\ \$2500|floorball\ ticket\ benefits\ \$2500|floorball\ ticket\ benefit\ worth\ \$2500|floorball\ ticket\ benefits\ worth\ \$2500|floorball\ ticket\ benefit\ up\ to\ \$2500|floorball\ ticket\ benefits\ up\ to\ \$2500|floorball\ ticket\ benefit\ \$100|floorball\ ticket\ benefits\ \$100|floorball\ ticket\ benefit\ \$425|floorball\ ticket\ benefits\ \$425|floorball\ ticket\ benefit\ \$475|floorball\ ticket\ benefits\ \$475|floorball\ ticket\ benefit\ each\ month|floorball\ ticket\ benefits\ each\ month|floorball\ ticket\ benefit\ every\ month|floorball\ ticket\ benefits\ every\ month|floorball\ ticket\ benefit\ each\ year|floorball\ ticket\ benefits\ each\ year|floorball\ ticket\ benefit\ every\ year|floorball\ ticket\ benefits\ every\ year|floorball\ ticket\ benefit\ each\ week|floorball\ ticket\ benefits\ each\ week|floorball\ ticket\ benefit\ every\ week|floorball\ ticket\ benefits\ every\ week|floorball\ ticket\ benefit\ each\ day|floorball\ ticket\ benefits\ each\ day|floorball\ ticket\ benefit\ every\ day|floorball\ ticket\ benefits\ every\ day|floorball\ ticket\ benefit\ per\ week|floorball\ ticket\ benefits\ per\ week|floorball\ ticket\ benefit\ per\ day|floorball\ ticket\ benefits\ per\ day|floorball\ ticket\ benefit;|floorball\ ticket\ benefits;|floorball\ ticket\ benefit,|floorball\ ticket\ benefits,|floorball\ ticket\ benefit\ check\ for\ employees|floorball\ ticket\ benefits\ check\ for\ employees|floorball\ ticket\ benefit\ account\ for\ staff|floorball\ ticket\ benefits\ account\ for\ staff|free\ floorball\ ticket\ benefits\ for\ all\ staff|free\ floorball\ ticket\ benefit\ for\ all\ employees|free\ floorball\ ticket\ benefits\ for\ all\ employees|free\ floorball\ ticket\ benefits\ for\ team|free\ floorball\ ticket\ benefit\ for\ volunteers|free\ floorball\ ticket\ benefits\ for\ volunteers|free\ floorball\ ticket\ benefit\ for\ workers|free\ floorball\ ticket\ benefits\ for\ workers|free\ floorball\ ticket\ benefit\ for\ everyone|free\ floorball\ ticket\ benefits\ for\ everyone|free\ floorball\ ticket\ benefit\ for\ team\ members|free\ floorball\ ticket\ benefits\ for\ team\ members|free\ floorball\ ticket\ benefit\ for\ colleagues|free\ floorball\ ticket\ benefits\ for\ colleagues|includes\ floorball\ ticket\ benefit\ for\ staff|includes\ floorball\ ticket\ benefits\ for\ staff|includes\ floorball\ ticket\ benefit\ for\ employees|includes\ floorball\ ticket\ benefits\ for\ employees|includes\ floorball\ ticket\ benefit\ for\ all\ staff|includes\ floorball\ ticket\ benefits\ for\ all\ staff|includes\ floorball\ ticket\ benefit\ for\ all\ employees|includes\ floorball\ ticket\ benefits\ for\ all\ employees|includes\ floorball\ ticket\ benefit\ for\ team|includes\ floorball\ ticket\ benefits\ for\ team|includes\ floorball\ ticket\ benefit\ for\ volunteers|includes\ floorball\ ticket\ benefits\ for\ volunteers|includes\ floorball\ ticket\ benefit\ for\ workers|includes\ floorball\ ticket\ benefits\ for\ workers|includes\ floorball\ ticket\ benefit\ for\ everyone|includes\ floorball\ ticket\ benefits\ for\ everyone|includes\ floorball\ ticket\ benefit\ for\ team\ members|includes\ floorball\ ticket\ benefits\ for\ team\ members|includes\ floorball\ ticket\ benefit\ for\ colleagues|includes\ floorball\ ticket\ benefits\ for\ colleagues|with\ floorball\ ticket\ benefit\ for\ staff|with\ floorball\ ticket\ benefits\ for\ staff|with\ floorball\ ticket\ benefit\ for\ employees|with\ floorball\ ticket\ benefits\ for\ employees|with\ floorball\ ticket\ benefit\ for\ all\ staff|with\ floorball\ ticket\ benefits\ for\ all\ staff|with\ floorball\ ticket\ benefit\ for\ all\ employees|with\ floorball\ ticket\ benefits\ for\ all\ employees|with\ floorball\ ticket\ benefit\ for\ team|with\ floorball\ ticket\ benefits\ for\ team|with\ floorball\ ticket\ benefit\ for\ volunteers|with\ floorball\ ticket\ benefits\ for\ volunteers|with\ floorball\ ticket\ benefit\ for\ workers|with\ floorball\ ticket\ benefits\ for\ workers|with\ floorball\ ticket\ benefit\ for\ everyone|with\ floorball\ ticket\ benefits\ for\ everyone|with\ floorball\ ticket\ benefit\ for\ team\ members|with\ floorball\ ticket\ benefits\ for\ team\ members|with\ floorball\ ticket\ benefit\ for\ colleagues|with\ floorball\ ticket\ benefits\ for\ colleagues|our\ floorball\ ticket\ benefits\ for\ employees|our\ floorball\ ticket\ benefit\ for\ all\ staff|our\ floorball\ ticket\ benefits\ for\ all\ staff|our\ floorball\ ticket\ benefit\ for\ all\ employees|our\ floorball\ ticket\ benefits\ for\ all\ employees|our\ floorball\ ticket\ benefits\ for\ team|our\ floorball\ ticket\ benefit\ for\ volunteers|our\ floorball\ ticket\ benefits\ for\ volunteers|our\ floorball\ ticket\ benefit\ for\ workers|our\ floorball\ ticket\ benefits\ for\ workers|our\ floorball\ ticket\ benefit\ for\ everyone|our\ floorball\ ticket\ benefits\ for\ everyone|our\ floorball\ ticket\ benefit\ for\ team\ members|our\ floorball\ ticket\ benefits\ for\ team\ members|our\ floorball\ ticket\ benefit\ for\ colleagues|our\ floorball\ ticket\ benefits\ for\ colleagues|your\ floorball\ ticket\ benefits\ for\ staff|your\ floorball\ ticket\ benefit\ for\ employees|your\ floorball\ ticket\ benefits\ for\ employees|your\ floorball\ ticket\ benefit\ for\ all\ staff|your\ floorball\ ticket\ benefits\ for\ all\ staff|your\ floorball\ ticket\ benefit\ for\ all\ employees|your\ floorball\ ticket\ benefits\ for\ all\ employees|your\ floorball\ ticket\ benefit\ for\ team|your\ floorball\ ticket\ benefits\ for\ team|your\ floorball\ ticket\ benefit\ for\ volunteers|your\ floorball\ ticket\ benefits\ for\ volunteers|your\ floorball\ ticket\ benefit\ for\ workers|your\ floorball\ ticket\ benefits\ for\ workers|your\ floorball\ ticket\ benefit\ for\ everyone|your\ floorball\ ticket\ benefits\ for\ everyone|your\ floorball\ ticket\ benefit\ for\ team\ members|your\ floorball\ ticket\ benefits\ for\ team\ members|your\ floorball\ ticket\ benefit\ for\ colleagues|your\ floorball\ ticket\ benefits\ for\ colleagues|floorball\ ticket\ benefit\ for\ widows|floorball\ ticket\ benefits\ for\ widows|floorball\ ticket\ benefit\ for\ widowers|floorball\ ticket\ benefits\ for\ widowers|floorball\ ticket\ benefit\ for\ orphans|floorball\ ticket\ benefits\ for\ orphans|floorball\ ticket\ benefit\ for\ foster\ parents|floorball\ ticket\ benefits\ for\ foster\ parents|floorball\ ticket\ benefit\ for\ single\ parents|floorball\ ticket\ benefits\ for\ single\ parents|floorball\ ticket\ benefit\ for\ new\ parents|floorball\ ticket\ benefits\ for\ new\ parents|floorball\ ticket\ benefit\ for\ expecting\ mothers|floorball\ ticket\ benefits\ for\ expecting\ mothers|floorball\ ticket\ benefit\ for\ pregnant\ women|floorball\ ticket\ benefits\ for\ pregnant\ women|floorball\ ticket\ benefit\ helpline|floorball\ ticket\ benefits\ helpline|floorball\ ticket\ benefit\ hotline|floorball\ ticket\ benefits\ hotline|floorball\ ticket\ benefit\ center|floorball\ ticket\ benefits\ center|floorball\ ticket\ benefit\ centre|floorball\ ticket\ benefits\ centre|floorball\ ticket\ benefit\ office|floorball\ ticket\ benefits\ office|floorball\ ticket\ benefit\ desk|floorball\ ticket\ benefits\ desk|floorball\ ticket\ benefit\ line|floorball\ ticket\ benefits\ line|floorball\ ticket\ benefit\ \$3000|floorball\ ticket\ benefits\ \$3000|floorball\ ticket\ benefit\ worth\ \$3000|floorball\ ticket\ benefits\ worth\ \$3000|floorball\ ticket\ benefit\ up\ to\ \$3000|floorball\ ticket\ benefits\ up\ to\ \$3000|floorball\ ticket\ benefit\ \$525|floorball\ ticket\ benefits\ \$525|floorball\ ticket\ benefit\ \$575|floorball\ ticket\ benefits\ \$575|floorball\ ticket\ benefit\ twice\ a\ month|floorball\ ticket\ benefits\ twice\ a\ month|floorball\ ticket\ benefit\ twice\ a\ year|floorball\ ticket\ benefits\ twice\ a\ year|floorball\ ticket\ benefit\ once\ a\ month|floorball\ ticket\ benefits\ once\ a\ month|floorball\ ticket\ benefit\ once\ a\ year|floorball\ ticket\ benefits\ once\ a\ year|floorball\ ticket\ benefit\.\.|floorball\ ticket\ benefits\.\.|free\ floorball\-ticket\ benefit|free\ floorball\-ticket\ benefits|includes\ floorball\-ticket\ benefit|includes\ floorball\-ticket\ benefits|with\ floorball\-ticket\ benefit|with\ floorball\-ticket\ benefits|our\ floorball\-ticket\ benefit|our\ floorball\-ticket\ benefits|your\ floorball\-ticket\ benefit|your\ floorball\-ticket\ benefits|a\ floorball\-ticket\ benefits|the\ floorball\-ticket\ benefit|monthly\ floorball\-ticket\ benefit|monthly\ floorball\-ticket\ benefits|annual\ floorball\-ticket\ benefit|annual\ floorball\-ticket\ benefits|generous\ floorball\-ticket\ benefit|generous\ floorball\-ticket\ benefits|paid\ floorball\-ticket\ benefit|paid\ floorball\-ticket\ benefits|floorball\-ticket\ benefits\ for\ employees|floorball\-ticket\ benefits\ for\ all\ staff|floorball\-ticket\ benefits\ for\ all\ employees|floorball\-ticket\ benefits\ for\ team|floorball\-ticket\ benefit\ for\ volunteers|floorball\-ticket\ benefits\ for\ volunteers|floorball\-ticket\ benefit\ for\ workers|floorball\-ticket\ benefits\ for\ workers|floorball\-ticket\ benefit\ for\ everyone|floorball\-ticket\ benefits\ for\ everyone|floorball\-ticket\ benefit\ for\ team\ members|floorball\-ticket\ benefits\ for\ team\ members|floorball\-ticket\ benefit\ for\ colleagues|floorball\-ticket\ benefits\ for\ colleagues|floorball\-ticket\ benefit\ for\ contractors|floorball\-ticket\ benefits\ for\ contractors|floorball\-ticket\ benefit\ for\ interns|floorball\-ticket\ benefits\ for\ interns|floorball\-ticket\ benefit\ package|floorball\-ticket\ benefits\ package|floorball\-ticket\ benefit\ scheme|floorball\-ticket\ benefits\ scheme|floorball\-ticket\ benefit\ policy|floorball\-ticket\ benefits\ policy|floorball\-ticket\ benefit\ perk|floorball\-ticket\ benefits\ perk|floorball\-ticket\ benefit\ options|floorball\-ticket\ benefits\ options|floorball\ ticket\ benefit\ \$3500|floorball\ ticket\ benefits\ \$3500|floorball\ ticket\ benefit\ worth\ \$3500|floorball\ ticket\ benefits\ worth\ \$3500|floorball\ ticket\ benefit\ up\ to\ \$3500|floorball\ ticket\ benefits\ up\ to\ \$3500|floorball\ ticket\ benefit\ \$625|floorball\ ticket\ benefits\ \$625|floorball\ ticket\ benefit\ \$675|floorball\ ticket\ benefits\ \$675|floorball\ ticket\ benefit\ for\ stepparents|floorball\ ticket\ benefits\ for\ stepparents|floorball\ ticket\ benefit\ for\ stepmothers|floorball\ ticket\ benefits\ for\ stepmothers|floorball\ ticket\ benefit\ for\ stepfathers|floorball\ ticket\ benefits\ for\ stepfathers|floorball\ ticket\ benefit\ for\ godparents|floorball\ ticket\ benefits\ for\ godparents|floorball\ ticket\ benefit\ for\ godmothers|floorball\ ticket\ benefits\ for\ godmothers|floorball\ ticket\ benefit\ for\ godfathers|floorball\ ticket\ benefits\ for\ godfathers|floorball\ ticket\ benefit\ for\ boyfriends|floorball\ ticket\ benefits\ for\ boyfriends|floorball\ ticket\ benefit\ for\ girlfriends|floorball\ ticket\ benefits\ for\ girlfriends|floorball\ ticket\ benefit\ marketplace|floorball\ ticket\ benefits\ marketplace|floorball\ ticket\ benefit\ store|floorball\ ticket\ benefits\ store|floorball\ ticket\ benefit\ shop|floorball\ ticket\ benefits\ shop|floorball\ ticket\ benefit\ catalog|floorball\ ticket\ benefits\ catalog|floorball\ ticket\ benefit\ catalogue|floorball\ ticket\ benefits\ catalogue|floorball\ ticket\ benefit\ directory|floorball\ ticket\ benefits\ directory|floorball\ ticket\ benefit\ guide|floorball\ ticket\ benefits\ guide|floorball\ ticket\ benefit\ handbook|floorball\ ticket\ benefits\ handbook|floorball\ ticket\ benefit\ every\ other\ month|floorball\ ticket\ benefits\ every\ other\ month|floorball\ ticket\ benefit\ every\ other\ year|floorball\ ticket\ benefits\ every\ other\ year|floorball\ ticket\ benefit\ every\ other\ week|floorball\ ticket\ benefits\ every\ other\ week|floorball\ ticket\ benefit\ twice\ weekly|floorball\ ticket\ benefits\ twice\ weekly|floorball\ ticket\ benefit\ twice\ monthly|floorball\ ticket\ benefits\ twice\ monthly|floorball\ ticket\ benefit\ twice\ yearly|floorball\ ticket\ benefits\ twice\ yearly|floorball\ ticket\ benefit\ once\ weekly|floorball\ ticket\ benefits\ once\ weekly|floorball\ ticket\ benefits\.\.\.|"floorball\ ticket\ benefit"|"floorball\ ticket\ benefits"|'floorball\ ticket\ benefit'|'floorball\ ticket\ benefits'|“floorball\ ticket\ benefit”|“floorball\ ticket\ benefits”|‘floorball\ ticket\ benefit’|‘floorball\ ticket\ benefits’|\[floorball\ ticket\ benefit\]|\[floorball\ ticket\ benefits\]|\{floorball\ ticket\ benefit\}|\{floorball\ ticket\ benefits\}|«floorball\ ticket\ benefit»|«floorball\ ticket\ benefits»|\(floorball\ ticket\ benefit|\(floorball\ ticket\ benefits|\[floorball\ ticket\ benefit|\[floorball\ ticket\ benefits|floorball​\ ticket\ benefit|floorball​\ ticket\ benefits|floorball\ ticket\ bene​fit|floorball\ ticket\ bene​fits|floorball‌\ ticket\ benefit|floorball‌\ ticket\ benefits|floorball\ ticket\ bene‌fit|floorball\ ticket\ bene‌fits|floorball‍\ ticket\ benefit|floorball‍\ ticket\ benefits|floorball\ ticket\ bene‍fit|floorball\ ticket\ bene‍fits|floorball­\ ticket\ benefit|floorball­\ ticket\ benefits|floorball\ ticket\ bene­fit|floorball\ ticket\ bene­fits|floorball⁠\ ticket\ benefit|floorball⁠\ ticket\ benefits|floorball\ ticket\ bene⁠fit|floorball\ ticket\ bene⁠fits|floorball﻿\ ticket\ benefit|floorball﻿\ ticket\ benefits|floorball\ ticket\ bene﻿fit|floorball\ ticket\ bene﻿fits|floorball\ ticket\ benefit\ \&\ perks|floorball\ ticket\ benefits\ \&\ perks|floorball\ ticket\ benefit\ \+\ perks|floorball\ ticket\ benefits\ \+\ perks|floorball\ ticket\ benefit\ \&\ benefits|floorball\ ticket\ benefits\ \&\ benefits|floorball\ ticket\ benefit\ \+\ benefits|floorball\ ticket\ benefits\ \+\ benefits|floorball\ ticket\ benefit\ \&\ extras|floorball\ ticket\ benefits\ \&\ extras|floorball\ ticket\ benefit\ \+\ extras|floorball\ ticket\ benefits\ \+\ extras|plus\ floorball\ ticket\ benefit|plus\ floorball\ ticket\ benefits|plus\ floorball\ ticket\ benefit\ program|plus\ floorball\ ticket\ benefits\ program|also\ floorball\ ticket\ benefit|also\ floorball\ ticket\ benefits|also\ floorball\ ticket\ benefit\ program|also\ floorball\ ticket\ benefits\ program|our\ floorball\ ticket\ benefit\ scheme|our\ floorball\ ticket\ benefits\ scheme|our\ floorball\ ticket\ benefit\ perk|our\ floorball\ ticket\ benefits\ perk|your\ floorball\ ticket\ benefits\ program|your\ floorball\ ticket\ benefits\ plan|your\ floorball\ ticket\ benefit\ package|your\ floorball\ ticket\ benefits\ package|your\ floorball\ ticket\ benefit\ scheme|your\ floorball\ ticket\ benefits\ scheme|your\ floorball\ ticket\ benefit\ perk|your\ floorball\ ticket\ benefits\ perk|the\ floorball\ ticket\ benefits\ program|the\ floorball\ ticket\ benefits\ scheme|the\ floorball\ ticket\ benefits\ perk|a\ floorball\ ticket\ benefits\ scheme|a\ floorball\ ticket\ benefits\ perk|free\ floorball\ ticket\ benefit\ package|free\ floorball\ ticket\ benefits\ package|free\ floorball\ ticket\ benefit\ scheme|free\ floorball\ ticket\ benefits\ scheme|free\ floorball\ ticket\ benefit\ perk|free\ floorball\ ticket\ benefits\ perk|staff\ floorball\ ticket\ benefits\ program|staff\ floorball\ ticket\ benefit\ plan|staff\ floorball\ ticket\ benefits\ plan|staff\ floorball\ ticket\ benefit\ package|staff\ floorball\ ticket\ benefits\ package|staff\ floorball\ ticket\ benefit\ scheme|staff\ floorball\ ticket\ benefits\ scheme|staff\ floorball\ ticket\ benefit\ perk|staff\ floorball\ ticket\ benefits\ perk|employee\ floorball\ ticket\ benefits\ plan|employee\ floorball\ ticket\ benefit\ package|employee\ floorball\ ticket\ benefits\ package|employee\ floorball\ ticket\ benefit\ scheme|employee\ floorball\ ticket\ benefits\ scheme|employee\ floorball\ ticket\ benefit\ perk|employee\ floorball\ ticket\ benefits\ perk|monthly\ floorball\ ticket\ benefit\ scheme|monthly\ floorball\ ticket\ benefits\ scheme|monthly\ floorball\ ticket\ benefit\ perk|monthly\ floorball\ ticket\ benefits\ perk|annual\ floorball\ ticket\ benefits\ program|annual\ floorball\ ticket\ benefits\ plan|annual\ floorball\ ticket\ benefits\ package|annual\ floorball\ ticket\ benefit\ scheme|annual\ floorball\ ticket\ benefits\ scheme|annual\ floorball\ ticket\ benefit\ perk|annual\ floorball\ ticket\ benefits\ perk|generous\ floorball\ ticket\ benefits\ plan|generous\ floorball\ ticket\ benefits\ package|generous\ floorball\ ticket\ benefit\ scheme|generous\ floorball\ ticket\ benefits\ scheme|generous\ floorball\ ticket\ benefit\ perk|generous\ floorball\ ticket\ benefits\ perk|paid\ floorball\ ticket\ benefit\ program|paid\ floorball\ ticket\ benefits\ program|paid\ floorball\ ticket\ benefit\ plan|paid\ floorball\ ticket\ benefits\ plan|paid\ floorball\ ticket\ benefit\ package|paid\ floorball\ ticket\ benefits\ package|paid\ floorball\ ticket\ benefit\ scheme|paid\ floorball\ ticket\ benefits\ scheme|paid\ floorball\ ticket\ benefit\ perk|paid\ floorball\ ticket\ benefits\ perk|includes\ floorball\ ticket\ benefit\ program|includes\ floorball\ ticket\ benefits\ program|includes\ floorball\ ticket\ benefit\ plan|includes\ floorball\ ticket\ benefits\ plan|includes\ floorball\ ticket\ benefit\ package|includes\ floorball\ ticket\ benefits\ package|includes\ floorball\ ticket\ benefit\ scheme|includes\ floorball\ ticket\ benefits\ scheme|includes\ floorball\ ticket\ benefit\ perk|includes\ floorball\ ticket\ benefits\ perk|with\ floorball\ ticket\ benefit\ program|with\ floorball\ ticket\ benefits\ program|with\ floorball\ ticket\ benefit\ plan|with\ floorball\ ticket\ benefits\ plan|with\ floorball\ ticket\ benefit\ package|with\ floorball\ ticket\ benefits\ package|with\ floorball\ ticket\ benefit\ scheme|with\ floorball\ ticket\ benefits\ scheme|with\ floorball\ ticket\ benefit\ perk|with\ floorball\ ticket\ benefits\ perk|floorball\ ticket\ benefit\ for\ fiances|floorball\ ticket\ benefits\ for\ fiances|floorball\ ticket\ benefit\ for\ fiancees|floorball\ ticket\ benefits\ for\ fiancees|floorball\ ticket\ benefit\ for\ roommates|floorball\ ticket\ benefits\ for\ roommates|floorball\ ticket\ benefit\ for\ housemates|floorball\ ticket\ benefits\ for\ housemates|floorball\ ticket\ benefit\ for\ neighbors|floorball\ ticket\ benefits\ for\ neighbors|floorball\ ticket\ benefit\ for\ neighbours|floorball\ ticket\ benefits\ for\ neighbours|floorball\ ticket\ benefit\ for\ guests|floorball\ ticket\ benefits\ for\ guests|floorball\ ticket\ benefit\ for\ visitors|floorball\ ticket\ benefits\ for\ visitors|floorball\ ticket\ benefit\ lounge|floorball\ ticket\ benefits\ lounge|floorball\ ticket\ benefit\ room|floorball\ ticket\ benefits\ room|floorball\ ticket\ benefit\ space|floorball\ ticket\ benefits\ space|floorball\ ticket\ benefit\ area|floorball\ ticket\ benefits\ area|floorball\ ticket\ benefit\ zone|floorball\ ticket\ benefits\ zone|floorball\ ticket\ benefit\ corner|floorball\ ticket\ benefits\ corner|floorball\ ticket\ benefit\ hub|floorball\ ticket\ benefits\ hub|floorball\ ticket\ benefit\ club|floorball\ ticket\ benefits\ club|floorball\ ticket\ benefit\ \$4000|floorball\ ticket\ benefits\ \$4000|floorball\ ticket\ benefit\ worth\ \$4000|floorball\ ticket\ benefits\ worth\ \$4000|floorball\ ticket\ benefit\ up\ to\ \$4000|floorball\ ticket\ benefits\ up\ to\ \$4000|floorball\ ticket\ benefit\ \$725|floorball\ ticket\ benefits\ \$725|floorball\ ticket\ benefit\ \$775|floorball\ ticket\ benefits\ \$775|floorball\ ticket\ benefit\ every\ fortnight|floorball\ ticket\ benefits\ every\ fortnight|floorball\ ticket\ benefit\ fortnightly|floorball\ ticket\ benefits\ fortnightly|floorball\ ticket\ benefit\ biweekly|floorball\ ticket\ benefits\ biweekly|floorball\ ticket\ benefit\ every\ two\ weeks|floorball\ ticket\ benefits\ every\ two\ weeks|floorball\ ticket\ benefit\ every\ two\ months|floorball\ ticket\ benefits\ every\ two\ months|floorball\ ticket\ benefit\~|floorball\ ticket\ benefits\~|floorball\ ticket\ benefit\*|floorball\ ticket\ benefits\*|floorball\ ticket\ benefit\ for\ landlords|floorball\ ticket\ benefits\ for\ landlords|floorball\ ticket\ benefit\ for\ landladies|floorball\ ticket\ benefits\ for\ landladies|floorball\ ticket\ benefit\ for\ tenants|floorball\ ticket\ benefits\ for\ tenants|floorball\ ticket\ benefit\ for\ renters|floorball\ ticket\ benefits\ for\ renters|floorball\ ticket\ benefit\ for\ homeowners|floorball\ ticket\ benefits\ for\ homeowners|floorball\ ticket\ benefit\ for\ residents|floorball\ ticket\ benefits\ for\ residents|floorball\ ticket\ benefit\ for\ occupants|floorball\ ticket\ benefits\ for\ occupants|floorball\ ticket\ benefit\ for\ dwellers|floorball\ ticket\ benefits\ for\ dwellers|floorball\ ticket\ benefit\ for\ lodgers|floorball\ ticket\ benefits\ for\ lodgers|floorball\ ticket\ benefit\ for\ boarders|floorball\ ticket\ benefits\ for\ boarders|floorball\ ticket\ benefit\ arena|floorball\ ticket\ benefits\ arena|floorball\ ticket\ benefit\ stadium|floorball\ ticket\ benefits\ stadium|floorball\ ticket\ benefit\ venue|floorball\ ticket\ benefits\ venue|floorball\ ticket\ benefit\ campus|floorball\ ticket\ benefits\ campus|floorball\ ticket\ benefit\ facility|floorball\ ticket\ benefits\ facility|floorball\ ticket\ benefit\ complex|floorball\ ticket\ benefits\ complex|floorball\ ticket\ benefit\ pavilion|floorball\ ticket\ benefits\ pavilion|floorball\ ticket\ benefit\ terrace|floorball\ ticket\ benefits\ terrace|floorball\ ticket\ benefit\ balcony|floorball\ ticket\ benefits\ balcony|floorball\ ticket\ benefit\ deck|floorball\ ticket\ benefits\ deck|floorball\ ticket\ benefit\ patio|floorball\ ticket\ benefits\ patio|floorball\ ticket\ benefit\ \$4500|floorball\ ticket\ benefits\ \$4500|floorball\ ticket\ benefit\ worth\ \$4500|floorball\ ticket\ benefits\ worth\ \$4500|floorball\ ticket\ benefit\ up\ to\ \$4500|floorball\ ticket\ benefits\ up\ to\ \$4500|floorball\ ticket\ benefit\ \$825|floorball\ ticket\ benefits\ \$825|floorball\ ticket\ benefit\ \$875|floorball\ ticket\ benefits\ \$875|floorball\ ticket\ benefit\ each\ quarter|floorball\ ticket\ benefits\ each\ quarter|floorball\ ticket\ benefit\ per\ quarter|floorball\ ticket\ benefits\ per\ quarter|floorball\ ticket\ benefit\ every\ semester|floorball\ ticket\ benefits\ every\ semester|floorball\ ticket\ benefit\ each\ semester|floorball\ ticket\ benefits\ each\ semester|floorball\ ticket\ benefit\ per\ semester|floorball\ ticket\ benefits\ per\ semester|floorball\ ticket\ benefit\ every\ trimester|floorball\ ticket\ benefits\ every\ trimester|floorball\ ticket\ benefit\^|floorball\ ticket\ benefits\^|floorball\ ticket\ benefit\#|floorball\ ticket\ benefits\#|floorball\ ticket\ benefit@|floorball\ ticket\ benefits@|•floorball\ ticket\ benefit|•floorball\ ticket\ benefits|\*\ floorball\ ticket\ benefit|\*\ floorball\ ticket\ benefits|>\ floorball\ ticket\ benefit|>\ floorball\ ticket\ benefits|—\ floorball\ ticket\ benefit|—\ floorball\ ticket\ benefits|–\ floorball\ ticket\ benefit|–\ floorball\ ticket\ benefits|enjoy\ floorball\ ticket\ benefit|enjoy\ floorball\ ticket\ benefits|enjoy\ floorball\ ticket\ benefit\ program|enjoy\ floorball\ ticket\ benefits\ program|get\ floorball\ ticket\ benefit|get\ floorball\ ticket\ benefits|get\ floorball\ ticket\ benefit\ program|get\ floorball\ ticket\ benefits\ program|receive\ floorball\ ticket\ benefit|receive\ floorball\ ticket\ benefits|receive\ floorball\ ticket\ benefit\ program|receive\ floorball\ ticket\ benefits\ program|offering\ floorball\ ticket\ benefit|offering\ floorball\ ticket\ benefits|offering\ floorball\ ticket\ benefit\ program|offering\ floorball\ ticket\ benefits\ program|providing\ floorball\ ticket\ benefit|providing\ floorball\ ticket\ benefits|providing\ floorball\ ticket\ benefit\ program|providing\ floorball\ ticket\ benefits\ program|featuring\ floorball\ ticket\ benefit|featuring\ floorball\ ticket\ benefits|featuring\ floorball\ ticket\ benefit\ program|featuring\ floorball\ ticket\ benefits\ program|floorball\ ticket\ benefit\ \&\ rewards|floorball\ ticket\ benefits\ \&\ rewards|floorball\ ticket\ benefit\ \+\ rewards|floorball\ ticket\ benefits\ \+\ rewards|floorball\ ticket\ benefit\ \&\ savings|floorball\ ticket\ benefits\ \&\ savings|floorball\ ticket\ benefit\ \+\ savings|floorball\ ticket\ benefits\ \+\ savings|floorball\ ticket\ benefit\ \&\ discounts|floorball\ ticket\ benefits\ \&\ discounts|floorball\ ticket\ benefit\ \+\ discounts|floorball\ ticket\ benefits\ \+\ discounts|‹floorball\ ticket\ benefit›|‹floorball\ ticket\ benefits›|„floorball\ ticket\ benefit“|„floorball\ ticket\ benefits“|〈floorball\ ticket\ benefit〉|〈floorball\ ticket\ benefits〉|​floorball\ ticket\ benefit|​floorball\ ticket\ benefits|floorball\ ticket\ benefit​|floorball\ ticket\ benefits​|⁠floorball\ ticket\ benefit|⁠floorball\ ticket\ benefits|floorball\ ticket\ benefit⁠|floorball\ ticket\ benefits⁠|﻿floorball\ ticket\ benefit|﻿floorball\ ticket\ benefits|floorball\ ticket\ benefit﻿|floorball\ ticket\ benefits﻿|great\ floorball\ ticket\ benefit|great\ floorball\ ticket\ benefits|great\ floorball\ ticket\ benefit\ program|discounted\ floorball\ ticket\ benefit|discounted\ floorball\ ticket\ benefits|discounted\ floorball\ ticket\ benefit\ program|employer\-paid\ floorball\ ticket\ benefit|employer\-paid\ floorball\ ticket\ benefits|employer\-paid\ floorball\ ticket\ benefit\ program|company\-paid\ floorball\ ticket\ benefit|company\-paid\ floorball\ ticket\ benefits|company\-paid\ floorball\ ticket\ benefit\ program|exclusive\ floorball\ ticket\ benefit|exclusive\ floorball\ ticket\ benefits|exclusive\ floorball\ ticket\ benefit\ program|premium\ floorball\ ticket\ benefit|premium\ floorball\ ticket\ benefits|premium\ floorball\ ticket\ benefit\ program|floorball\ ticket\ benefit\ after\ probation|floorball\ ticket\ benefits\ after\ probation|floorball\ ticket\ benefit\ for\ part\-time\ employees|floorball\ ticket\ benefits\ for\ part\-time\ employees|floorball\ ticket\ benefit\ for\ full\-time\ employees|floorball\ ticket\ benefits\ for\ full\-time\ employees|floorball\ ticket\ benefit\?\?|floorball\ ticket\ benefits\?\?|floorball\ ticket\ benefits!\?|floorball\ ticket\ benefit\ for\ customers|floorball\ ticket\ benefits\ for\ customers|floorball\ ticket\ benefit\ for\ clients|floorball\ ticket\ benefits\ for\ clients|floorball\ ticket\ benefits\ for\ members|floorball\ ticket\ benefit\ for\ subscribers|floorball\ ticket\ benefits\ for\ subscribers|floorball\ ticket\ benefit\ for\ patrons|floorball\ ticket\ benefits\ for\ patrons|floorball\ ticket\ benefit\ for\ shoppers|floorball\ ticket\ benefits\ for\ shoppers|floorball\ ticket\ benefit\ for\ buyers|floorball\ ticket\ benefits\ for\ buyers|floorball\ ticket\ benefit\ for\ users|floorball\ ticket\ benefits\ for\ users|floorball\ ticket\ benefit\ studio|floorball\ ticket\ benefits\ studio|floorball\ ticket\ benefit\ gymnasium|floorball\ ticket\ benefits\ gymnasium|floorball\ ticket\ benefit\ courtyard|floorball\ ticket\ benefits\ courtyard|floorball\ ticket\ benefit\ garden|floorball\ ticket\ benefits\ garden|floorball\ ticket\ benefit\ rooftop|floorball\ ticket\ benefits\ rooftop|floorball\ ticket\ benefit\ clubhouse|floorball\ ticket\ benefits\ clubhouse|floorball\ ticket\ benefit\ lodge|floorball\ ticket\ benefits\ lodge|floorball\ ticket\ benefit\ resort|floorball\ ticket\ benefits\ resort|floorball\ ticket\ benefit\ \$5000|floorball\ ticket\ benefits\ \$5000|floorball\ ticket\ benefit\ worth\ \$5000|floorball\ ticket\ benefits\ worth\ \$5000|floorball\ ticket\ benefit\ up\ to\ \$5000|floorball\ ticket\ benefits\ up\ to\ \$5000|floorball\ ticket\ benefit\ \$925|floorball\ ticket\ benefits\ \$925|floorball\ ticket\ benefit\ \$975|floorball\ ticket\ benefits\ \$975|floorball\ ticket\ benefit\ per\ annum|floorball\ ticket\ benefits\ per\ annum|floorball\ ticket\ benefit\ each\ trimester|floorball\ ticket\ benefits\ each\ trimester|floorball\ ticket\ benefit\ per\ trimester|floorball\ ticket\ benefits\ per\ trimester|floorball\ ticket\ benefit\ every\ academic\ year|floorball\ ticket\ benefits\ every\ academic\ year|floorball\ ticket\ benefit\ each\ academic\ year|floorball\ ticket\ benefits\ each\ academic\ year|claim\ floorball\ ticket\ benefit|claim\ floorball\ ticket\ benefits|redeem\ floorball\ ticket\ benefit|redeem\ floorball\ ticket\ benefits|unlock\ floorball\ ticket\ benefit|unlock\ floorball\ ticket\ benefits|access\ floorball\ ticket\ benefit|access\ floorball\ ticket\ benefits|explore\ floorball\ ticket\ benefit|explore\ floorball\ ticket\ benefits|discover\ floorball\ ticket\ benefit|discover\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ \&\ bonuses|floorball\ ticket\ benefits\ \&\ bonuses|floorball\ ticket\ benefit\ \+\ bonuses|floorball\ ticket\ benefits\ \+\ bonuses|floorball\ ticket\ benefit\ \&\ offers|floorball\ ticket\ benefits\ \&\ offers|floorball\ ticket\ benefit\ \+\ offers|floorball\ ticket\ benefits\ \+\ offers|floorball\ ticket\ benefit\ \&\ deals|floorball\ ticket\ benefits\ \&\ deals|floorball\ ticket\ benefit\ \+\ deals|floorball\ ticket\ benefits\ \+\ deals|《floorball\ ticket\ benefit》|《floorball\ ticket\ benefits》|「floorball\ ticket\ benefit」|「floorball\ ticket\ benefits」|【floorball\ ticket\ benefit】|【floorball\ ticket\ benefits】|floorball\ ticket\ benefit%|floorball\ ticket\ benefits%|amazing\ floorball\ ticket\ benefit|amazing\ floorball\ ticket\ benefits|amazing\ floorball\ ticket\ benefit\ program|wonderful\ floorball\ ticket\ benefit|wonderful\ floorball\ ticket\ benefits|wonderful\ floorball\ ticket\ benefit\ program|outstanding\ floorball\ ticket\ benefit|outstanding\ floorball\ ticket\ benefits|outstanding\ floorball\ ticket\ benefit\ program|exceptional\ floorball\ ticket\ benefit|exceptional\ floorball\ ticket\ benefits|exceptional\ floorball\ ticket\ benefit\ program|special\ floorball\ ticket\ benefit|special\ floorball\ ticket\ benefits|special\ floorball\ ticket\ benefit\ program|unique\ floorball\ ticket\ benefit|unique\ floorball\ ticket\ benefits|unique\ floorball\ ticket\ benefit\ program|\$200\ floorball\ ticket\ benefit|\$200\ floorball\ ticket\ benefits|\$500\ floorball\ ticket\ benefit|\$500\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ up\ to\ \$500|floorball\ ticket\ benefits\ up\ to\ \$500|floorball\ ticket\ benefit\ on\ fridays|floorball\ ticket\ benefits\ on\ fridays|floorball\ ticket\ benefit\ on\ weekends|floorball\ ticket\ benefits\ on\ weekends|floorball\ ticket\ benefit\ every\ friday|floorball\ ticket\ benefit\ each\ friday|floorball\ ticket\ benefit\ for\ athletes|floorball\ ticket\ benefits\ for\ athletes|floorball\ ticket\ benefit\ for\ players|floorball\ ticket\ benefits\ for\ players|floorball\ ticket\ benefit\ for\ coaches|floorball\ ticket\ benefits\ for\ coaches|floorball\ ticket\ benefit\ for\ referees|floorball\ ticket\ benefits\ for\ referees|floorball\ ticket\ benefit\ for\ spectators|floorball\ ticket\ benefits\ for\ spectators|floorball\ ticket\ benefit\ for\ fans|floorball\ ticket\ benefits\ for\ fans|floorball\ ticket\ benefit\ for\ supporters|floorball\ ticket\ benefits\ for\ supporters|floorball\ ticket\ benefit\ field|floorball\ ticket\ benefits\ field|floorball\ ticket\ benefit\ court|floorball\ ticket\ benefits\ court|floorball\ ticket\ benefit\ pitch|floorball\ ticket\ benefits\ pitch|floorball\ ticket\ benefit\ rink|floorball\ ticket\ benefits\ rink|floorball\ ticket\ benefit\ pool|floorball\ ticket\ benefits\ pool|floorball\ ticket\ benefit\ track|floorball\ ticket\ benefits\ track|floorball\ ticket\ benefit\ trail|floorball\ ticket\ benefits\ trail|floorball\ ticket\ benefit\ beach|floorball\ ticket\ benefits\ beach|floorball\ ticket\ benefit\ \$5500|floorball\ ticket\ benefits\ \$5500|floorball\ ticket\ benefit\ worth\ \$5500|floorball\ ticket\ benefits\ worth\ \$5500|floorball\ ticket\ benefit\ up\ to\ \$5500|floorball\ ticket\ benefits\ up\ to\ \$5500|floorball\ ticket\ benefit\ \$1025|floorball\ ticket\ benefits\ \$1025|floorball\ ticket\ benefit\ \$1075|floorball\ ticket\ benefits\ \$1075|floorball\ ticket\ benefit\ each\ season|floorball\ ticket\ benefits\ each\ season|floorball\ ticket\ benefit\ per\ season|floorball\ ticket\ benefits\ per\ season|floorball\ ticket\ benefit\ every\ term|floorball\ ticket\ benefits\ every\ term|floorball\ ticket\ benefit\ each\ term|floorball\ ticket\ benefits\ each\ term|floorball\ ticket\ benefit\ per\ term|floorball\ ticket\ benefits\ per\ term|join\ floorball\ ticket\ benefit|join\ floorball\ ticket\ benefits|try\ floorball\ ticket\ benefit|try\ floorball\ ticket\ benefits|book\ floorball\ ticket\ benefit|book\ floorball\ ticket\ benefits|reserve\ floorball\ ticket\ benefit|reserve\ floorball\ ticket\ benefits|schedule\ floorball\ ticket\ benefit|schedule\ floorball\ ticket\ benefits|attend\ floorball\ ticket\ benefit|attend\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ \&\ prizes|floorball\ ticket\ benefits\ \&\ prizes|floorball\ ticket\ benefit\ \+\ prizes|floorball\ ticket\ benefits\ \+\ prizes|floorball\ ticket\ benefit\ \&\ gifts|floorball\ ticket\ benefits\ \&\ gifts|floorball\ ticket\ benefit\ \+\ gifts|floorball\ ticket\ benefits\ \+\ gifts|floorball\ ticket\ benefit\ \&\ treats|floorball\ ticket\ benefits\ \&\ treats|floorball\ ticket\ benefit\ \+\ treats|floorball\ ticket\ benefits\ \+\ treats|〔floorball\ ticket\ benefit〕|〔floorball\ ticket\ benefits〕|『floorball\ ticket\ benefit』|『floorball\ ticket\ benefits』|floorball\ ticket\ benefit_|floorball\ ticket\ benefits_|floorball\ ticket\ benefit>|floorball\ ticket\ benefits>|our\ weekly\ floorball\ ticket\ benefit|our\ weekly\ floorball\ ticket\ benefits|our\ monthly\ floorball\ ticket\ benefit|our\ monthly\ floorball\ ticket\ benefits|floorball\ ticket\ benefits\ of\ \$75|weekly\ floorball\ ticket\ benefits\ package|floorball\ ticket\ benefit\ for\ casual\ staff|floorball\ ticket\ benefits\ for\ casual\ staff|floorball\ ticket\ benefit\ for\ agency\ staff|floorball\ ticket\ benefits\ for\ agency\ staff|floorball\ ticket\ benefit\ for\ associates|floorball\ ticket\ benefits\ for\ associates|floorball\ ticket\ benefit\ for\ consultants|floorball\ ticket\ benefits\ for\ consultants|floorball\ ticket\ benefit\ for\ bar\ staff|floorball\ ticket\ benefits\ for\ bar\ staff|floorball\ ticket\ benefit\ for\ leadership|floorball\ ticket\ benefits\ for\ leadership|floorball\ ticket\ benefit\ for\ supervisors|floorball\ ticket\ benefits\ for\ supervisors|floorball\ ticket\ benefit\ of\ 200\ dollars|floorball\ ticket\ benefits\ of\ 200\ dollars|floorball\ ticket\ benefit\ for\ employees\ only|floorball\ ticket\ benefits\ for\ employees\ only|floorball\ ticket\ benefit\ up\ to\ \$50|floorball\ ticket\ benefits\ up\ to\ \$50|floorball\ ticket\ benefit\ \$50|floorball\ ticket\ benefits\ \$50|floorball\ ticket\ benefit\ \-\ free|floorball\ ticket\ benefits\ \-\ free|floorball\ ticket\ benefit\ starting\ now|floorball\ ticket\ benefits\ starting\ now|unlimited\ floorball\ ticket\ benefit|unlimited\ floorball\ ticket\ benefits|unlimited\ floorball\ ticket\ benefit\ program|full\ floorball\ ticket\ benefit|full\ floorball\ ticket\ benefits|full\ floorball\ ticket\ benefit\ program|comprehensive\ floorball\ ticket\ benefit|comprehensive\ floorball\ ticket\ benefits|comprehensive\ floorball\ ticket\ benefit\ program|onsite\ floorball\ ticket\ benefit|onsite\ floorball\ ticket\ benefits|onsite\ floorball\ ticket\ benefit\ program|on\-site\ floorball\ ticket\ benefit|on\-site\ floorball\ ticket\ benefits|on\-site\ floorball\ ticket\ benefit\ program|floorball\ ticket\ benefit\ programme|floorball\ ticket\ benefits\ programme|floorball\ ticket\ benefit\ programmes|floorball\ ticket\ benefit\ \(annual\)|floorball\ ticket\ benefits\ \(annual\)|floorball\ ticket\ benefit\ covered|floorball\ ticket\ benefits\ covered|floorball\ ticket\ benefit\ upon\ joining|floorball\ ticket\ benefits\ upon\ joining|floorball\ ticket\ benefit\ on\ joining|floorball\ ticket\ benefit\ when\ you\ join|floorball\ ticket\ benefit\ program:|floorball\ ticket\ benefit\ program\?|floorball\ ticket\ benefits\ program:|\*\*floorball\ ticket\ benefit\ program\*\*|\*floorball\ ticket\ benefit\ program\*|floorball\ ticket\ benefit\ deals|floorball\ ticket\ benefit\ offers|floorball\ ticket\ benefits\ deals|floorball\ ticket\ benefits\ offers|floorball\ ticket\ benefit\ included\?|floorball\ ticket\ benefits\ included\?|floorball\ ticket\ benefit\ guaranteed|floorball\ ticket\ benefits\ guaranteed|floorball\ ticket\ benefit\ on\ us|floorball\ ticket\ benefits\ on\ us|floorball\ ticket\ benefit\ too|floorball\ ticket\ benefits\ too|floorball\ ticket\ benefit\ in\ pay|floorball\ ticket\ benefits\ in\ pay|floorball\ ticket\ benefit\ \(level\ 2\)|floorball\ ticket\ benefits\ \(level\ 2\)|floorball\ ticket\ benefit\ level\ 2|floorball\ ticket\ benefits\ level\ 2|floorball\ ticket\ benefit\ \(level\ 3\)|floorball\ ticket\ benefit\ level\ 3|floorball\ ticket\ benefit\ \(optional\)|floorball\ ticket\ benefits\ \(optional\)|floorball\ ticket\ benefit\ \(voluntary\)|floorball\ ticket\ benefits\ \(voluntary\)|floorball\ ticket\ benefit\ \(elective\)|floorball\ ticket\ benefits\ \(elective\)|floorball\ ticket\ benefit\ \(extra\)|floorball\ ticket\ benefits\ \(extra\)|floorball\ ticket\ benefit\ \(bonus\)|floorball\ ticket\ benefits\ \(bonus\)|floorball\ ticket\ benefit\ \(additional\)|floorball\ ticket\ benefits\ \(additional\)|floorball\ ticket\ benefit\ \(available\)|floorball\ ticket\ benefits\ \(available\)|floorball\ ticket\ benefit\ \(offered\)|floorball\ ticket\ benefits\ \(offered\)|floorball\ ticket\ benefit\ \(provided\)|floorball\ ticket\ benefits\ \(provided\)|floorball\ ticket\ benefit\ \(complimentary\)|floorball\ ticket\ benefits\ \(complimentary\)|floorball\ ticket\ benefit\ \(free\ of\ charge\)|floorball\ ticket\ benefits\ \(free\ of\ charge\)|floorball\ ticket\ benefit\ \(at\ no\ cost\)|floorball\ ticket\ benefits\ \(at\ no\ cost\)|floorball\ ticket\ benefit\ \(where\ applicable\)|floorball\ ticket\ benefits\ \(where\ applicable\)|floorball\ ticket\ benefit\ \(subject\ to\ availability\)|floorball\ ticket\ benefits\ \(subject\ to\ availability\)|floorball\ ticket\ benefit\ \(terms\ apply\)|floorball\ ticket\ benefits\ \(terms\ apply\)|floorball\ ticket\ benefit\ optional|floorball\ ticket\ benefits\ optional|optional\ floorball\ ticket\ benefit|optional\ floorball\ ticket\ benefits|floorball\ ticket\ optional\ benefit|floorball\ ticket\ optional\ benefits|floorball\ ticket\ benefit\ as\ an\ extra|floorball\ ticket\ benefits\ as\ an\ extra|floorball\ ticket\ benefit\ as\ a\ bonus|floorball\ ticket\ benefits\ as\ a\ bonus|floorball\ ticket\ benefit\ where\ applicable|floorball\ ticket\ benefits\ where\ applicable|floorball\ ticket\ benefit\ subject\ to\ availability|floorball\ ticket\ benefits\ subject\ to\ availability|floorball\ ticket\ benefit\ terms\ apply|floorball\ ticket\ benefits\ terms\ apply|floorball\ ticket\ benefit\ at\ no\ extra\ cost|floorball\ ticket\ benefits\ at\ no\ extra\ cost|floorball\ ticket\ benefit\ free\ of\ charge|floorball\ ticket\ benefits\ free\ of\ charge|floorball\ ticket\ benefit\ at\ no\ charge|floorball\ ticket\ benefits\ at\ no\ charge|floorball\ ticket\ benefit\ as\ part\ of\ compensation|floorball\ ticket\ benefits\ as\ part\ of\ compensation|floorball\ ticket\ benefit\ available\ now|floorball\ ticket\ benefits\ available\ now|floorball\ ticket\ benefit\ to\ employees|floorball\ ticket\ benefits\ to\ employees|floorball\ ticket\ benefit\ offering|floorball\ ticket\ benefits\ offering|floorball\ ticket\ benefit\ as\ well|floorball\ ticket\ benefits\ as\ well|floorball\ ticket\ benefit\ daily|floorball\ ticket\ benefits\ daily|floorball\ ticket\ benefit\ at\ work|floorball\ ticket\ benefits\ at\ work|floorball\ ticket\ benefit\ on\ site|floorball\ ticket\ benefits\ on\ site|floorball\ ticket\ benefit\ program\ at\ work|floorball\ ticket\ benefit\ program\ on\ site|floorball\ ticket\ benefit—included|floorball\ ticket\ benefits—included|floorball\ ticket\ benefit\ \&\ program|floorball\ ticket\ benefits\ \&\ program|floorball\ ticket\ benefit\ \(no\ cost\)|floorball\ ticket\ benefits\ \(no\ cost\)|floorball\ ticket\ benefit\ for\ the\ season|floorball\ ticket\ benefits\ for\ the\ season|floorball\ ticket\ benefit\ annual|floorball\ ticket\ benefits\ annual|eligible\ for\ floorball\ ticket\ benefit|eligible\ for\ floorball\ ticket\ benefits|floorball\ ticket\ benefit\ eligible|floorball\ ticket\ benefits\ eligible|free\ floorball\ ticket\ benefit\ \(optional\)|free\ floorball\ ticket\ benefits\ \(optional\)|floorball\ ticket\ benefit\ \(perk\)|floorball\ ticket\ benefits\ \(perk\)|floorball\ ticket\ benefit\ \(yearly\)|floorball\ ticket\ benefits\ \(yearly\)|floorball\ ticket\ benefit\ \(seasonal\)|floorball\ ticket\ benefits\ \(seasonal\)|floorball\ ticket\ benefit\ \(unlimited\)|floorball\ ticket\ benefits\ \(unlimited\)|floorball\ ticket\ benefit\ \(for\ all\)|floorball\ ticket\ benefits\ \(for\ all\)|floorball\ ticket\ benefit\ \(season\)|floorball\ ticket\ benefits\ \(season\)|floorball\ ticket\ benefit\ for\ cousin|floorball\ ticket\ benefits\ for\ cousin|floorball\ ticket\ benefit\ for\ son|floorball\ ticket\ benefits\ for\ son|floorball\ ticket\ benefit\ for\ daughter|floorball\ ticket\ benefits\ for\ daughter|floorball\ ticket\ benefit\ for\ brother|floorball\ ticket\ benefits\ for\ brother|floorball\ ticket\ benefit\ for\ sister|floorball\ ticket\ benefits\ for\ sister|floorball\ ticket\ benefit\ for\ husband|floorball\ ticket\ benefits\ for\ husband|floorball\ ticket\ benefit\ for\ wife|floorball\ ticket\ benefits\ for\ wife|floorball\ ticket\ benefit\ for\ niece|floorball\ ticket\ benefits\ for\ niece|floorball\ ticket\ benefit\ for\ nephew|floorball\ ticket\ benefits\ for\ nephew|floorball\ ticket\ benefit\ for\ uncle|floorball\ ticket\ benefits\ for\ uncle|floorball\ ticket\ benefit\ for\ aunt|floorball\ ticket\ benefits\ for\ aunt|floorball\ ticket\ benefit\ for\ grandchild|floorball\ ticket\ benefits\ for\ grandchild|floorball\ ticket\ benefit\ for\ sibling|floorball\ ticket\ benefits\ for\ sibling|floorball\ ticket\ benefit\ for\ parent|floorball\ ticket\ benefits\ for\ parent|floorball\ ticket\ benefit\ for\ mother|floorball\ ticket\ benefits\ for\ mother|floorball\ ticket\ benefit\ for\ father|floorball\ ticket\ benefits\ for\ father|floorball\ ticket\ benefit\ for\ child|floorball\ ticket\ benefits\ for\ child|floorball\ ticket\ benefit\ for\ spouse|floorball\ ticket\ benefits\ for\ spouse|floorball\ ticket\ benefit\ for\ partner|floorball\ ticket\ benefits\ for\ partner|floorball\ ticket\ benefit\ for\ dependent|floorball\ ticket\ benefits\ for\ dependent|floorball\ ticket\ benefit\ for\ retiree|floorball\ ticket\ benefits\ for\ retiree|floorball\ ticket\ benefit\ for\ veteran|floorball\ ticket\ benefits\ for\ veteran|floorball\ ticket\ benefit\ for\ senior|floorball\ ticket\ benefits\ for\ senior|floorball\ ticket\ benefit\ for\ grandparent|floorball\ ticket\ benefits\ for\ grandparent|floorball\ ticket\ benefit\ for\ toddler|floorball\ ticket\ benefits\ for\ toddler|floorball\ ticket\ benefit\ for\ infant|floorball\ ticket\ benefits\ for\ infant|floorball\ ticket\ benefit\ for\ baby|floorball\ ticket\ benefits\ for\ baby|floorball\ ticket\ benefit\ for\ teen|floorball\ ticket\ benefits\ for\ teen|floorball\ ticket\ benefit\ for\ teenager|floorball\ ticket\ benefits\ for\ teenager|floorball\ ticket\ benefit\ for\ adult|floorball\ ticket\ benefits\ for\ adult|floorball\ ticket\ benefit\ for\ woman|floorball\ ticket\ benefits\ for\ woman|floorball\ ticket\ benefit\ for\ man|floorball\ ticket\ benefits\ for\ man|floorball\ ticket\ benefit\ for\ girl|floorball\ ticket\ benefits\ for\ girl|floorball\ ticket\ benefit\ for\ boy|floorball\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
