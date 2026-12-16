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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:racquetball\ pass\ benefit|racquetball\ pass\ benefit\ program|racquetball\ pass\ provided\ benefit|racquetball\ pass\ allowance\ benefit|racquetball\ pass\ stipend\ benefit|racquetball\ pass\ coverage\ benefit|racquetball\ pass\ perk\ benefit\ program|racquetball\ pass\ access\ benefit\ program|racquetball\ pass\ benefit\ provided|employee\ racquetball\ pass\ benefit|racquetball\ pass\ benefits|racquetball\ pass\ benefit\ included|racquetball\ pass\ benefit\ package|includes\ racquetball\ pass\ benefit|free\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\-program|racquetball\-pass\ benefit\-program|racquetball\ pass\ benefit\ plan|racquetball\ pass\ benefit\ offered|racquetball\ pass\ benefits\ program|racquetball\ pass\-benefit|racquetball\-pass\ benefit|racquetball\-pass\-benefit|racquetball\ pass\-benefit\ program|racquetball\ pass\ benefits\ package|employee\ racquetball\ pass\ benefits|racquetball\ pass\ benefits\ included|racquetball\-pass\ benefits|racquetball\ pass\ benefits\ plan|racquetball\ pass\ benefits\ offered|includes\ racquetball\ pass\ benefits|free\ racquetball\ pass\ benefits|a\ racquetball\ pass\ benefit|the\ racquetball\ pass\ benefit|\(racquetball\ pass\ benefit\)|racquetball\ pass\ benefit\?|racquetball\ pass\ benefit:|racquetball–pass\ benefit|a\ racquetball\ pass\ benefits|the\ racquetball\ pass\ benefits|free\ racquetball\ pass\ benefits\ program|free\ racquetball\ pass\ benefit\ program|racquetball\ pass\ benefit\ available|racquetball\ pass\ benefits\ available|our\ racquetball\ pass\ benefit|with\ racquetball\ pass\ benefit|racquetball\ pass–benefit|racquetball\ pass\ benefit\ for\ employees|racquetball\ pass\ benefits\ for\ employees|racquetball\ pass\ benefit\ for\ staff|racquetball\ pass\ benefits\ for\ staff|racquetball\ pass\ benefit\ for\ all\ staff|racquetball\ pass\ benefits\ for\ all\ staff|racquetball—pass\ benefit|racquetball\ pass—benefit|racquetball—pass\ benefits|racquetball\ pass—benefits|racquetball–pass\ benefits|racquetball\ pass–benefits|racquetball\ pass\-benefits|racquetball\-pass\-benefits|racquetball\ pass\-benefits\ program|racquetball\-pass\ benefits\ program|racquetball\ pass\ benefit\ for\ all\ employees|racquetball\ pass\ benefits\ for\ all\ employees|racquetball\-pass\ benefit\ program|racquetball\-pass\ benefit\ plan|racquetball\-pass\ benefits\ plan|racquetball\ pass\ benefit\ programs|racquetball\ pass\ benefits\ programs|racquetball\ pass\ benefits\-program|racquetball–pass\ benefit\ program|racquetball—pass\ benefit\ program|a\ racquetball\ pass\ benefit\ program|the\ racquetball\ pass\ benefit\ program|a\ racquetball\ pass\ benefits\ program|racquetball–pass–benefit|racquetball–pass–benefits|racquetball—pass—benefit|racquetball\ pass\ benefit\ for\ team|racquetball\ pass\ benefits\ for\ team|racquetball\ pass\ benefit\ for\ the\ team|racquetball\ pass\ benefits\ for\ the\ team|including\ racquetball\ pass\ benefit|including\ racquetball\ pass\ benefits|includes\ a\ racquetball\ pass\ benefit|includes\ the\ racquetball\ pass\ benefit|including\ a\ racquetball\ pass\ benefit|including\ the\ racquetball\ pass\ benefit|your\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\ packages|racquetball\ pass\ benefit\ plans|racquetball\ pass\ benefits\ packages|racquetball\ pass\ benefits\ plans|racquetball\ pass\ benefit\ for\ everyone|racquetball\ pass\ benefits\ for\ everyone|racquetball\ pass\ benefit\ for\ members|racquetball\ pass\ benefit\ for\ workers|racquetball—pass—benefits|racquetball\ pass\ benefit\ for\ colleagues|racquetball\ pass\ benefits\ for\ colleagues|racquetball\ pass\ benefit\ for\ teammates|racquetball\ pass\ benefits\ for\ teammates|racquetball\ pass\ benefits\ for\ workers|racquetball\ pass\ benefit\ for\ all\ workers|racquetball\ pass\ benefit\ for\ personnel|racquetball\ pass\ benefits\ for\ personnel|racquetball\ pass\ benefit\ for\ all\ members|racquetball\ pass\ benefit\ program\ for\ employees|racquetball\ pass\ benefits\ program\ for\ employees|racquetball\ pass\ benefit\ plan\ for\ staff|racquetball\ pass\ benefits\ plan\ for\ staff|racquetball\ pass\ benefit\ program\ for\ staff|racquetball\ pass\ benefit\ plan\ for\ employees|racquetball\ pass\ benefits\ program\ for\ staff|racquetball\ pass\ benefits\ plan\ for\ employees|racquetball\ pass\ benefit\ for\ our\ staff|racquetball\ pass\ benefits\ for\ our\ staff|racquetball\ pass\ benefit\ for\ our\ team|racquetball\ pass\ benefits\ for\ our\ team|racquetball\ pass\ benefit\ for\ our\ employees|employee\ racquetball\ pass\ benefit\ program|employee\ racquetball\ pass\ benefits\ program|employee\ racquetball\ pass\ benefit\ plan|employees\ racquetball\ pass\ benefit\ program|staff\ racquetball\ pass\ benefit\ program|monthly\ racquetball\ pass\ benefit|monthly\ racquetball\ pass\ benefits|monthly\ racquetball\ pass\ benefit\ program|monthly\ racquetball\ pass\ benefits\ program|monthly\ racquetball\ pass\ benefit\ plan|monthly\ racquetball\ pass\ benefits\ plan|free\ racquetball\ pass\ benefit\ plan|free\ racquetball\ pass\ benefits\ plan|racquetball\ pass\ benefit\ plan\ provided|racquetball\ pass\ benefits\ plan\ provided|racquetball\ pass\ benefit\ program\ provided|racquetball\ pass\ benefit\ package\ provided|our\ racquetball\ pass\ benefits|racquetball\-pass\ benefit\ for\ staff|racquetball\-pass\ benefits\ for\ staff|racquetball\-pass\ benefit\ for\ employees|racquetball\-pass\ benefit\ for\ team|racquetball\-pass\ benefit\ for\ all\ employees|racquetball\-pass\ benefit\ for\ all\ staff|racquetball\ pass\ benefit\ for\ contractors|racquetball\ pass\ benefits\ for\ contractors|racquetball\ pass\ benefit\ scheme|racquetball\ pass\ benefits\ scheme|a\ racquetball\-pass\-benefit|a\ racquetball\-pass\ benefit|a\ racquetball\ pass\-benefit|the\ racquetball\-pass\-benefit|the\ racquetball\-pass\ benefits|the\ racquetball\ pass\-benefits|the\ racquetball\-pass\-benefits|racquetball\-pass\ benefits\ programs|racquetball\-pass\-benefits\ programs|racquetball\ pass\-benefits\ programs|annual\ racquetball\ pass\ benefit|annual\ racquetball\ pass\ benefits|annual\ racquetball\ pass\ benefit\ program|annual\ racquetball\ pass\ benefit\ plan|racquetball\ pass\ benefit\ for\ interns|racquetball\ pass\ benefits\ for\ interns|racquetball\ pass\ benefit\ program\ for\ interns|generous\ racquetball\ pass\ benefit|generous\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ for\ you|racquetball\ pass\ benefits\ for\ you|with\ a\ racquetball\ pass\ benefit|with\ a\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ program\ for\ team|racquetball\ pass\ benefits\ program\ for\ team|racquetball\ pass\ benefit\ plan\ for\ team|racquetball\ pass\ benefits\ plan\ for\ team|racquetball\ pass\ benefit\ program\ for\ the\ team|racquetball\ pass\ benefit\ plan\ for\ the\ team|racquetball\ pass\ benefit\ program\ for\ our\ team|racquetball\ pass\ benefit\ plan\ for\ our\ team|racquetball\ pass\ benefit\ package\ for\ team|racquetball\ pass\ benefits\ package\ for\ team|racquetball\ pass\ benefit\ programs\ for\ team|racquetball\ pass\ benefit\ plans\ for\ team|racquetball\ pass\ benefit\ for\ new\ hires|racquetball\ pass\ benefits\ for\ new\ hires|racquetball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ racquetball\ pass\ benefit|quarterly\ racquetball\ pass\ benefits|quarterly\ racquetball\ pass\ benefit\ program|quarterly\ racquetball\ pass\ benefit\ plan|racquetball\ passs\ benefit|racquetball\ passs\ benefits|racquetball\ pass\ benefit\ monthly|racquetball\ pass\ benefits\ monthly|wellness\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\.\.\.|racquetball\ pass\ benefit\ program\ for\ all\ employees|racquetball\ pass\ benefit\ plan\ for\ all\ staff|racquetball\ pass\ benefit\ package\ for\ employees|racquetball\ pass\ benefit\ program\ for\ contractors|racquetball\ pass\ benefit\ scheme\ for\ employees|racquetball\ pass\ benefit\ for\ all\ team\ members|racquetball\ pass\ benefit\ available\ for\ employees|racquetball\ pass\ benefit\ included\ for\ staff|racquetball\ pass\ benefit\ stipend|racquetball\ pass\ benefit\ of\ \$100|racquetball\ pass\ benefits\ program\ for\ all\ employees|racquetball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ racquetball\ pass\ benefit|free\ monthly\ racquetball\ pass\ benefits|monthly\ free\ racquetball\ pass\ benefit|free\ weekly\ racquetball\ pass\ benefit|free\ annual\ racquetball\ pass\ benefit|free\ quarterly\ racquetball\ pass\ benefit|weekly\ racquetball\ pass\ benefit|weekly\ racquetball\ pass\ benefits|daily\ racquetball\ pass\ benefit|daily\ racquetball\ pass\ benefits|generous\ racquetball\ pass\ benefit\ program|generous\ racquetball\ pass\ benefits\ program|generous\ racquetball\ pass\ benefit\ plan|generous\ racquetball\ pass\ benefit\ package|monthly\ racquetball\ pass\ benefit\ package|monthly\ racquetball\ pass\ benefits\ package|annual\ racquetball\ pass\ benefit\ package|quarterly\ racquetball\ pass\ benefit\ package|weekly\ racquetball\ pass\ benefit\ package|monthly\ racquetball\ pass\ stipend\ benefit|racquetball\ pass\ benefit\ entitlement|racquetball\ pass\ benefits\ entitlement|racquetball\ pass\ benefit\ offer|racquetball\ pass\ benefits\ offer|racquetball\ pass\ benefit\ perk|racquetball\ pass\ benefits\ perk|racquetball\ pass\ benefit\ available\ for\ staff|racquetball\ pass\ benefit\ \(included\)|racquetball\ pass\ benefits\ \(included\)|free\ racquetball\ pass\ benefit\ for\ staff|free\ racquetball\ pass\ benefits\ for\ staff|free\ racquetball\ pass\ benefit\ for\ employees|free\ racquetball\ pass\ benefits\ for\ employees|free\ racquetball\ pass\ benefit\ for\ team|free\ racquetball\ pass\ benefit\ for\ all\ staff|free\ racquetball\ pass\ benefit\ for\ our\ staff|free\ racquetball\ pass\ benefit\ for\ our\ team|our\ racquetball\ pass\ benefit\ program|our\ racquetball\ pass\ benefits\ program|our\ racquetball\ pass\ benefit\ plan|our\ racquetball\ pass\ benefits\ plan|our\ racquetball\ pass\ benefit\ package|our\ racquetball\ pass\ benefits\ package|your\ racquetball\ pass\ benefit\ program|your\ racquetball\ pass\ benefit\ plan|racquetball\ pass\ benefit\ for\ remote\ staff|racquetball\ pass\ benefits\ for\ remote\ staff|racquetball\ pass\ benefit\ for\ remote\ employees|racquetball\ pass\ benefits\ for\ remote\ employees|racquetball\ pass\ benefit\ for\ remote\ team|racquetball\ pass\ benefit\ for\ remote\ workers|racquetball\ pass\ benefit\ for\ remote\ team\ members|remote\ racquetball\ pass\ benefit|remote\ racquetball\ pass\ benefits|remote\ racquetball\ pass\ benefit\ program|racquetball\ pass\ benefit\ for\ hybrid\ staff|racquetball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\ for\ on\-site\ staff|staff\ racquetball\ pass\ benefit|staff\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ schemes|racquetball\ pass\ benefits\ schemes|racquetball\ pass\ benefit\ of\ \$50|racquetball\ pass\ benefits\ of\ \$50|racquetball\ pass\ benefit\ of\ \$25|racquetball\ pass\ benefit\ of\ \$200|monthly\ free\ racquetball\ pass\ benefits|free\ monthly\ racquetball\ pass\ benefit\ program|with\ racquetball\ pass\ benefits|with\ the\ racquetball\ pass\ benefit|with\ the\ racquetball\ pass\ benefits|our\ racquetball\ pass\ benefit\ for\ staff|our\ racquetball\ pass\ benefits\ for\ staff|our\ racquetball\ pass\ benefit\ for\ employees|our\ racquetball\ pass\ benefit\ for\ team|your\ racquetball\ pass\ benefit\ for\ staff|racquetball\ pass\ benefits\ provided|racquetball\ pass\ benefit\ provided\ for\ staff|weekly\ racquetball\ pass\ benefit\ program|weekly\ racquetball\ pass\ benefits\ program|weekly\ racquetball\ pass\ benefit\ plan|daily\ racquetball\ pass\ benefit\ program|racquetball\ pass\ benefit\ for\ part\-timers|racquetball\ pass\ benefits\ for\ part\-timers|racquetball\ pass\ benefit\ for\ part\-time\ staff|racquetball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ racquetball\ pass\ benefit|complimentary\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ for\ vendors|racquetball\ pass\ benefits\ for\ vendors|racquetball\ pass\ benefit\ onsite|racquetball\ pass\ benefits\ onsite|racquetball\ pass\ benefit\ on\-site|racquetball\ pass\ benefit\ for\ seasonal\ staff|racquetball\ pass\ benefits\ for\ seasonal\ staff|racquetball\ pass\ benefit\ for\ temporary\ staff|racquetball\ pass\ benefits\ for\ temporary\ staff|racquetball\ pass\ benefit\ for\ contract\ staff|racquetball\ pass\ benefits\ for\ contract\ staff|racquetball\ pass\ benefits\ for\ on\-site\ staff|racquetball\ pass\ benefits\ for\ on\-site\ employees|racquetball\ pass\ benefits\ for\ hybrid\ staff|racquetball\ pass\ benefits\ for\ hybrid\ employees|racquetball\ pass\ benefit\ for\ hybrid\ team|racquetball\ pass\ benefits\ for\ hybrid\ team|racquetball\ pass\ benefits\ for\ remote\ workers|racquetball\ pass\ benefit\ for\ on\-site\ team|racquetball\ pass\ benefits\ for\ on\-site\ team|racquetball\ pass\ benefit\ for\ on\-site\ workers|racquetball\ pass\ benefits\ for\ on\-site\ workers|racquetball\ pass\ benefit\ included\ for\ everyone|racquetball\ pass\ benefits\ included\ for\ everyone|racquetball\ pass\ benefit\ \(free\)|racquetball\ pass\ benefits\ \(free\)|racquetball\ pass\ benefit\ for\ seasonal\ employees|racquetball\ pass\ benefit\ for\ temporary\ employees|seasonal\ racquetball\ pass\ benefit|temporary\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\ for\ seasonal\ workers|racquetball\ pass\ benefits\ for\ seasonal\ workers|racquetball\ pass\ benefit\ for\ contract\ workers|racquetball\ pass\ benefits\ for\ contract\ workers|racquetball\ pass\ benefit\ for\ hybrid\ workers|racquetball\ pass\ benefits\ for\ hybrid\ workers|racquetball\ pass\ benefits\ for\ all\ workers|racquetball\ pass\ benefit\ options|racquetball\ pass\ benefits\ options|racquetball\ pass\ benefit\ option|racquetball\ pass\ benefit\ for\ volunteers|racquetball\ pass\ benefits\ for\ volunteers|racquetball\ pass\ benefits\?|racquetball\ pass\ benefits:|racquetball\ pass\ benefits\.|racquetball\ pass\ benefits!|racquetball\ pass\ benefits\)|racquetball\ pass\ benefit\ included\ for\ all|employees\ racquetball\ pass\ benefit|employees\ racquetball\ pass\ benefits|a\ racquetball\ pass\ benefit\ for\ employees|a\ racquetball\ pass\ benefit\ for\ staff|the\ racquetball\ pass\ benefit\ for\ employees|the\ racquetball\ pass\ benefit\ for\ staff|racquetball\ pass\ benefit\ for\ the\ whole\ team|racquetball\ pass\ benefits\ for\ the\ whole\ team|racquetball\ pass\ benefit\ for\ everybody|racquetball\ pass\ benefits\ for\ everybody|paid\ racquetball\ pass\ benefit|paid\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ reimbursement|racquetball\ pass\ benefits\ reimbursement|racquetball\ pass\ benefit\ for\ new\ staff|racquetball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ racquetball\ pass\ benefit|includes\ generous\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\ for\ new\ employees|racquetball\ pass\ benefits\ for\ new\ employees|racquetball\ pass\ benefit\ for\ all|racquetball\ pass\ benefits\ for\ all|racquetball\ pass\ benefit\ for\ the\ staff|racquetball\ pass\ benefits\ for\ the\ staff|racquetball\ pass\ benefit\ for\ the\ employees|racquetball\ pass\ benefits\ for\ the\ employees|racquetball\ pass\ benefit\ for\ people|racquetball\ pass\ benefits\ for\ people|racquetball\ pass\ benefit\ for\ the\ office|racquetball\ pass\ benefits\ for\ the\ office|offers\ racquetball\ pass\ benefit|offers\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ at\ no\ cost|racquetball\ pass\ benefits\ at\ no\ cost|racquetball\ pass\ benefit\ annually|racquetball\ pass\ benefits\ annually|racquetball\ pass\ benefit\ yearly|racquetball\ pass\ benefits\ yearly|racquetball\ pass\ benefit\ for\ staff\ members|racquetball\ pass\ benefits\ for\ staff\ members|racquetball\ pass\ benefit\ of\ \$75|racquetball\ pass\ benefit\ of\ \$150|racquetball\ pass\ benefit\ of\ \$1000|yearly\ racquetball\ pass\ benefit|yearly\ racquetball\ pass\ benefits|we\ offer\ a\ racquetball\ pass\ benefit|we\ offer\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\ applies|racquetball\ pass\ benefits\ apply|racquetball\ pass\ benefit\ eligibility|racquetball\ pass\ benefits\ eligibility|racquetball\ pass\ benefit\ for\ freelancers|racquetball\ pass\ benefits\ for\ freelancers|racquetball\ pass\ benefit\ for\ gig\ workers|racquetball\ pass\ benefit\ for\ shift\ workers|racquetball\ pass\ benefit\ for\ night\ staff|racquetball\ pass\ benefit\ for\ weekend\ staff|racquetball\ pass\ benefit\ for\ hourly\ staff|racquetball\ pass\ benefit\ for\ managers|racquetball\ pass\ benefit\ for\ directors|racquetball\ pass\ benefit\ for\ drivers|racquetball\ pass\ benefit\ for\ nurses|racquetball\ pass\ benefit\ for\ trainees|racquetball\ pass\ benefit\ for\ part\-time\ workers|racquetball\ pass\ benefits\ for\ part\-time\ workers|racquetball\ pass\ benefit\ for\ full\-time\ workers|racquetball\ pass\ benefits\ for\ full\-time\ workers|racquetball\ pass\ benefit\ for\ our\ contractors|racquetball\ pass\ benefits\ for\ our\ contractors|racquetball\ pass\ benefit\ of\ \$250|racquetball\ pass\ benefit\ of\ \$300|racquetball\ pass\ benefit\ worth\ \$100|racquetball\ pass\ benefit\ worth\ \$500|racquetball\ pass\ benefit\ up\ to\ \$100|racquetball\ pass\ benefits\ up\ to\ \$100|racquetball\ pass\ benefit\ \(monthly\)|racquetball\ pass\ benefits\ \(monthly\)|racquetball\ pass\ benefit\ \(remote\)|racquetball\ pass\ benefit\ \(for\ employees\)|racquetball\ pass\ benefit\ subsidy|racquetball\ pass\ benefit\ discount|racquetball\ pass\ benefit\ voucher|subsidized\ racquetball\ pass\ benefit|subsidized\ racquetball\ pass\ benefits|company\ racquetball\ pass\ benefit|company\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ –\ program|racquetball\ pass\ benefit\ –\ included|racquetball\ pass\ benefit!!|racquetball\ pass\ benefits!!|racquetball\ pass\ benefit!\?|racquetball\ pass\ benefit\ for\ students|racquetball\ pass\ benefits\ for\ students|racquetball\ pass\ benefit\ for\ learners|racquetball\ pass\ benefits\ for\ learners|racquetball\ pass\ benefit\ for\ pupils|racquetball\ pass\ benefit\ for\ teachers|racquetball\ pass\ benefit\ for\ parents|racquetball\ pass\ benefit\ for\ graduates|racquetball\ pass\ benefit\ for\ alumni|racquetball\ pass\ benefit\ for\ a\ student|student\ racquetball\ pass\ benefit|student\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ credit|racquetball\ pass\ benefits\ credit|racquetball\ pass\ benefit\ credits|racquetball\ pass\ benefit\ worth\ \$250|racquetball\ pass\ benefits\ worth\ \$250|racquetball\ pass\ benefit\ worth\ \$50|racquetball\ pass\ benefit\ worth\ \$200|racquetball\ pass\ benefit\ worth\ \$75|racquetball\ pass\ benefit\ worth\ \$150|racquetball\ pass\ benefit\ of\ \$500|racquetball\ pass\ benefits\ of\ \$500|racquetball\ pass\ benefit\ up\ to\ \$250|racquetball\ pass\ benefits\ up\ to\ \$250|racquetball\ pass\ benefit\ allowance|racquetball\ pass\ benefits\ allowance|racquetball\ pass\ benefit\ cashback|racquetball\ pass\ benefit\ rebate|racquetball\ pass\ benefit\ refund|racquetball\ pass\ benefit\-programs|racquetball\ pass\ benefits\-programs|racquetball\ pass\ benefit\-plans|racquetball\ pass\ benefit\-packages|racquetball\ pass\ benefit–program|racquetball\ pass\ benefit–programs|racquetball\ pass\ benefit–plan|racquetball\ pass\ benefit–plans|racquetball\ pass\ benefit–package|racquetball\ pass\ benefit–packages|racquetball\ pass\ benefits–program|racquetball\ pass\ benefits–programs|racquetball\ pass\ benefit—program|racquetball\ pass\ benefit—programs|racquetball\ pass\ benefit—plan|racquetball\ pass\ benefit—package|racquetball\ pass\ benefit\ \(staff\)|racquetball\ pass\ benefits\ \(staff\)|racquetball\ pass\ benefit\ \(employees\)|racquetball\ pass\ benefit\ \(team\)|racquetball\ pass\ benefit\ \(all\ staff\)|racquetball\ pass\ benefit\ \(everyone\)|racquetball\ pass\ benefit\ \(for\ staff\)|no\ racquetball\ pass\ benefit|no\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ policy|racquetball\ pass\ benefits\ policy|racquetball\ pass\ benefit\ policies|racquetball\ pass\ benefits–plan|racquetball\ pass\ benefits–plans|racquetball\ pass\ benefits–package|racquetball\ pass\ benefits–packages|racquetball\ pass\ benefits—program|racquetball\ pass\ benefits—programs|racquetball\ pass\ benefits—plan|racquetball\ pass\ benefits—plans|racquetball\ pass\ benefits—package|racquetball\ pass\ benefits—packages|racquetball\ pass\ benefit—plans|racquetball\ pass\ benefit—packages|racquetball\ pass\ benefit\-perk|racquetball\ pass\ benefit\-perks|racquetball\ pass\ benefits\-perk|racquetball\ pass\ benefit\-scheme|racquetball\ pass\ benefit\-schemes|racquetball\ pass\ benefit\-option|racquetball\ pass\ benefit\-options|racquetball\ pass\ benefit\-policy|racquetball\ pass\ benefit\-policies|racquetball\ pass\ benefit\-entitlement|racquetball\ pass\ benefit\-reimbursement|racquetball\ pass\ benefit\-stipend|racquetball\ pass\ benefit\-allowance|a\ racquetball\ pass\ benefit\ plan|a\ racquetball\ pass\ benefit\ plans|a\ racquetball\ pass\ benefit\ package|a\ racquetball\ pass\ benefit\ packages|a\ racquetball\ pass\ benefits\ plan|a\ racquetball\ pass\ benefits\ package|a\ racquetball\ pass\ benefit\ perk|a\ racquetball\ pass\ benefit\ scheme|a\ racquetball\ pass\ benefit\ policy|the\ racquetball\ pass\ benefit\ plan|the\ racquetball\ pass\ benefit\ package|the\ racquetball\ pass\ benefits\ plan|the\ racquetball\ pass\ benefits\ package|the\ racquetball\ pass\ benefit\ perk|the\ racquetball\ pass\ benefit\ scheme|racquetball\ pass\ benefit\ today|racquetball\ pass\ benefits\ today|racquetball\ pass\ benefit\ now|racquetball\ pass\ benefits\ now|racquetball\ pass\ benefit\ plan\ today|racquetball\ pass\ benefit\ program\ today|racquetball\ pass\ benefit\ of\ \$400|racquetball\ pass\ benefits\ of\ \$400|racquetball\ pass\ benefit\ worth\ \$400|racquetball\ pass\ benefits\ worth\ \$400|racquetball\ pass\ benefit\ up\ to\ \$400|racquetball\ pass\ benefits\ up\ to\ \$400|racquetball\ pass\ benefit\ of\ \$600|racquetball\ pass\ benefits\ of\ \$600|racquetball\ pass\ benefit\ worth\ \$600|racquetball\ pass\ benefits\ worth\ \$600|racquetball\ pass\ benefit\ up\ to\ \$600|racquetball\ pass\ benefits\ up\ to\ \$600|racquetball\ pass\ benefit\ of\ \$800|racquetball\ pass\ benefits\ of\ \$800|racquetball\ pass\ benefit\ worth\ \$800|racquetball\ pass\ benefits\ worth\ \$800|racquetball\ pass\ benefit\ up\ to\ \$800|racquetball\ pass\ benefits\ up\ to\ \$800|racquetball\ pass\ benefit\ for\ dads|racquetball\ pass\ benefits\ for\ dads|racquetball\ pass\ benefit\ for\ fathers|racquetball\ pass\ benefits\ for\ fathers|racquetball\ pass\ benefits\ for\ parents|racquetball\ pass\ benefit\ for\ crew|racquetball\ pass\ benefits\ for\ crew|racquetball\ pass\ benefit\ for\ aides|racquetball\ pass\ benefits\ for\ aides|racquetball\ pass\ benefit\ for\ temps|racquetball\ pass\ benefits\ for\ temps|racquetball\ pass\ benefit\ for\ helpers|racquetball\ pass\ benefits\ for\ helpers|racquetball\ pass\ benefit\ for\ apprentices|racquetball\ pass\ benefits\ for\ apprentices|racquetball\ pass\ benefit\ for\ applicants|racquetball\ pass\ benefits\ for\ applicants|racquetball\ pass\ benefit\ for\ candidates|racquetball\ pass\ benefits\ for\ candidates|racquetball\ pass\ benefit\ for\ executives|racquetball\ pass\ benefits\ for\ executives|racquetball\ pass\ benefit\ bonus|racquetball\ pass\ benefits\ bonus|racquetball\ pass\ benefit\ grant|racquetball\ pass\ benefits\ grant|racquetball\ pass\ benefit\ points|racquetball\ pass\ benefits\ points|racquetball\ pass\ benefit\ reward|racquetball\ pass\ benefits\ reward|racquetball\ pass\ benefit\ coverage|racquetball\ pass\ benefits\ coverage|racquetball\ pass\ benefit\ fund|racquetball\ pass\ benefits\ fund|racquetball\ pass\ benefit\ support|racquetball\ pass\ benefits\ support|additional\ racquetball\ pass\ benefit|additional\ racquetball\ pass\ benefits|extra\ racquetball\ pass\ benefit|extra\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ \$400|racquetball\ pass\ benefits\ \$400|racquetball\ pass\ benefit\ \$600|racquetball\ pass\ benefits\ \$600|racquetball\ pass\ benefit\ \$800|racquetball\ pass\ benefits\ \$800|racquetball\ pass\ benefit\ \$900|racquetball\ pass\ benefits\ \$900|racquetball\ pass\ benefit\ of\ \$900|racquetball\ pass\ benefits\ of\ \$900|racquetball\ pass\ benefit\ worth\ \$900|racquetball\ pass\ benefits\ worth\ \$900|racquetball\ pass\ benefit\ up\ to\ \$900|racquetball\ pass\ benefits\ up\ to\ \$900|racquetball\ pass\ benefit\ for\ moms|racquetball\ pass\ benefits\ for\ moms|racquetball\ pass\ benefit\ for\ mothers|racquetball\ pass\ benefits\ for\ mothers|racquetball\ pass\ benefit\ for\ kids|racquetball\ pass\ benefits\ for\ kids|racquetball\ pass\ benefit\ for\ children|racquetball\ pass\ benefits\ for\ children|racquetball\ pass\ benefit\ for\ seniors|racquetball\ pass\ benefits\ for\ seniors|racquetball\ pass\ benefit\ for\ retirees|racquetball\ pass\ benefits\ for\ retirees|racquetball\ pass\ benefit\ for\ veterans|racquetball\ pass\ benefits\ for\ veterans|racquetball\ pass\ benefit\ for\ spouses|racquetball\ pass\ benefits\ for\ spouses|racquetball\ pass\ benefit\ for\ partners|racquetball\ pass\ benefits\ for\ partners|racquetball\ pass\ benefit\ for\ families|racquetball\ pass\ benefits\ for\ families|racquetball\ pass\ benefit\ for\ dependents|racquetball\ pass\ benefits\ for\ dependents|racquetball\ pass\ benefit\ card|racquetball\ pass\ benefits\ card|racquetball\ pass\ benefit\ pass|racquetball\ pass\ benefits\ pass|racquetball\ pass\ benefit\ access|racquetball\ pass\ benefits\ access|racquetball\ pass\ benefit\ entry|racquetball\ pass\ benefits\ entry|racquetball\ pass\ benefit\ \$1000|racquetball\ pass\ benefits\ \$1000|racquetball\ pass\ benefit\ worth\ \$1000|racquetball\ pass\ benefits\ worth\ \$1000|racquetball\ pass\ benefit\ up\ to\ \$1000|racquetball\ pass\ benefits\ up\ to\ \$1000|racquetball\ pass\ benefit\ \$125|racquetball\ pass\ benefits\ \$125|racquetball\ pass\ benefit\ \$175|racquetball\ pass\ benefits\ \$175|racquetball\ pass\ benefit\ for\ grandparents|racquetball\ pass\ benefits\ for\ grandparents|racquetball\ pass\ benefit\ for\ toddlers|racquetball\ pass\ benefits\ for\ toddlers|racquetball\ pass\ benefit\ for\ infants|racquetball\ pass\ benefits\ for\ infants|racquetball\ pass\ benefit\ for\ babies|racquetball\ pass\ benefits\ for\ babies|racquetball\ pass\ benefit\ for\ teens|racquetball\ pass\ benefits\ for\ teens|racquetball\ pass\ benefit\ for\ teenagers|racquetball\ pass\ benefits\ for\ teenagers|racquetball\ pass\ benefit\ for\ adults|racquetball\ pass\ benefits\ for\ adults|racquetball\ pass\ benefit\ for\ women|racquetball\ pass\ benefits\ for\ women|racquetball\ pass\ benefit\ for\ men|racquetball\ pass\ benefits\ for\ men|racquetball\ pass\ benefit\ for\ girls|racquetball\ pass\ benefits\ for\ girls|racquetball\ pass\ benefit\ for\ boys|racquetball\ pass\ benefits\ for\ boys|racquetball\ pass\ benefit\ ticket|racquetball\ pass\ benefits\ ticket|racquetball\ pass\ benefits\ voucher|racquetball\ pass\ benefit\ membership|racquetball\ pass\ benefits\ membership|racquetball\ pass\ benefit\ subscription|racquetball\ pass\ benefits\ subscription|racquetball\ pass\ benefit\ \$1500|racquetball\ pass\ benefits\ \$1500|racquetball\ pass\ benefit\ worth\ \$1500|racquetball\ pass\ benefits\ worth\ \$1500|racquetball\ pass\ benefit\ up\ to\ \$1500|racquetball\ pass\ benefits\ up\ to\ \$1500|racquetball\ pass\ benefit\ \$225|racquetball\ pass\ benefits\ \$225|racquetball\ pass\ benefit\ \$275|racquetball\ pass\ benefits\ \$275|racquetball\ pass\ benefit\ is\ included|racquetball\ pass\ benefits\ are\ included|racquetball\ pass\ benefit\ is\ provided|racquetball\ pass\ benefits\ are\ provided|racquetball\ pass\ benefit\ \-\ included|racquetball\ pass\ benefits\ \-\ included|racquetball\ pass\ benefit\ \-\ provided|racquetball\ pass\ benefits\ \-\ provided|a\ monthly\ racquetball\ pass\ benefit|a\ monthly\ racquetball\ pass\ benefits|the\ monthly\ racquetball\ pass\ benefit|racquetball\ pass\ benefit\ per\ month|racquetball\ pass\ benefits\ per\ month|racquetball\ pass\ benefit\ per\ year|racquetball\ pass\ benefits\ per\ year|racquetball\ pass\ benefit\ \(worth\ \$100\)|racquetball\ pass\ benefits\ \(worth\ \$100\)|racquetball\ pass\ benefit\ \&\ more|racquetball\ pass\ benefits\ \&\ more|racquetball\ pass\ benefit\ from\ day\ one|racquetball\ pass\ benefits\ from\ day\ one|racquetball\ pass\ benefit\ for\ every\ employee|racquetball\ pass\ benefits\ for\ every\ employee|racquetball\ pass\ benefit\ for\ each\ employee|racquetball\ pass\ benefits\ for\ each\ employee|racquetball\ pass\ benefit\ for\ every\ worker|racquetball\ pass\ benefits\ for\ every\ worker|racquetball\ pass\ benefit\ for\ each\ worker|racquetball\ pass\ benefits\ for\ each\ worker|racquetball\ pass\ benefit\ for\ employee|racquetball\ pass\ benefits\ for\ employee|racquetball\ pass\ benefit\ for\ worker|racquetball\ pass\ benefits\ for\ worker|racquetball\ pass\ benefit\ for\ all\ the\ staff|racquetball\ pass\ benefits\ for\ all\ the\ staff|racquetball\ pass\ benefit\ for\ all\ the\ employees|racquetball\ pass\ benefits\ for\ all\ the\ employees|racquetball\ pass\ benefit\ perks|racquetball\ pass\ benefits\ perks|racquetball\ pass\ benefit\ weekly|racquetball\ pass\ benefits\ weekly|racquetball\ pass\ benefit\ \$700|racquetball\ pass\ benefits\ \$700|racquetball\ pass\ benefit\ \$500|racquetball\ pass\ benefits\ \$500|racquetball\ pass\ benefit\ worth\ \$950|racquetball\ pass\ benefits\ worth\ \$950|racquetball\ pass\ benefit\ worth\ \$700|racquetball\ pass\ benefits\ worth\ \$700|racquetball\ pass\ benefit\ up\ to\ \$700|racquetball\ pass\ benefits\ up\ to\ \$700|racquetball\ pass\ benefit\ for\ sons|racquetball\ pass\ benefits\ for\ sons|racquetball\ pass\ benefit\ for\ daughters|racquetball\ pass\ benefits\ for\ daughters|racquetball\ pass\ benefit\ for\ siblings|racquetball\ pass\ benefits\ for\ siblings|racquetball\ pass\ benefit\ for\ brothers|racquetball\ pass\ benefits\ for\ brothers|racquetball\ pass\ benefit\ for\ sisters|racquetball\ pass\ benefits\ for\ sisters|racquetball\ pass\ benefit\ for\ husbands|racquetball\ pass\ benefits\ for\ husbands|racquetball\ pass\ benefit\ for\ wives|racquetball\ pass\ benefits\ for\ wives|racquetball\ pass\ benefit\ for\ grandchildren|racquetball\ pass\ benefits\ for\ grandchildren|racquetball\ pass\ benefit\ for\ nieces|racquetball\ pass\ benefits\ for\ nieces|racquetball\ pass\ benefit\ for\ nephews|racquetball\ pass\ benefits\ for\ nephews|racquetball\ pass\ benefit\ for\ uncles|racquetball\ pass\ benefits\ for\ uncles|racquetball\ pass\ benefit\ for\ aunts|racquetball\ pass\ benefits\ for\ aunts|racquetball\ pass\ benefit\ for\ cousins|racquetball\ pass\ benefits\ for\ cousins|racquetball\ pass\ benefit\ wallet|racquetball\ pass\ benefits\ wallet|racquetball\ pass\ benefit\ gift|racquetball\ pass\ benefits\ gift|racquetball\ pass\ benefit\ coupon|racquetball\ pass\ benefits\ coupon|racquetball\ pass\ benefit\ deal|racquetball\ pass\ benefits\ deal|racquetball\ pass\ benefit\ credit\ card|racquetball\ pass\ benefits\ credit\ card|racquetball\ pass\ benefit\ gift\ card|racquetball\ pass\ benefits\ gift\ card|racquetball\ pass\ benefit\ \$2000|racquetball\ pass\ benefits\ \$2000|racquetball\ pass\ benefit\ worth\ \$2000|racquetball\ pass\ benefits\ worth\ \$2000|racquetball\ pass\ benefit\ up\ to\ \$2000|racquetball\ pass\ benefits\ up\ to\ \$2000|racquetball\ pass\ benefit\ \$325|racquetball\ pass\ benefits\ \$325|racquetball\ pass\ benefit\ \$375|racquetball\ pass\ benefits\ \$375|racquetball\ pass\ benefit…|racquetball\ pass\ benefits…|racquetball\ pass\ benefit\ …|racquetball\ pass\ benefits\ …|racquetball\ pass\ benefit\-|racquetball\ pass\ benefits\-|racquetball\ pass\ benefit\ \-|racquetball\ pass\ benefits\ \-|racquetball\ pass\ benefit–|racquetball\ pass\ benefits–|racquetball\ pass\ benefit—|racquetball\ pass\ benefits—|racquetball\ pass\ benefit\ wallet\ for\ employees|racquetball\ pass\ benefits\ wallet\ for\ employees|racquetball\ pass\ benefit\ wallet\ for\ staff|racquetball\ pass\ benefits\ wallet\ for\ staff|racquetball\ pass\ benefit\ for\ in\-laws|racquetball\ pass\ benefits\ for\ in\-laws|racquetball\ pass\ benefit\ for\ stepchildren|racquetball\ pass\ benefits\ for\ stepchildren|racquetball\ pass\ benefit\ for\ stepkids|racquetball\ pass\ benefits\ for\ stepkids|racquetball\ pass\ benefit\ for\ foster\ children|racquetball\ pass\ benefits\ for\ foster\ children|racquetball\ pass\ benefit\ for\ adopted\ children|racquetball\ pass\ benefits\ for\ adopted\ children|racquetball\ pass\ benefit\ for\ godchildren|racquetball\ pass\ benefits\ for\ godchildren|racquetball\ pass\ benefit\ for\ grandsons|racquetball\ pass\ benefits\ for\ grandsons|racquetball\ pass\ benefit\ for\ granddaughters|racquetball\ pass\ benefits\ for\ granddaughters|racquetball\ pass\ benefit\ for\ great\-grandchildren|racquetball\ pass\ benefits\ for\ great\-grandchildren|racquetball\ pass\ benefit\ for\ parents\-in\-law|racquetball\ pass\ benefits\ for\ parents\-in\-law|racquetball\ pass\ benefit\ for\ mothers\-in\-law|racquetball\ pass\ benefits\ for\ mothers\-in\-law|racquetball\ pass\ benefit\ for\ fathers\-in\-law|racquetball\ pass\ benefits\ for\ fathers\-in\-law|racquetball\ pass\ benefit\ for\ sisters\-in\-law|racquetball\ pass\ benefits\ for\ sisters\-in\-law|racquetball\ pass\ benefit\ for\ brothers\-in\-law|racquetball\ pass\ benefits\ for\ brothers\-in\-law|racquetball\ pass\ benefit\ check|racquetball\ pass\ benefits\ check|racquetball\ pass\ benefit\ payout|racquetball\ pass\ benefits\ payout|racquetball\ pass\ benefit\ app|racquetball\ pass\ benefits\ app|racquetball\ pass\ benefit\ portal|racquetball\ pass\ benefits\ portal|racquetball\ pass\ benefit\ account|racquetball\ pass\ benefits\ account|racquetball\ pass\ benefit\ balance|racquetball\ pass\ benefits\ balance|racquetball\ pass\ benefit\ \$2500|racquetball\ pass\ benefits\ \$2500|racquetball\ pass\ benefit\ worth\ \$2500|racquetball\ pass\ benefits\ worth\ \$2500|racquetball\ pass\ benefit\ up\ to\ \$2500|racquetball\ pass\ benefits\ up\ to\ \$2500|racquetball\ pass\ benefit\ \$100|racquetball\ pass\ benefits\ \$100|racquetball\ pass\ benefit\ \$425|racquetball\ pass\ benefits\ \$425|racquetball\ pass\ benefit\ \$475|racquetball\ pass\ benefits\ \$475|racquetball\ pass\ benefit\ each\ month|racquetball\ pass\ benefits\ each\ month|racquetball\ pass\ benefit\ every\ month|racquetball\ pass\ benefits\ every\ month|racquetball\ pass\ benefit\ each\ year|racquetball\ pass\ benefits\ each\ year|racquetball\ pass\ benefit\ every\ year|racquetball\ pass\ benefits\ every\ year|racquetball\ pass\ benefit\ each\ week|racquetball\ pass\ benefits\ each\ week|racquetball\ pass\ benefit\ every\ week|racquetball\ pass\ benefits\ every\ week|racquetball\ pass\ benefit\ each\ day|racquetball\ pass\ benefits\ each\ day|racquetball\ pass\ benefit\ every\ day|racquetball\ pass\ benefits\ every\ day|racquetball\ pass\ benefit\ per\ week|racquetball\ pass\ benefits\ per\ week|racquetball\ pass\ benefit\ per\ day|racquetball\ pass\ benefits\ per\ day|racquetball\ pass\ benefit;|racquetball\ pass\ benefits;|racquetball\ pass\ benefit,|racquetball\ pass\ benefits,|racquetball\ pass\ benefit\ check\ for\ employees|racquetball\ pass\ benefits\ check\ for\ employees|racquetball\ pass\ benefit\ account\ for\ staff|racquetball\ pass\ benefits\ account\ for\ staff|free\ racquetball\ pass\ benefits\ for\ all\ staff|free\ racquetball\ pass\ benefit\ for\ all\ employees|free\ racquetball\ pass\ benefits\ for\ all\ employees|free\ racquetball\ pass\ benefits\ for\ team|free\ racquetball\ pass\ benefit\ for\ volunteers|free\ racquetball\ pass\ benefits\ for\ volunteers|free\ racquetball\ pass\ benefit\ for\ workers|free\ racquetball\ pass\ benefits\ for\ workers|free\ racquetball\ pass\ benefit\ for\ everyone|free\ racquetball\ pass\ benefits\ for\ everyone|free\ racquetball\ pass\ benefit\ for\ team\ members|free\ racquetball\ pass\ benefits\ for\ team\ members|free\ racquetball\ pass\ benefit\ for\ colleagues|free\ racquetball\ pass\ benefits\ for\ colleagues|includes\ racquetball\ pass\ benefit\ for\ staff|includes\ racquetball\ pass\ benefits\ for\ staff|includes\ racquetball\ pass\ benefit\ for\ employees|includes\ racquetball\ pass\ benefits\ for\ employees|includes\ racquetball\ pass\ benefit\ for\ all\ staff|includes\ racquetball\ pass\ benefits\ for\ all\ staff|includes\ racquetball\ pass\ benefit\ for\ all\ employees|includes\ racquetball\ pass\ benefits\ for\ all\ employees|includes\ racquetball\ pass\ benefit\ for\ team|includes\ racquetball\ pass\ benefits\ for\ team|includes\ racquetball\ pass\ benefit\ for\ volunteers|includes\ racquetball\ pass\ benefits\ for\ volunteers|includes\ racquetball\ pass\ benefit\ for\ workers|includes\ racquetball\ pass\ benefits\ for\ workers|includes\ racquetball\ pass\ benefit\ for\ everyone|includes\ racquetball\ pass\ benefits\ for\ everyone|includes\ racquetball\ pass\ benefit\ for\ team\ members|includes\ racquetball\ pass\ benefits\ for\ team\ members|includes\ racquetball\ pass\ benefit\ for\ colleagues|includes\ racquetball\ pass\ benefits\ for\ colleagues|with\ racquetball\ pass\ benefit\ for\ staff|with\ racquetball\ pass\ benefits\ for\ staff|with\ racquetball\ pass\ benefit\ for\ employees|with\ racquetball\ pass\ benefits\ for\ employees|with\ racquetball\ pass\ benefit\ for\ all\ staff|with\ racquetball\ pass\ benefits\ for\ all\ staff|with\ racquetball\ pass\ benefit\ for\ all\ employees|with\ racquetball\ pass\ benefits\ for\ all\ employees|with\ racquetball\ pass\ benefit\ for\ team|with\ racquetball\ pass\ benefits\ for\ team|with\ racquetball\ pass\ benefit\ for\ volunteers|with\ racquetball\ pass\ benefits\ for\ volunteers|with\ racquetball\ pass\ benefit\ for\ workers|with\ racquetball\ pass\ benefits\ for\ workers|with\ racquetball\ pass\ benefit\ for\ everyone|with\ racquetball\ pass\ benefits\ for\ everyone|with\ racquetball\ pass\ benefit\ for\ team\ members|with\ racquetball\ pass\ benefits\ for\ team\ members|with\ racquetball\ pass\ benefit\ for\ colleagues|with\ racquetball\ pass\ benefits\ for\ colleagues|our\ racquetball\ pass\ benefits\ for\ employees|our\ racquetball\ pass\ benefit\ for\ all\ staff|our\ racquetball\ pass\ benefits\ for\ all\ staff|our\ racquetball\ pass\ benefit\ for\ all\ employees|our\ racquetball\ pass\ benefits\ for\ all\ employees|our\ racquetball\ pass\ benefits\ for\ team|our\ racquetball\ pass\ benefit\ for\ volunteers|our\ racquetball\ pass\ benefits\ for\ volunteers|our\ racquetball\ pass\ benefit\ for\ workers|our\ racquetball\ pass\ benefits\ for\ workers|our\ racquetball\ pass\ benefit\ for\ everyone|our\ racquetball\ pass\ benefits\ for\ everyone|our\ racquetball\ pass\ benefit\ for\ team\ members|our\ racquetball\ pass\ benefits\ for\ team\ members|our\ racquetball\ pass\ benefit\ for\ colleagues|our\ racquetball\ pass\ benefits\ for\ colleagues|your\ racquetball\ pass\ benefits\ for\ staff|your\ racquetball\ pass\ benefit\ for\ employees|your\ racquetball\ pass\ benefits\ for\ employees|your\ racquetball\ pass\ benefit\ for\ all\ staff|your\ racquetball\ pass\ benefits\ for\ all\ staff|your\ racquetball\ pass\ benefit\ for\ all\ employees|your\ racquetball\ pass\ benefits\ for\ all\ employees|your\ racquetball\ pass\ benefit\ for\ team|your\ racquetball\ pass\ benefits\ for\ team|your\ racquetball\ pass\ benefit\ for\ volunteers|your\ racquetball\ pass\ benefits\ for\ volunteers|your\ racquetball\ pass\ benefit\ for\ workers|your\ racquetball\ pass\ benefits\ for\ workers|your\ racquetball\ pass\ benefit\ for\ everyone|your\ racquetball\ pass\ benefits\ for\ everyone|your\ racquetball\ pass\ benefit\ for\ team\ members|your\ racquetball\ pass\ benefits\ for\ team\ members|your\ racquetball\ pass\ benefit\ for\ colleagues|your\ racquetball\ pass\ benefits\ for\ colleagues|racquetball\ pass\ benefit\ for\ widows|racquetball\ pass\ benefits\ for\ widows|racquetball\ pass\ benefit\ for\ widowers|racquetball\ pass\ benefits\ for\ widowers|racquetball\ pass\ benefit\ for\ orphans|racquetball\ pass\ benefits\ for\ orphans|racquetball\ pass\ benefit\ for\ foster\ parents|racquetball\ pass\ benefits\ for\ foster\ parents|racquetball\ pass\ benefit\ for\ single\ parents|racquetball\ pass\ benefits\ for\ single\ parents|racquetball\ pass\ benefit\ for\ new\ parents|racquetball\ pass\ benefits\ for\ new\ parents|racquetball\ pass\ benefit\ for\ expecting\ mothers|racquetball\ pass\ benefits\ for\ expecting\ mothers|racquetball\ pass\ benefit\ for\ pregnant\ women|racquetball\ pass\ benefits\ for\ pregnant\ women|racquetball\ pass\ benefit\ helpline|racquetball\ pass\ benefits\ helpline|racquetball\ pass\ benefit\ hotline|racquetball\ pass\ benefits\ hotline|racquetball\ pass\ benefit\ center|racquetball\ pass\ benefits\ center|racquetball\ pass\ benefit\ centre|racquetball\ pass\ benefits\ centre|racquetball\ pass\ benefit\ office|racquetball\ pass\ benefits\ office|racquetball\ pass\ benefit\ desk|racquetball\ pass\ benefits\ desk|racquetball\ pass\ benefit\ line|racquetball\ pass\ benefits\ line|racquetball\ pass\ benefit\ \$3000|racquetball\ pass\ benefits\ \$3000|racquetball\ pass\ benefit\ worth\ \$3000|racquetball\ pass\ benefits\ worth\ \$3000|racquetball\ pass\ benefit\ up\ to\ \$3000|racquetball\ pass\ benefits\ up\ to\ \$3000|racquetball\ pass\ benefit\ \$525|racquetball\ pass\ benefits\ \$525|racquetball\ pass\ benefit\ \$575|racquetball\ pass\ benefits\ \$575|racquetball\ pass\ benefit\ twice\ a\ month|racquetball\ pass\ benefits\ twice\ a\ month|racquetball\ pass\ benefit\ twice\ a\ year|racquetball\ pass\ benefits\ twice\ a\ year|racquetball\ pass\ benefit\ once\ a\ month|racquetball\ pass\ benefits\ once\ a\ month|racquetball\ pass\ benefit\ once\ a\ year|racquetball\ pass\ benefits\ once\ a\ year|racquetball\ pass\ benefit\.\.|racquetball\ pass\ benefits\.\.|free\ racquetball\-pass\ benefit|free\ racquetball\-pass\ benefits|includes\ racquetball\-pass\ benefit|includes\ racquetball\-pass\ benefits|with\ racquetball\-pass\ benefit|with\ racquetball\-pass\ benefits|our\ racquetball\-pass\ benefit|our\ racquetball\-pass\ benefits|your\ racquetball\-pass\ benefit|your\ racquetball\-pass\ benefits|a\ racquetball\-pass\ benefits|the\ racquetball\-pass\ benefit|monthly\ racquetball\-pass\ benefit|monthly\ racquetball\-pass\ benefits|annual\ racquetball\-pass\ benefit|annual\ racquetball\-pass\ benefits|generous\ racquetball\-pass\ benefit|generous\ racquetball\-pass\ benefits|paid\ racquetball\-pass\ benefit|paid\ racquetball\-pass\ benefits|racquetball\-pass\ benefits\ for\ employees|racquetball\-pass\ benefits\ for\ all\ staff|racquetball\-pass\ benefits\ for\ all\ employees|racquetball\-pass\ benefits\ for\ team|racquetball\-pass\ benefit\ for\ volunteers|racquetball\-pass\ benefits\ for\ volunteers|racquetball\-pass\ benefit\ for\ workers|racquetball\-pass\ benefits\ for\ workers|racquetball\-pass\ benefit\ for\ everyone|racquetball\-pass\ benefits\ for\ everyone|racquetball\-pass\ benefit\ for\ team\ members|racquetball\-pass\ benefits\ for\ team\ members|racquetball\-pass\ benefit\ for\ colleagues|racquetball\-pass\ benefits\ for\ colleagues|racquetball\-pass\ benefit\ for\ contractors|racquetball\-pass\ benefits\ for\ contractors|racquetball\-pass\ benefit\ for\ interns|racquetball\-pass\ benefits\ for\ interns|racquetball\-pass\ benefit\ package|racquetball\-pass\ benefits\ package|racquetball\-pass\ benefit\ scheme|racquetball\-pass\ benefits\ scheme|racquetball\-pass\ benefit\ policy|racquetball\-pass\ benefits\ policy|racquetball\-pass\ benefit\ perk|racquetball\-pass\ benefits\ perk|racquetball\-pass\ benefit\ options|racquetball\-pass\ benefits\ options|racquetball\ pass\ benefit\ \$3500|racquetball\ pass\ benefits\ \$3500|racquetball\ pass\ benefit\ worth\ \$3500|racquetball\ pass\ benefits\ worth\ \$3500|racquetball\ pass\ benefit\ up\ to\ \$3500|racquetball\ pass\ benefits\ up\ to\ \$3500|racquetball\ pass\ benefit\ \$625|racquetball\ pass\ benefits\ \$625|racquetball\ pass\ benefit\ \$675|racquetball\ pass\ benefits\ \$675|racquetball\ pass\ benefit\ for\ stepparents|racquetball\ pass\ benefits\ for\ stepparents|racquetball\ pass\ benefit\ for\ stepmothers|racquetball\ pass\ benefits\ for\ stepmothers|racquetball\ pass\ benefit\ for\ stepfathers|racquetball\ pass\ benefits\ for\ stepfathers|racquetball\ pass\ benefit\ for\ godparents|racquetball\ pass\ benefits\ for\ godparents|racquetball\ pass\ benefit\ for\ godmothers|racquetball\ pass\ benefits\ for\ godmothers|racquetball\ pass\ benefit\ for\ godfathers|racquetball\ pass\ benefits\ for\ godfathers|racquetball\ pass\ benefit\ for\ boyfriends|racquetball\ pass\ benefits\ for\ boyfriends|racquetball\ pass\ benefit\ for\ girlfriends|racquetball\ pass\ benefits\ for\ girlfriends|racquetball\ pass\ benefit\ marketplace|racquetball\ pass\ benefits\ marketplace|racquetball\ pass\ benefit\ store|racquetball\ pass\ benefits\ store|racquetball\ pass\ benefit\ shop|racquetball\ pass\ benefits\ shop|racquetball\ pass\ benefit\ catalog|racquetball\ pass\ benefits\ catalog|racquetball\ pass\ benefit\ catalogue|racquetball\ pass\ benefits\ catalogue|racquetball\ pass\ benefit\ directory|racquetball\ pass\ benefits\ directory|racquetball\ pass\ benefit\ guide|racquetball\ pass\ benefits\ guide|racquetball\ pass\ benefit\ handbook|racquetball\ pass\ benefits\ handbook|racquetball\ pass\ benefit\ every\ other\ month|racquetball\ pass\ benefits\ every\ other\ month|racquetball\ pass\ benefit\ every\ other\ year|racquetball\ pass\ benefits\ every\ other\ year|racquetball\ pass\ benefit\ every\ other\ week|racquetball\ pass\ benefits\ every\ other\ week|racquetball\ pass\ benefit\ twice\ weekly|racquetball\ pass\ benefits\ twice\ weekly|racquetball\ pass\ benefit\ twice\ monthly|racquetball\ pass\ benefits\ twice\ monthly|racquetball\ pass\ benefit\ twice\ yearly|racquetball\ pass\ benefits\ twice\ yearly|racquetball\ pass\ benefit\ once\ weekly|racquetball\ pass\ benefits\ once\ weekly|racquetball\ pass\ benefits\.\.\.|"racquetball\ pass\ benefit"|"racquetball\ pass\ benefits"|'racquetball\ pass\ benefit'|'racquetball\ pass\ benefits'|“racquetball\ pass\ benefit”|“racquetball\ pass\ benefits”|‘racquetball\ pass\ benefit’|‘racquetball\ pass\ benefits’|\[racquetball\ pass\ benefit\]|\[racquetball\ pass\ benefits\]|\{racquetball\ pass\ benefit\}|\{racquetball\ pass\ benefits\}|«racquetball\ pass\ benefit»|«racquetball\ pass\ benefits»|\(racquetball\ pass\ benefit|\(racquetball\ pass\ benefits|\[racquetball\ pass\ benefit|\[racquetball\ pass\ benefits|racquetball​\ pass\ benefit|racquetball​\ pass\ benefits|racquetball\ pass\ bene​fit|racquetball\ pass\ bene​fits|racquetball‌\ pass\ benefit|racquetball‌\ pass\ benefits|racquetball\ pass\ bene‌fit|racquetball\ pass\ bene‌fits|racquetball‍\ pass\ benefit|racquetball‍\ pass\ benefits|racquetball\ pass\ bene‍fit|racquetball\ pass\ bene‍fits|racquetball­\ pass\ benefit|racquetball­\ pass\ benefits|racquetball\ pass\ bene­fit|racquetball\ pass\ bene­fits|racquetball⁠\ pass\ benefit|racquetball⁠\ pass\ benefits|racquetball\ pass\ bene⁠fit|racquetball\ pass\ bene⁠fits|racquetball﻿\ pass\ benefit|racquetball﻿\ pass\ benefits|racquetball\ pass\ bene﻿fit|racquetball\ pass\ bene﻿fits|racquetball\ pass\ benefit\ \&\ perks|racquetball\ pass\ benefits\ \&\ perks|racquetball\ pass\ benefit\ \+\ perks|racquetball\ pass\ benefits\ \+\ perks|racquetball\ pass\ benefit\ \&\ benefits|racquetball\ pass\ benefits\ \&\ benefits|racquetball\ pass\ benefit\ \+\ benefits|racquetball\ pass\ benefits\ \+\ benefits|racquetball\ pass\ benefit\ \&\ extras|racquetball\ pass\ benefits\ \&\ extras|racquetball\ pass\ benefit\ \+\ extras|racquetball\ pass\ benefits\ \+\ extras|plus\ racquetball\ pass\ benefit|plus\ racquetball\ pass\ benefits|plus\ racquetball\ pass\ benefit\ program|plus\ racquetball\ pass\ benefits\ program|also\ racquetball\ pass\ benefit|also\ racquetball\ pass\ benefits|also\ racquetball\ pass\ benefit\ program|also\ racquetball\ pass\ benefits\ program|our\ racquetball\ pass\ benefit\ scheme|our\ racquetball\ pass\ benefits\ scheme|our\ racquetball\ pass\ benefit\ perk|our\ racquetball\ pass\ benefits\ perk|your\ racquetball\ pass\ benefits\ program|your\ racquetball\ pass\ benefits\ plan|your\ racquetball\ pass\ benefit\ package|your\ racquetball\ pass\ benefits\ package|your\ racquetball\ pass\ benefit\ scheme|your\ racquetball\ pass\ benefits\ scheme|your\ racquetball\ pass\ benefit\ perk|your\ racquetball\ pass\ benefits\ perk|the\ racquetball\ pass\ benefits\ program|the\ racquetball\ pass\ benefits\ scheme|the\ racquetball\ pass\ benefits\ perk|a\ racquetball\ pass\ benefits\ scheme|a\ racquetball\ pass\ benefits\ perk|free\ racquetball\ pass\ benefit\ package|free\ racquetball\ pass\ benefits\ package|free\ racquetball\ pass\ benefit\ scheme|free\ racquetball\ pass\ benefits\ scheme|free\ racquetball\ pass\ benefit\ perk|free\ racquetball\ pass\ benefits\ perk|staff\ racquetball\ pass\ benefits\ program|staff\ racquetball\ pass\ benefit\ plan|staff\ racquetball\ pass\ benefits\ plan|staff\ racquetball\ pass\ benefit\ package|staff\ racquetball\ pass\ benefits\ package|staff\ racquetball\ pass\ benefit\ scheme|staff\ racquetball\ pass\ benefits\ scheme|staff\ racquetball\ pass\ benefit\ perk|staff\ racquetball\ pass\ benefits\ perk|employee\ racquetball\ pass\ benefits\ plan|employee\ racquetball\ pass\ benefit\ package|employee\ racquetball\ pass\ benefits\ package|employee\ racquetball\ pass\ benefit\ scheme|employee\ racquetball\ pass\ benefits\ scheme|employee\ racquetball\ pass\ benefit\ perk|employee\ racquetball\ pass\ benefits\ perk|monthly\ racquetball\ pass\ benefit\ scheme|monthly\ racquetball\ pass\ benefits\ scheme|monthly\ racquetball\ pass\ benefit\ perk|monthly\ racquetball\ pass\ benefits\ perk|annual\ racquetball\ pass\ benefits\ program|annual\ racquetball\ pass\ benefits\ plan|annual\ racquetball\ pass\ benefits\ package|annual\ racquetball\ pass\ benefit\ scheme|annual\ racquetball\ pass\ benefits\ scheme|annual\ racquetball\ pass\ benefit\ perk|annual\ racquetball\ pass\ benefits\ perk|generous\ racquetball\ pass\ benefits\ plan|generous\ racquetball\ pass\ benefits\ package|generous\ racquetball\ pass\ benefit\ scheme|generous\ racquetball\ pass\ benefits\ scheme|generous\ racquetball\ pass\ benefit\ perk|generous\ racquetball\ pass\ benefits\ perk|paid\ racquetball\ pass\ benefit\ program|paid\ racquetball\ pass\ benefits\ program|paid\ racquetball\ pass\ benefit\ plan|paid\ racquetball\ pass\ benefits\ plan|paid\ racquetball\ pass\ benefit\ package|paid\ racquetball\ pass\ benefits\ package|paid\ racquetball\ pass\ benefit\ scheme|paid\ racquetball\ pass\ benefits\ scheme|paid\ racquetball\ pass\ benefit\ perk|paid\ racquetball\ pass\ benefits\ perk|includes\ racquetball\ pass\ benefit\ program|includes\ racquetball\ pass\ benefits\ program|includes\ racquetball\ pass\ benefit\ plan|includes\ racquetball\ pass\ benefits\ plan|includes\ racquetball\ pass\ benefit\ package|includes\ racquetball\ pass\ benefits\ package|includes\ racquetball\ pass\ benefit\ scheme|includes\ racquetball\ pass\ benefits\ scheme|includes\ racquetball\ pass\ benefit\ perk|includes\ racquetball\ pass\ benefits\ perk|with\ racquetball\ pass\ benefit\ program|with\ racquetball\ pass\ benefits\ program|with\ racquetball\ pass\ benefit\ plan|with\ racquetball\ pass\ benefits\ plan|with\ racquetball\ pass\ benefit\ package|with\ racquetball\ pass\ benefits\ package|with\ racquetball\ pass\ benefit\ scheme|with\ racquetball\ pass\ benefits\ scheme|with\ racquetball\ pass\ benefit\ perk|with\ racquetball\ pass\ benefits\ perk|racquetball\ pass\ benefit\ for\ fiances|racquetball\ pass\ benefits\ for\ fiances|racquetball\ pass\ benefit\ for\ fiancees|racquetball\ pass\ benefits\ for\ fiancees|racquetball\ pass\ benefit\ for\ roommates|racquetball\ pass\ benefits\ for\ roommates|racquetball\ pass\ benefit\ for\ housemates|racquetball\ pass\ benefits\ for\ housemates|racquetball\ pass\ benefit\ for\ neighbors|racquetball\ pass\ benefits\ for\ neighbors|racquetball\ pass\ benefit\ for\ neighbours|racquetball\ pass\ benefits\ for\ neighbours|racquetball\ pass\ benefit\ for\ guests|racquetball\ pass\ benefits\ for\ guests|racquetball\ pass\ benefit\ for\ visitors|racquetball\ pass\ benefits\ for\ visitors|racquetball\ pass\ benefit\ lounge|racquetball\ pass\ benefits\ lounge|racquetball\ pass\ benefit\ room|racquetball\ pass\ benefits\ room|racquetball\ pass\ benefit\ space|racquetball\ pass\ benefits\ space|racquetball\ pass\ benefit\ area|racquetball\ pass\ benefits\ area|racquetball\ pass\ benefit\ zone|racquetball\ pass\ benefits\ zone|racquetball\ pass\ benefit\ corner|racquetball\ pass\ benefits\ corner|racquetball\ pass\ benefit\ hub|racquetball\ pass\ benefits\ hub|racquetball\ pass\ benefit\ club|racquetball\ pass\ benefits\ club|racquetball\ pass\ benefit\ \$4000|racquetball\ pass\ benefits\ \$4000|racquetball\ pass\ benefit\ worth\ \$4000|racquetball\ pass\ benefits\ worth\ \$4000|racquetball\ pass\ benefit\ up\ to\ \$4000|racquetball\ pass\ benefits\ up\ to\ \$4000|racquetball\ pass\ benefit\ \$725|racquetball\ pass\ benefits\ \$725|racquetball\ pass\ benefit\ \$775|racquetball\ pass\ benefits\ \$775|racquetball\ pass\ benefit\ every\ fortnight|racquetball\ pass\ benefits\ every\ fortnight|racquetball\ pass\ benefit\ fortnightly|racquetball\ pass\ benefits\ fortnightly|racquetball\ pass\ benefit\ biweekly|racquetball\ pass\ benefits\ biweekly|racquetball\ pass\ benefit\ every\ two\ weeks|racquetball\ pass\ benefits\ every\ two\ weeks|racquetball\ pass\ benefit\ every\ two\ months|racquetball\ pass\ benefits\ every\ two\ months|racquetball\ pass\ benefit\~|racquetball\ pass\ benefits\~|racquetball\ pass\ benefit\*|racquetball\ pass\ benefits\*|racquetball\ pass\ benefit\ for\ landlords|racquetball\ pass\ benefits\ for\ landlords|racquetball\ pass\ benefit\ for\ landladies|racquetball\ pass\ benefits\ for\ landladies|racquetball\ pass\ benefit\ for\ tenants|racquetball\ pass\ benefits\ for\ tenants|racquetball\ pass\ benefit\ for\ renters|racquetball\ pass\ benefits\ for\ renters|racquetball\ pass\ benefit\ for\ homeowners|racquetball\ pass\ benefits\ for\ homeowners|racquetball\ pass\ benefit\ for\ residents|racquetball\ pass\ benefits\ for\ residents|racquetball\ pass\ benefit\ for\ occupants|racquetball\ pass\ benefits\ for\ occupants|racquetball\ pass\ benefit\ for\ dwellers|racquetball\ pass\ benefits\ for\ dwellers|racquetball\ pass\ benefit\ for\ lodgers|racquetball\ pass\ benefits\ for\ lodgers|racquetball\ pass\ benefit\ for\ boarders|racquetball\ pass\ benefits\ for\ boarders|racquetball\ pass\ benefit\ arena|racquetball\ pass\ benefits\ arena|racquetball\ pass\ benefit\ stadium|racquetball\ pass\ benefits\ stadium|racquetball\ pass\ benefit\ venue|racquetball\ pass\ benefits\ venue|racquetball\ pass\ benefit\ campus|racquetball\ pass\ benefits\ campus|racquetball\ pass\ benefit\ facility|racquetball\ pass\ benefits\ facility|racquetball\ pass\ benefit\ complex|racquetball\ pass\ benefits\ complex|racquetball\ pass\ benefit\ pavilion|racquetball\ pass\ benefits\ pavilion|racquetball\ pass\ benefit\ terrace|racquetball\ pass\ benefits\ terrace|racquetball\ pass\ benefit\ balcony|racquetball\ pass\ benefits\ balcony|racquetball\ pass\ benefit\ deck|racquetball\ pass\ benefits\ deck|racquetball\ pass\ benefit\ patio|racquetball\ pass\ benefits\ patio|racquetball\ pass\ benefit\ \$4500|racquetball\ pass\ benefits\ \$4500|racquetball\ pass\ benefit\ worth\ \$4500|racquetball\ pass\ benefits\ worth\ \$4500|racquetball\ pass\ benefit\ up\ to\ \$4500|racquetball\ pass\ benefits\ up\ to\ \$4500|racquetball\ pass\ benefit\ \$825|racquetball\ pass\ benefits\ \$825|racquetball\ pass\ benefit\ \$875|racquetball\ pass\ benefits\ \$875|racquetball\ pass\ benefit\ each\ quarter|racquetball\ pass\ benefits\ each\ quarter|racquetball\ pass\ benefit\ per\ quarter|racquetball\ pass\ benefits\ per\ quarter|racquetball\ pass\ benefit\ every\ semester|racquetball\ pass\ benefits\ every\ semester|racquetball\ pass\ benefit\ each\ semester|racquetball\ pass\ benefits\ each\ semester|racquetball\ pass\ benefit\ per\ semester|racquetball\ pass\ benefits\ per\ semester|racquetball\ pass\ benefit\ every\ trimester|racquetball\ pass\ benefits\ every\ trimester|racquetball\ pass\ benefit\^|racquetball\ pass\ benefits\^|racquetball\ pass\ benefit\#|racquetball\ pass\ benefits\#|racquetball\ pass\ benefit@|racquetball\ pass\ benefits@|•racquetball\ pass\ benefit|•racquetball\ pass\ benefits|\*\ racquetball\ pass\ benefit|\*\ racquetball\ pass\ benefits|>\ racquetball\ pass\ benefit|>\ racquetball\ pass\ benefits|—\ racquetball\ pass\ benefit|—\ racquetball\ pass\ benefits|–\ racquetball\ pass\ benefit|–\ racquetball\ pass\ benefits|enjoy\ racquetball\ pass\ benefit|enjoy\ racquetball\ pass\ benefits|enjoy\ racquetball\ pass\ benefit\ program|enjoy\ racquetball\ pass\ benefits\ program|get\ racquetball\ pass\ benefit|get\ racquetball\ pass\ benefits|get\ racquetball\ pass\ benefit\ program|get\ racquetball\ pass\ benefits\ program|receive\ racquetball\ pass\ benefit|receive\ racquetball\ pass\ benefits|receive\ racquetball\ pass\ benefit\ program|receive\ racquetball\ pass\ benefits\ program|offering\ racquetball\ pass\ benefit|offering\ racquetball\ pass\ benefits|offering\ racquetball\ pass\ benefit\ program|offering\ racquetball\ pass\ benefits\ program|providing\ racquetball\ pass\ benefit|providing\ racquetball\ pass\ benefits|providing\ racquetball\ pass\ benefit\ program|providing\ racquetball\ pass\ benefits\ program|featuring\ racquetball\ pass\ benefit|featuring\ racquetball\ pass\ benefits|featuring\ racquetball\ pass\ benefit\ program|featuring\ racquetball\ pass\ benefits\ program|racquetball\ pass\ benefit\ \&\ rewards|racquetball\ pass\ benefits\ \&\ rewards|racquetball\ pass\ benefit\ \+\ rewards|racquetball\ pass\ benefits\ \+\ rewards|racquetball\ pass\ benefit\ \&\ savings|racquetball\ pass\ benefits\ \&\ savings|racquetball\ pass\ benefit\ \+\ savings|racquetball\ pass\ benefits\ \+\ savings|racquetball\ pass\ benefit\ \&\ discounts|racquetball\ pass\ benefits\ \&\ discounts|racquetball\ pass\ benefit\ \+\ discounts|racquetball\ pass\ benefits\ \+\ discounts|‹racquetball\ pass\ benefit›|‹racquetball\ pass\ benefits›|„racquetball\ pass\ benefit“|„racquetball\ pass\ benefits“|〈racquetball\ pass\ benefit〉|〈racquetball\ pass\ benefits〉|​racquetball\ pass\ benefit|​racquetball\ pass\ benefits|racquetball\ pass\ benefit​|racquetball\ pass\ benefits​|⁠racquetball\ pass\ benefit|⁠racquetball\ pass\ benefits|racquetball\ pass\ benefit⁠|racquetball\ pass\ benefits⁠|﻿racquetball\ pass\ benefit|﻿racquetball\ pass\ benefits|racquetball\ pass\ benefit﻿|racquetball\ pass\ benefits﻿|great\ racquetball\ pass\ benefit|great\ racquetball\ pass\ benefits|great\ racquetball\ pass\ benefit\ program|discounted\ racquetball\ pass\ benefit|discounted\ racquetball\ pass\ benefits|discounted\ racquetball\ pass\ benefit\ program|employer\-paid\ racquetball\ pass\ benefit|employer\-paid\ racquetball\ pass\ benefits|employer\-paid\ racquetball\ pass\ benefit\ program|company\-paid\ racquetball\ pass\ benefit|company\-paid\ racquetball\ pass\ benefits|company\-paid\ racquetball\ pass\ benefit\ program|exclusive\ racquetball\ pass\ benefit|exclusive\ racquetball\ pass\ benefits|exclusive\ racquetball\ pass\ benefit\ program|premium\ racquetball\ pass\ benefit|premium\ racquetball\ pass\ benefits|premium\ racquetball\ pass\ benefit\ program|racquetball\ pass\ benefit\ after\ probation|racquetball\ pass\ benefits\ after\ probation|racquetball\ pass\ benefit\ for\ part\-time\ employees|racquetball\ pass\ benefits\ for\ part\-time\ employees|racquetball\ pass\ benefit\ for\ full\-time\ employees|racquetball\ pass\ benefits\ for\ full\-time\ employees|racquetball\ pass\ benefit\?\?|racquetball\ pass\ benefits\?\?|racquetball\ pass\ benefits!\?|racquetball\ pass\ benefit\ for\ customers|racquetball\ pass\ benefits\ for\ customers|racquetball\ pass\ benefit\ for\ clients|racquetball\ pass\ benefits\ for\ clients|racquetball\ pass\ benefits\ for\ members|racquetball\ pass\ benefit\ for\ subscribers|racquetball\ pass\ benefits\ for\ subscribers|racquetball\ pass\ benefit\ for\ patrons|racquetball\ pass\ benefits\ for\ patrons|racquetball\ pass\ benefit\ for\ shoppers|racquetball\ pass\ benefits\ for\ shoppers|racquetball\ pass\ benefit\ for\ buyers|racquetball\ pass\ benefits\ for\ buyers|racquetball\ pass\ benefit\ for\ users|racquetball\ pass\ benefits\ for\ users|racquetball\ pass\ benefit\ studio|racquetball\ pass\ benefits\ studio|racquetball\ pass\ benefit\ gymnasium|racquetball\ pass\ benefits\ gymnasium|racquetball\ pass\ benefit\ courtyard|racquetball\ pass\ benefits\ courtyard|racquetball\ pass\ benefit\ garden|racquetball\ pass\ benefits\ garden|racquetball\ pass\ benefit\ rooftop|racquetball\ pass\ benefits\ rooftop|racquetball\ pass\ benefit\ clubhouse|racquetball\ pass\ benefits\ clubhouse|racquetball\ pass\ benefit\ lodge|racquetball\ pass\ benefits\ lodge|racquetball\ pass\ benefit\ resort|racquetball\ pass\ benefits\ resort|racquetball\ pass\ benefit\ \$5000|racquetball\ pass\ benefits\ \$5000|racquetball\ pass\ benefit\ worth\ \$5000|racquetball\ pass\ benefits\ worth\ \$5000|racquetball\ pass\ benefit\ up\ to\ \$5000|racquetball\ pass\ benefits\ up\ to\ \$5000|racquetball\ pass\ benefit\ \$925|racquetball\ pass\ benefits\ \$925|racquetball\ pass\ benefit\ \$975|racquetball\ pass\ benefits\ \$975|racquetball\ pass\ benefit\ per\ annum|racquetball\ pass\ benefits\ per\ annum|racquetball\ pass\ benefit\ each\ trimester|racquetball\ pass\ benefits\ each\ trimester|racquetball\ pass\ benefit\ per\ trimester|racquetball\ pass\ benefits\ per\ trimester|racquetball\ pass\ benefit\ every\ academic\ year|racquetball\ pass\ benefits\ every\ academic\ year|racquetball\ pass\ benefit\ each\ academic\ year|racquetball\ pass\ benefits\ each\ academic\ year|claim\ racquetball\ pass\ benefit|claim\ racquetball\ pass\ benefits|redeem\ racquetball\ pass\ benefit|redeem\ racquetball\ pass\ benefits|unlock\ racquetball\ pass\ benefit|unlock\ racquetball\ pass\ benefits|access\ racquetball\ pass\ benefit|access\ racquetball\ pass\ benefits|explore\ racquetball\ pass\ benefit|explore\ racquetball\ pass\ benefits|discover\ racquetball\ pass\ benefit|discover\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ \&\ bonuses|racquetball\ pass\ benefits\ \&\ bonuses|racquetball\ pass\ benefit\ \+\ bonuses|racquetball\ pass\ benefits\ \+\ bonuses|racquetball\ pass\ benefit\ \&\ offers|racquetball\ pass\ benefits\ \&\ offers|racquetball\ pass\ benefit\ \+\ offers|racquetball\ pass\ benefits\ \+\ offers|racquetball\ pass\ benefit\ \&\ deals|racquetball\ pass\ benefits\ \&\ deals|racquetball\ pass\ benefit\ \+\ deals|racquetball\ pass\ benefits\ \+\ deals|《racquetball\ pass\ benefit》|《racquetball\ pass\ benefits》|「racquetball\ pass\ benefit」|「racquetball\ pass\ benefits」|【racquetball\ pass\ benefit】|【racquetball\ pass\ benefits】|racquetball\ pass\ benefit%|racquetball\ pass\ benefits%|amazing\ racquetball\ pass\ benefit|amazing\ racquetball\ pass\ benefits|amazing\ racquetball\ pass\ benefit\ program|wonderful\ racquetball\ pass\ benefit|wonderful\ racquetball\ pass\ benefits|wonderful\ racquetball\ pass\ benefit\ program|outstanding\ racquetball\ pass\ benefit|outstanding\ racquetball\ pass\ benefits|outstanding\ racquetball\ pass\ benefit\ program|exceptional\ racquetball\ pass\ benefit|exceptional\ racquetball\ pass\ benefits|exceptional\ racquetball\ pass\ benefit\ program|special\ racquetball\ pass\ benefit|special\ racquetball\ pass\ benefits|special\ racquetball\ pass\ benefit\ program|unique\ racquetball\ pass\ benefit|unique\ racquetball\ pass\ benefits|unique\ racquetball\ pass\ benefit\ program|\$200\ racquetball\ pass\ benefit|\$200\ racquetball\ pass\ benefits|\$500\ racquetball\ pass\ benefit|\$500\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ up\ to\ \$500|racquetball\ pass\ benefits\ up\ to\ \$500|racquetball\ pass\ benefit\ on\ fridays|racquetball\ pass\ benefits\ on\ fridays|racquetball\ pass\ benefit\ on\ weekends|racquetball\ pass\ benefits\ on\ weekends|racquetball\ pass\ benefit\ every\ friday|racquetball\ pass\ benefit\ each\ friday|racquetball\ pass\ benefit\ for\ athletes|racquetball\ pass\ benefits\ for\ athletes|racquetball\ pass\ benefit\ for\ players|racquetball\ pass\ benefits\ for\ players|racquetball\ pass\ benefit\ for\ coaches|racquetball\ pass\ benefits\ for\ coaches|racquetball\ pass\ benefit\ for\ referees|racquetball\ pass\ benefits\ for\ referees|racquetball\ pass\ benefit\ for\ spectators|racquetball\ pass\ benefits\ for\ spectators|racquetball\ pass\ benefit\ for\ fans|racquetball\ pass\ benefits\ for\ fans|racquetball\ pass\ benefit\ for\ supporters|racquetball\ pass\ benefits\ for\ supporters|racquetball\ pass\ benefit\ field|racquetball\ pass\ benefits\ field|racquetball\ pass\ benefit\ court|racquetball\ pass\ benefits\ court|racquetball\ pass\ benefit\ pitch|racquetball\ pass\ benefits\ pitch|racquetball\ pass\ benefit\ rink|racquetball\ pass\ benefits\ rink|racquetball\ pass\ benefit\ pool|racquetball\ pass\ benefits\ pool|racquetball\ pass\ benefit\ track|racquetball\ pass\ benefits\ track|racquetball\ pass\ benefit\ trail|racquetball\ pass\ benefits\ trail|racquetball\ pass\ benefit\ beach|racquetball\ pass\ benefits\ beach|racquetball\ pass\ benefit\ \$5500|racquetball\ pass\ benefits\ \$5500|racquetball\ pass\ benefit\ worth\ \$5500|racquetball\ pass\ benefits\ worth\ \$5500|racquetball\ pass\ benefit\ up\ to\ \$5500|racquetball\ pass\ benefits\ up\ to\ \$5500|racquetball\ pass\ benefit\ \$1025|racquetball\ pass\ benefits\ \$1025|racquetball\ pass\ benefit\ \$1075|racquetball\ pass\ benefits\ \$1075|racquetball\ pass\ benefit\ each\ season|racquetball\ pass\ benefits\ each\ season|racquetball\ pass\ benefit\ per\ season|racquetball\ pass\ benefits\ per\ season|racquetball\ pass\ benefit\ every\ term|racquetball\ pass\ benefits\ every\ term|racquetball\ pass\ benefit\ each\ term|racquetball\ pass\ benefits\ each\ term|racquetball\ pass\ benefit\ per\ term|racquetball\ pass\ benefits\ per\ term|join\ racquetball\ pass\ benefit|join\ racquetball\ pass\ benefits|try\ racquetball\ pass\ benefit|try\ racquetball\ pass\ benefits|book\ racquetball\ pass\ benefit|book\ racquetball\ pass\ benefits|reserve\ racquetball\ pass\ benefit|reserve\ racquetball\ pass\ benefits|schedule\ racquetball\ pass\ benefit|schedule\ racquetball\ pass\ benefits|attend\ racquetball\ pass\ benefit|attend\ racquetball\ pass\ benefits|racquetball\ pass\ benefit\ \&\ prizes|racquetball\ pass\ benefits\ \&\ prizes|racquetball\ pass\ benefit\ \+\ prizes|racquetball\ pass\ benefits\ \+\ prizes|racquetball\ pass\ benefit\ \&\ gifts|racquetball\ pass\ benefits\ \&\ gifts|racquetball\ pass\ benefit\ \+\ gifts|racquetball\ pass\ benefits\ \+\ gifts|racquetball\ pass\ benefit\ \&\ treats|racquetball\ pass\ benefits\ \&\ treats|racquetball\ pass\ benefit\ \+\ treats|racquetball\ pass\ benefits\ \+\ treats|〔racquetball\ pass\ benefit〕|〔racquetball\ pass\ benefits〕|『racquetball\ pass\ benefit』|『racquetball\ pass\ benefits』|racquetball\ pass\ benefit_|racquetball\ pass\ benefits_|racquetball\ pass\ benefit>|racquetball\ pass\ benefits>)[.!)]?$/.test(x));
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
