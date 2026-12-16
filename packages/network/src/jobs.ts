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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forro\ pass\ benefit|forro\ pass\ benefit\ program|forro\ pass\ provided\ benefit|forro\ pass\ allowance\ benefit|forro\ pass\ stipend\ benefit|forro\ pass\ coverage\ benefit|forro\ pass\ perk\ benefit\ program|forro\ pass\ access\ benefit\ program|forro\ pass\ benefit\ provided|employee\ forro\ pass\ benefit|forro\ pass\ benefit\ program\ provided|forro\ pass\ benefits|forro\ pass\ benefit\ included|forro\ pass\ benefit\ package|includes\ forro\ pass\ benefit|free\ forro\ pass\ benefit|forro\ pass\ benefit\-program|forro\-pass\ benefit\-program|forro\ pass\ benefit\ plan|forro\ pass\ benefit\ offered|forro\ pass\ benefits\ program|forro\ pass\-benefit|forro\-pass\ benefit|forro\-pass\-benefit|forro\ pass\-benefit\ program|forro\ pass\ benefits\ package|employee\ forro\ pass\ benefits|forro\ pass\ benefits\ included|forro\-pass\ benefits|forro\ pass\ benefits\ plan|forro\ pass\ benefits\ offered|includes\ forro\ pass\ benefits|free\ forro\ pass\ benefits|a\ forro\ pass\ benefit|the\ forro\ pass\ benefit|\(forro\ pass\ benefit\)|forro\ pass\ benefit\?|forro\ pass\ benefit:|forro\ pass\ benefits\ program\ provided|forro–pass\ benefit|a\ forro\ pass\ benefits|the\ forro\ pass\ benefits|free\ forro\ pass\ benefits\ program|includes\ forro\ pass\ benefit\ program|free\ forro\ pass\ benefit\ program|forro\ pass\ benefit\ available|forro\ pass\ benefits\ available|employee\ forro\ pass\ benefits\ program|our\ forro\ pass\ benefit|with\ forro\ pass\ benefit|forro\ pass–benefit|forro\ pass\ benefit\ for\ employees|forro\ pass\ benefits\ for\ employees|forro\ pass\ benefit\ for\ all\ employees|forro\ pass\ benefits\ for\ all\ employees|forro\ pass\ benefit\ for\ staff|forro\ pass\ benefits\ for\ staff|forro\ pass\ benefit\ for\ all\ staff|forro\ pass\ benefits\ for\ all\ staff|forro—pass\ benefit|forro\ pass—benefit|forro—pass\ benefits|forro\ pass—benefits|forro–pass\ benefits|forro\ pass–benefits|forro\ pass\-benefits|forro\-pass\-benefits|forro\ pass\-benefits\ program|forro\-pass\ benefits\ program|forro\-pass\ benefit\ program|forro\-pass\ benefit\ plan|forro\-pass\ benefits\ plan|forro\ pass\ benefit\ programs|forro\ pass\ benefits\ programs|forro\ pass\ benefits\-program|forro–pass\ benefit\ program|forro—pass\ benefit\ program|a\ forro\ pass\ benefit\ program|the\ forro\ pass\ benefit\ program|a\ forro\ pass\ benefits\ program|forro–pass–benefit|forro–pass–benefits|forro—pass—benefit|forro\ pass\ benefit\ for\ team|forro\ pass\ benefits\ for\ team|forro\ pass\ benefit\ for\ the\ team|forro\ pass\ benefits\ for\ the\ team|including\ forro\ pass\ benefit|including\ forro\ pass\ benefits|includes\ a\ forro\ pass\ benefit|includes\ the\ forro\ pass\ benefit|including\ a\ forro\ pass\ benefit|including\ the\ forro\ pass\ benefit|your\ forro\ pass\ benefit|forro\ pass\ benefit\ packages|forro\ pass\ benefit\ plans|forro\ pass\ benefits\ packages|forro\ pass\ benefits\ plans|forro\ pass\ benefit\ for\ everyone|forro\ pass\ benefits\ for\ everyone|forro\ pass\ benefit\ for\ members|forro\ pass\ benefit\ for\ workers|forro—pass—benefits|forro\ pass\ benefit\ for\ team\ members|forro\ pass\ benefits\ for\ team\ members|forro\ pass\ benefit\ for\ the\ team\ members|forro\ pass\ benefits\ for\ the\ team\ members|forro\ pass\ benefit\ for\ all\ team\ members|forro\ pass\ benefit\ for\ colleagues|forro\ pass\ benefits\ for\ colleagues|forro\ pass\ benefit\ for\ teammates|forro\ pass\ benefits\ for\ teammates|forro\ pass\ benefits\ for\ workers|forro\ pass\ benefit\ for\ all\ workers|forro\ pass\ benefit\ for\ personnel|forro\ pass\ benefits\ for\ personnel|forro\ pass\ benefits\ for\ all\ workers|forro\ pass\ benefits\ for\ all\ team\ members|forro\ pass\ benefit\ for\ all\ colleagues|forro\ pass\ benefits\ for\ all\ colleagues|forro\ pass\ benefit\ for\ all\ teammates|forro\ pass\ benefits\ for\ all\ teammates|forro\ pass\ benefit\ for\ all\ personnel|forro\ pass\ benefits\ for\ all\ personnel|forro\ pass\ benefits\ for\ all\ members|forro\ pass\ benefit\ for\ all\ members|forro\ pass\ benefit\ program\ for\ employees|forro\ pass\ benefits\ program\ for\ employees|forro\ pass\ benefit\ plan\ for\ staff|forro\ pass\ benefits\ plan\ for\ staff|forro\ pass\ benefit\ program\ for\ staff|forro\ pass\ benefit\ plan\ for\ employees|forro\ pass\ benefits\ program\ for\ staff|forro\ pass\ benefits\ plan\ for\ employees|forro\ pass\ benefit\ for\ our\ staff|forro\ pass\ benefits\ for\ our\ staff|forro\ pass\ benefit\ for\ our\ team|forro\ pass\ benefits\ for\ our\ team|forro\ pass\ benefit\ for\ our\ employees|employee\ forro\ pass\ benefit\ program|employee\ forro\ pass\ benefit\ plan|employees\ forro\ pass\ benefit\ program|staff\ forro\ pass\ benefit\ program|monthly\ forro\ pass\ benefit|monthly\ forro\ pass\ benefits|monthly\ forro\ pass\ benefit\ program|monthly\ forro\ pass\ benefits\ program|monthly\ forro\ pass\ benefit\ plan|monthly\ forro\ pass\ benefits\ plan|free\ forro\ pass\ benefit\ plan|free\ forro\ pass\ benefits\ plan|forro\ pass\ benefit\ plan\ provided|forro\ pass\ benefits\ plan\ provided|forro\ pass\ benefit\ package\ provided|our\ forro\ pass\ benefits|forro\-pass\ benefit\ for\ staff|forro\-pass\ benefits\ for\ staff|forro\-pass\ benefit\ for\ employees|forro\-pass\ benefit\ for\ team|forro\-pass\ benefit\ for\ all\ employees|forro\-pass\ benefit\ for\ all\ staff|forro\ pass\ benefit\ for\ contractors|forro\ pass\ benefits\ for\ contractors|forro\ pass\ benefit\ scheme|forro\ pass\ benefits\ scheme|a\ forro\-pass\-benefit|a\ forro\-pass\ benefit|a\ forro\ pass\-benefit|the\ forro\-pass\-benefit|the\ forro\-pass\ benefits|the\ forro\ pass\-benefits|the\ forro\-pass\-benefits|forro\-pass\ benefits\ programs|forro\-pass\-benefits\ programs|forro\ pass\-benefits\ programs|annual\ forro\ pass\ benefit|annual\ forro\ pass\ benefits|annual\ forro\ pass\ benefit\ program|annual\ forro\ pass\ benefit\ plan|forro\ pass\ benefit\ for\ interns|forro\ pass\ benefits\ for\ interns|forro\ pass\ benefit\ program\ for\ interns|generous\ forro\ pass\ benefit|generous\ forro\ pass\ benefits|forro\ pass\ benefit\ for\ you|forro\ pass\ benefits\ for\ you|with\ a\ forro\ pass\ benefit|with\ a\ forro\ pass\ benefits|forro\ pass\ benefit\ program\ for\ team|forro\ pass\ benefits\ program\ for\ team|forro\ pass\ benefit\ plan\ for\ team|forro\ pass\ benefits\ plan\ for\ team|forro\ pass\ benefit\ program\ for\ the\ team|forro\ pass\ benefit\ plan\ for\ the\ team|forro\ pass\ benefit\ program\ for\ our\ team|forro\ pass\ benefit\ plan\ for\ our\ team|forro\ pass\ benefit\ package\ for\ team|forro\ pass\ benefits\ package\ for\ team|forro\ pass\ benefit\ programs\ for\ team|forro\ pass\ benefit\ plans\ for\ team|forro\ pass\ benefit\ for\ new\ hires|forro\ pass\ benefits\ for\ new\ hires|forro\ pass\ benefit\ program\ for\ new\ hires|quarterly\ forro\ pass\ benefit|quarterly\ forro\ pass\ benefits|quarterly\ forro\ pass\ benefit\ program|quarterly\ forro\ pass\ benefit\ plan|forro\ passs\ benefit|forro\ passs\ benefits|forro\ pass\ benefit\ monthly|forro\ pass\ benefits\ monthly|wellness\ forro\ pass\ benefit|forro\ pass\ benefit\.\.\.|forro\ pass\ benefit\ program\ for\ all\ employees|forro\ pass\ benefit\ plan\ for\ all\ staff|forro\ pass\ benefit\ package\ for\ employees|forro\ pass\ benefit\ program\ for\ contractors|forro\ pass\ benefit\ scheme\ for\ employees|forro\ pass\ benefit\ available\ for\ employees|forro\ pass\ benefit\ included\ for\ staff|forro\ pass\ benefit\ stipend|forro\ pass\ benefit\ of\ \$100|forro\ pass\ benefits\ program\ for\ all\ employees|forro\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ forro\ pass\ benefit|free\ monthly\ forro\ pass\ benefits|monthly\ free\ forro\ pass\ benefit|free\ weekly\ forro\ pass\ benefit|free\ annual\ forro\ pass\ benefit|free\ quarterly\ forro\ pass\ benefit|weekly\ forro\ pass\ benefit|weekly\ forro\ pass\ benefits|daily\ forro\ pass\ benefit|daily\ forro\ pass\ benefits|generous\ forro\ pass\ benefit\ program|generous\ forro\ pass\ benefits\ program|generous\ forro\ pass\ benefit\ plan|generous\ forro\ pass\ benefit\ package|monthly\ forro\ pass\ benefit\ package|monthly\ forro\ pass\ benefits\ package|annual\ forro\ pass\ benefit\ package|quarterly\ forro\ pass\ benefit\ package|weekly\ forro\ pass\ benefit\ package|monthly\ forro\ pass\ stipend\ benefit|forro\ pass\ benefit\ entitlement|forro\ pass\ benefits\ entitlement|forro\ pass\ benefit\ offer|forro\ pass\ benefits\ offer|forro\ pass\ benefit\ perk|forro\ pass\ benefits\ perk|forro\ pass\ benefit\ available\ for\ staff|forro\ pass\ benefit\ \(included\)|forro\ pass\ benefits\ \(included\)|free\ forro\ pass\ benefit\ for\ staff|free\ forro\ pass\ benefits\ for\ staff|free\ forro\ pass\ benefit\ for\ employees|free\ forro\ pass\ benefits\ for\ employees|free\ forro\ pass\ benefit\ for\ team|free\ forro\ pass\ benefit\ for\ all\ staff|free\ forro\ pass\ benefit\ for\ our\ staff|free\ forro\ pass\ benefit\ for\ our\ team|our\ forro\ pass\ benefit\ program|our\ forro\ pass\ benefits\ program|our\ forro\ pass\ benefit\ plan|our\ forro\ pass\ benefits\ plan|our\ forro\ pass\ benefit\ package|our\ forro\ pass\ benefits\ package|your\ forro\ pass\ benefit\ program|your\ forro\ pass\ benefit\ plan|forro\ pass\ benefit\ for\ remote\ staff|forro\ pass\ benefits\ for\ remote\ staff|forro\ pass\ benefit\ for\ remote\ employees|forro\ pass\ benefits\ for\ remote\ employees|forro\ pass\ benefit\ for\ remote\ team|forro\ pass\ benefit\ for\ remote\ workers|forro\ pass\ benefit\ for\ remote\ team\ members|remote\ forro\ pass\ benefit|remote\ forro\ pass\ benefits|remote\ forro\ pass\ benefit\ program|forro\ pass\ benefit\ for\ hybrid\ staff|forro\ pass\ benefit\ for\ hybrid\ employees|hybrid\ forro\ pass\ benefit|forro\ pass\ benefit\ for\ on\-site\ staff|staff\ forro\ pass\ benefit|staff\ forro\ pass\ benefits|forro\ pass\ benefit\ schemes|forro\ pass\ benefits\ schemes|forro\ pass\ benefit\ of\ \$50|forro\ pass\ benefits\ of\ \$50|forro\ pass\ benefit\ of\ \$25|forro\ pass\ benefit\ of\ \$200|monthly\ free\ forro\ pass\ benefits|free\ monthly\ forro\ pass\ benefit\ program|with\ forro\ pass\ benefits|with\ the\ forro\ pass\ benefit|with\ the\ forro\ pass\ benefits|our\ forro\ pass\ benefit\ for\ staff|our\ forro\ pass\ benefits\ for\ staff|our\ forro\ pass\ benefit\ for\ employees|our\ forro\ pass\ benefit\ for\ team|your\ forro\ pass\ benefit\ for\ staff|forro\ pass\ benefits\ provided|forro\ pass\ benefit\ provided\ for\ staff|weekly\ forro\ pass\ benefit\ program|weekly\ forro\ pass\ benefits\ program|weekly\ forro\ pass\ benefit\ plan|daily\ forro\ pass\ benefit\ program|forro\ pass\ benefit\ for\ part\-timers|forro\ pass\ benefits\ for\ part\-timers|forro\ pass\ benefit\ for\ part\-time\ staff|forro\ pass\ benefit\ for\ full\-time\ staff|complimentary\ forro\ pass\ benefit|complimentary\ forro\ pass\ benefits|forro\ pass\ benefit\ for\ vendors|forro\ pass\ benefits\ for\ vendors|forro\ pass\ benefit\ onsite|forro\ pass\ benefits\ onsite|forro\ pass\ benefit\ on\-site|forro\ pass\ benefit\ for\ seasonal\ staff|forro\ pass\ benefits\ for\ seasonal\ staff|forro\ pass\ benefit\ for\ temporary\ staff|forro\ pass\ benefits\ for\ temporary\ staff|forro\ pass\ benefit\ for\ contract\ staff|forro\ pass\ benefits\ for\ contract\ staff|forro\ pass\ benefits\ for\ on\-site\ staff|forro\ pass\ benefits\ for\ on\-site\ employees|forro\ pass\ benefits\ for\ hybrid\ staff|forro\ pass\ benefits\ for\ hybrid\ employees|forro\ pass\ benefit\ for\ hybrid\ team|forro\ pass\ benefits\ for\ hybrid\ team|forro\ pass\ benefits\ for\ remote\ workers|forro\ pass\ benefit\ for\ on\-site\ team|forro\ pass\ benefits\ for\ on\-site\ team|forro\ pass\ benefit\ for\ on\-site\ workers|forro\ pass\ benefits\ for\ on\-site\ workers|forro\ pass\ benefit\ included\ for\ everyone|forro\ pass\ benefits\ included\ for\ everyone|forro\ pass\ benefit\ \(free\)|forro\ pass\ benefits\ \(free\)|forro\ pass\ benefit\ for\ seasonal\ employees|forro\ pass\ benefit\ for\ temporary\ employees|seasonal\ forro\ pass\ benefit|temporary\ forro\ pass\ benefit|forro\ pass\ benefit\ for\ seasonal\ workers|forro\ pass\ benefits\ for\ seasonal\ workers|forro\ pass\ benefit\ for\ contract\ workers|forro\ pass\ benefits\ for\ contract\ workers|forro\ pass\ benefit\ for\ hybrid\ workers|forro\ pass\ benefits\ for\ hybrid\ workers|forro\ pass\ benefit\ options|forro\ pass\ benefits\ options|forro\ pass\ benefit\ option|forro\ pass\ benefit\ for\ volunteers|forro\ pass\ benefits\ for\ volunteers|forro\ pass\ benefits\?|forro\ pass\ benefits:|forro\ pass\ benefits\.|forro\ pass\ benefits!|forro\ pass\ benefits\)|forro\ pass\ benefit\ included\ for\ all|employees\ forro\ pass\ benefit|employees\ forro\ pass\ benefits|a\ forro\ pass\ benefit\ for\ employees|a\ forro\ pass\ benefit\ for\ staff|the\ forro\ pass\ benefit\ for\ employees|the\ forro\ pass\ benefit\ for\ staff|forro\ pass\ benefit\ for\ the\ whole\ team|forro\ pass\ benefits\ for\ the\ whole\ team|forro\ pass\ benefit\ for\ everybody|forro\ pass\ benefits\ for\ everybody|paid\ forro\ pass\ benefit|paid\ forro\ pass\ benefits|forro\ pass\ benefit\ reimbursement|forro\ pass\ benefits\ reimbursement|forro\ pass\ benefit\ for\ new\ staff|forro\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ forro\ pass\ benefit|includes\ generous\ forro\ pass\ benefit|forro\ pass\ benefit\ for\ new\ employees|forro\ pass\ benefits\ for\ new\ employees|forro\ pass\ benefit\ for\ all|forro\ pass\ benefits\ for\ all|forro\ pass\ benefit\ for\ the\ staff|forro\ pass\ benefits\ for\ the\ staff|forro\ pass\ benefit\ for\ the\ employees|forro\ pass\ benefits\ for\ the\ employees|forro\ pass\ benefit\ for\ people|forro\ pass\ benefits\ for\ people|forro\ pass\ benefit\ for\ the\ office|forro\ pass\ benefits\ for\ the\ office|offers\ forro\ pass\ benefit|offers\ forro\ pass\ benefits|forro\ pass\ benefit\ at\ no\ cost|forro\ pass\ benefits\ at\ no\ cost|forro\ pass\ benefit\ annually|forro\ pass\ benefits\ annually|forro\ pass\ benefit\ yearly|forro\ pass\ benefits\ yearly|forro\ pass\ benefit\ for\ staff\ members|forro\ pass\ benefits\ for\ staff\ members|forro\ pass\ benefit\ of\ \$75|forro\ pass\ benefit\ of\ \$150|forro\ pass\ benefit\ of\ \$1000|yearly\ forro\ pass\ benefit|yearly\ forro\ pass\ benefits|we\ offer\ a\ forro\ pass\ benefit|we\ offer\ forro\ pass\ benefit|forro\ pass\ benefit\ applies|forro\ pass\ benefits\ apply|forro\ pass\ benefit\ eligibility|forro\ pass\ benefits\ eligibility|forro\ pass\ benefit\ for\ freelancers|forro\ pass\ benefits\ for\ freelancers|forro\ pass\ benefit\ for\ gig\ workers|forro\ pass\ benefit\ for\ shift\ workers|forro\ pass\ benefit\ for\ night\ staff|forro\ pass\ benefit\ for\ weekend\ staff|forro\ pass\ benefit\ for\ hourly\ staff|forro\ pass\ benefit\ for\ managers|forro\ pass\ benefit\ for\ directors|forro\ pass\ benefit\ for\ drivers|forro\ pass\ benefit\ for\ nurses|forro\ pass\ benefit\ for\ trainees|forro\ pass\ benefit\ for\ part\-time\ workers|forro\ pass\ benefits\ for\ part\-time\ workers|forro\ pass\ benefit\ for\ full\-time\ workers|forro\ pass\ benefits\ for\ full\-time\ workers|forro\ pass\ benefit\ for\ our\ contractors|forro\ pass\ benefits\ for\ our\ contractors|forro\ pass\ benefit\ of\ \$250|forro\ pass\ benefit\ of\ \$300|forro\ pass\ benefit\ worth\ \$100|forro\ pass\ benefit\ worth\ \$500|forro\ pass\ benefit\ up\ to\ \$100|forro\ pass\ benefits\ up\ to\ \$100|forro\ pass\ benefit\ \(monthly\)|forro\ pass\ benefits\ \(monthly\)|forro\ pass\ benefit\ \(remote\)|forro\ pass\ benefit\ \(for\ employees\)|forro\ pass\ benefit\ subsidy|forro\ pass\ benefit\ discount|forro\ pass\ benefit\ voucher|subsidized\ forro\ pass\ benefit|subsidized\ forro\ pass\ benefits|company\ forro\ pass\ benefit|company\ forro\ pass\ benefits|forro\ pass\ benefit\ –\ program|forro\ pass\ benefit\ –\ included|forro\ pass\ benefit!!|forro\ pass\ benefits!!|forro\ pass\ benefit!\?|forro\ pass\ benefit\ for\ students|forro\ pass\ benefits\ for\ students|forro\ pass\ benefit\ for\ learners|forro\ pass\ benefits\ for\ learners|forro\ pass\ benefit\ for\ pupils|forro\ pass\ benefit\ for\ teachers|forro\ pass\ benefit\ for\ parents|forro\ pass\ benefit\ for\ graduates|forro\ pass\ benefit\ for\ alumni|forro\ pass\ benefit\ for\ a\ student|student\ forro\ pass\ benefit|student\ forro\ pass\ benefits|forro\ pass\ benefit\ credit|forro\ pass\ benefits\ credit|forro\ pass\ benefit\ credits|forro\ pass\ benefit\ worth\ \$250|forro\ pass\ benefits\ worth\ \$250|forro\ pass\ benefit\ worth\ \$50|forro\ pass\ benefit\ worth\ \$200|forro\ pass\ benefit\ worth\ \$75|forro\ pass\ benefit\ worth\ \$150|forro\ pass\ benefit\ of\ \$500|forro\ pass\ benefits\ of\ \$500|forro\ pass\ benefit\ up\ to\ \$250|forro\ pass\ benefits\ up\ to\ \$250|forro\ pass\ benefit\ allowance|forro\ pass\ benefits\ allowance|forro\ pass\ benefit\ cashback|forro\ pass\ benefit\ rebate|forro\ pass\ benefit\ refund|forro\ pass\ benefit\-programs|forro\ pass\ benefits\-programs|forro\ pass\ benefit\-plans|forro\ pass\ benefit\-packages|forro\ pass\ benefit–program|forro\ pass\ benefit–programs|forro\ pass\ benefit–plan|forro\ pass\ benefit–plans|forro\ pass\ benefit–package|forro\ pass\ benefit–packages|forro\ pass\ benefits–program|forro\ pass\ benefits–programs|forro\ pass\ benefit—program|forro\ pass\ benefit—programs|forro\ pass\ benefit—plan|forro\ pass\ benefit—package|forro\ pass\ benefit\ \(staff\)|forro\ pass\ benefits\ \(staff\)|forro\ pass\ benefit\ \(employees\)|forro\ pass\ benefit\ \(team\)|forro\ pass\ benefit\ \(all\ staff\)|forro\ pass\ benefit\ \(everyone\)|forro\ pass\ benefit\ \(for\ staff\)|no\ forro\ pass\ benefit|no\ forro\ pass\ benefits|forro\ pass\ benefit\ policy|forro\ pass\ benefits\ policy|forro\ pass\ benefit\ policies|forro\ pass\ benefits–plan|forro\ pass\ benefits–plans|forro\ pass\ benefits–package|forro\ pass\ benefits–packages|forro\ pass\ benefits—program|forro\ pass\ benefits—programs|forro\ pass\ benefits—plan|forro\ pass\ benefits—plans|forro\ pass\ benefits—package|forro\ pass\ benefits—packages|forro\ pass\ benefit—plans|forro\ pass\ benefit—packages|forro\ pass\ benefit\-perk|forro\ pass\ benefit\-perks|forro\ pass\ benefits\-perk|forro\ pass\ benefit\-scheme|forro\ pass\ benefit\-schemes|forro\ pass\ benefit\-option|forro\ pass\ benefit\-options|forro\ pass\ benefit\-policy|forro\ pass\ benefit\-policies|forro\ pass\ benefit\-entitlement|forro\ pass\ benefit\-reimbursement|forro\ pass\ benefit\-stipend|forro\ pass\ benefit\-allowance|a\ forro\ pass\ benefit\ plan|a\ forro\ pass\ benefit\ plans|a\ forro\ pass\ benefit\ package|a\ forro\ pass\ benefit\ packages|a\ forro\ pass\ benefits\ plan|a\ forro\ pass\ benefits\ package|a\ forro\ pass\ benefit\ perk|a\ forro\ pass\ benefit\ scheme|a\ forro\ pass\ benefit\ policy|the\ forro\ pass\ benefit\ plan|the\ forro\ pass\ benefit\ package|the\ forro\ pass\ benefits\ plan|the\ forro\ pass\ benefits\ package|the\ forro\ pass\ benefit\ perk|the\ forro\ pass\ benefit\ scheme|forro\ pass\ benefit\ today|forro\ pass\ benefits\ today|forro\ pass\ benefit\ now|forro\ pass\ benefits\ now|forro\ pass\ benefit\ plan\ today|forro\ pass\ benefit\ program\ today|forro\ pass\ benefit\ of\ \$400|forro\ pass\ benefits\ of\ \$400|forro\ pass\ benefit\ worth\ \$400|forro\ pass\ benefits\ worth\ \$400|forro\ pass\ benefit\ up\ to\ \$400|forro\ pass\ benefits\ up\ to\ \$400|forro\ pass\ benefit\ of\ \$600|forro\ pass\ benefits\ of\ \$600|forro\ pass\ benefit\ worth\ \$600|forro\ pass\ benefits\ worth\ \$600|forro\ pass\ benefit\ up\ to\ \$600|forro\ pass\ benefits\ up\ to\ \$600|forro\ pass\ benefit\ of\ \$800|forro\ pass\ benefits\ of\ \$800|forro\ pass\ benefit\ worth\ \$800|forro\ pass\ benefits\ worth\ \$800|forro\ pass\ benefit\ up\ to\ \$800|forro\ pass\ benefits\ up\ to\ \$800|forro\ pass\ benefit\ for\ dads|forro\ pass\ benefits\ for\ dads|forro\ pass\ benefit\ for\ fathers|forro\ pass\ benefits\ for\ fathers|forro\ pass\ benefits\ for\ parents|forro\ pass\ benefit\ for\ crew|forro\ pass\ benefits\ for\ crew|forro\ pass\ benefit\ for\ aides|forro\ pass\ benefits\ for\ aides|forro\ pass\ benefit\ for\ temps|forro\ pass\ benefits\ for\ temps|forro\ pass\ benefit\ for\ helpers|forro\ pass\ benefits\ for\ helpers|forro\ pass\ benefit\ for\ apprentices|forro\ pass\ benefits\ for\ apprentices|forro\ pass\ benefit\ for\ applicants|forro\ pass\ benefits\ for\ applicants|forro\ pass\ benefit\ for\ candidates|forro\ pass\ benefits\ for\ candidates|forro\ pass\ benefit\ for\ executives|forro\ pass\ benefits\ for\ executives|forro\ pass\ benefit\ bonus|forro\ pass\ benefits\ bonus|forro\ pass\ benefit\ grant|forro\ pass\ benefits\ grant|forro\ pass\ benefit\ points|forro\ pass\ benefits\ points|forro\ pass\ benefit\ reward|forro\ pass\ benefits\ reward|forro\ pass\ benefit\ coverage|forro\ pass\ benefits\ coverage|forro\ pass\ benefit\ fund|forro\ pass\ benefits\ fund|forro\ pass\ benefit\ support|forro\ pass\ benefits\ support|additional\ forro\ pass\ benefit|additional\ forro\ pass\ benefits|extra\ forro\ pass\ benefit|extra\ forro\ pass\ benefits|forro\ pass\ benefit\ \$400|forro\ pass\ benefits\ \$400|forro\ pass\ benefit\ \$600|forro\ pass\ benefits\ \$600|forro\ pass\ benefit\ \$800|forro\ pass\ benefits\ \$800|forro\ pass\ benefit\ \$900|forro\ pass\ benefits\ \$900|forro\ pass\ benefit\ of\ \$900|forro\ pass\ benefits\ of\ \$900|forro\ pass\ benefit\ worth\ \$900|forro\ pass\ benefits\ worth\ \$900|forro\ pass\ benefit\ up\ to\ \$900|forro\ pass\ benefits\ up\ to\ \$900|forro\ pass\ benefit\ for\ moms|forro\ pass\ benefits\ for\ moms|forro\ pass\ benefit\ for\ mothers|forro\ pass\ benefits\ for\ mothers|forro\ pass\ benefit\ for\ kids|forro\ pass\ benefits\ for\ kids|forro\ pass\ benefit\ for\ children|forro\ pass\ benefits\ for\ children|forro\ pass\ benefit\ for\ seniors|forro\ pass\ benefits\ for\ seniors|forro\ pass\ benefit\ for\ retirees|forro\ pass\ benefits\ for\ retirees|forro\ pass\ benefit\ for\ veterans|forro\ pass\ benefits\ for\ veterans|forro\ pass\ benefit\ for\ spouses|forro\ pass\ benefits\ for\ spouses|forro\ pass\ benefit\ for\ partners|forro\ pass\ benefits\ for\ partners|forro\ pass\ benefit\ for\ families|forro\ pass\ benefits\ for\ families|forro\ pass\ benefit\ for\ dependents|forro\ pass\ benefits\ for\ dependents|forro\ pass\ benefit\ card|forro\ pass\ benefits\ card|forro\ pass\ benefit\ pass|forro\ pass\ benefits\ pass|forro\ pass\ benefit\ access|forro\ pass\ benefits\ access|forro\ pass\ benefit\ entry|forro\ pass\ benefits\ entry|forro\ pass\ benefit\ \$1000|forro\ pass\ benefits\ \$1000|forro\ pass\ benefit\ worth\ \$1000|forro\ pass\ benefits\ worth\ \$1000|forro\ pass\ benefit\ up\ to\ \$1000|forro\ pass\ benefits\ up\ to\ \$1000|forro\ pass\ benefit\ \$125|forro\ pass\ benefits\ \$125|forro\ pass\ benefit\ \$175|forro\ pass\ benefits\ \$175|forro\ pass\ benefit\ for\ grandparents|forro\ pass\ benefits\ for\ grandparents|forro\ pass\ benefit\ for\ toddlers|forro\ pass\ benefits\ for\ toddlers|forro\ pass\ benefit\ for\ infants|forro\ pass\ benefits\ for\ infants|forro\ pass\ benefit\ for\ babies|forro\ pass\ benefits\ for\ babies|forro\ pass\ benefit\ for\ teens|forro\ pass\ benefits\ for\ teens|forro\ pass\ benefit\ for\ teenagers|forro\ pass\ benefits\ for\ teenagers|forro\ pass\ benefit\ for\ adults|forro\ pass\ benefits\ for\ adults|forro\ pass\ benefit\ for\ women|forro\ pass\ benefits\ for\ women|forro\ pass\ benefit\ for\ men|forro\ pass\ benefits\ for\ men|forro\ pass\ benefit\ for\ girls|forro\ pass\ benefits\ for\ girls|forro\ pass\ benefit\ for\ boys|forro\ pass\ benefits\ for\ boys|forro\ pass\ benefit\ ticket|forro\ pass\ benefits\ ticket|forro\ pass\ benefits\ voucher|forro\ pass\ benefit\ membership|forro\ pass\ benefits\ membership|forro\ pass\ benefit\ subscription|forro\ pass\ benefits\ subscription|forro\ pass\ benefit\ \$1500|forro\ pass\ benefits\ \$1500|forro\ pass\ benefit\ worth\ \$1500|forro\ pass\ benefits\ worth\ \$1500|forro\ pass\ benefit\ up\ to\ \$1500|forro\ pass\ benefits\ up\ to\ \$1500|forro\ pass\ benefit\ \$225|forro\ pass\ benefits\ \$225|forro\ pass\ benefit\ \$275|forro\ pass\ benefits\ \$275|forro\ pass\ benefit\ is\ included|forro\ pass\ benefits\ are\ included|forro\ pass\ benefit\ is\ provided|forro\ pass\ benefits\ are\ provided|forro\ pass\ benefit\ \-\ included|forro\ pass\ benefits\ \-\ included|forro\ pass\ benefit\ \-\ provided|forro\ pass\ benefits\ \-\ provided|a\ monthly\ forro\ pass\ benefit|a\ monthly\ forro\ pass\ benefits|the\ monthly\ forro\ pass\ benefit|forro\ pass\ benefit\ per\ month|forro\ pass\ benefits\ per\ month|forro\ pass\ benefit\ per\ year|forro\ pass\ benefits\ per\ year|forro\ pass\ benefit\ \(worth\ \$100\)|forro\ pass\ benefits\ \(worth\ \$100\)|forro\ pass\ benefit\ \&\ more|forro\ pass\ benefits\ \&\ more|forro\ pass\ benefit\ from\ day\ one|forro\ pass\ benefits\ from\ day\ one|forro\ pass\ benefit\ for\ every\ employee|forro\ pass\ benefits\ for\ every\ employee|forro\ pass\ benefit\ for\ each\ employee|forro\ pass\ benefits\ for\ each\ employee|forro\ pass\ benefit\ for\ every\ worker|forro\ pass\ benefits\ for\ every\ worker|forro\ pass\ benefit\ for\ each\ worker|forro\ pass\ benefits\ for\ each\ worker|forro\ pass\ benefit\ for\ employee|forro\ pass\ benefits\ for\ employee|forro\ pass\ benefit\ for\ worker|forro\ pass\ benefits\ for\ worker|forro\ pass\ benefit\ for\ all\ the\ staff|forro\ pass\ benefits\ for\ all\ the\ staff|forro\ pass\ benefit\ for\ all\ the\ employees|forro\ pass\ benefits\ for\ all\ the\ employees|forro\ pass\ benefit\ perks|forro\ pass\ benefits\ perks|forro\ pass\ benefit\ weekly|forro\ pass\ benefits\ weekly|forro\ pass\ benefit\ \$700|forro\ pass\ benefits\ \$700|forro\ pass\ benefit\ \$500|forro\ pass\ benefits\ \$500|forro\ pass\ benefit\ worth\ \$950|forro\ pass\ benefits\ worth\ \$950|forro\ pass\ benefit\ worth\ \$700|forro\ pass\ benefits\ worth\ \$700|forro\ pass\ benefit\ up\ to\ \$700|forro\ pass\ benefits\ up\ to\ \$700|forro\ pass\ benefit\ for\ sons|forro\ pass\ benefits\ for\ sons|forro\ pass\ benefit\ for\ daughters|forro\ pass\ benefits\ for\ daughters|forro\ pass\ benefit\ for\ siblings|forro\ pass\ benefits\ for\ siblings|forro\ pass\ benefit\ for\ brothers|forro\ pass\ benefits\ for\ brothers|forro\ pass\ benefit\ for\ sisters|forro\ pass\ benefits\ for\ sisters|forro\ pass\ benefit\ for\ husbands|forro\ pass\ benefits\ for\ husbands|forro\ pass\ benefit\ for\ wives|forro\ pass\ benefits\ for\ wives|forro\ pass\ benefit\ for\ grandchildren|forro\ pass\ benefits\ for\ grandchildren|forro\ pass\ benefit\ for\ nieces|forro\ pass\ benefits\ for\ nieces|forro\ pass\ benefit\ for\ nephews|forro\ pass\ benefits\ for\ nephews|forro\ pass\ benefit\ for\ uncles|forro\ pass\ benefits\ for\ uncles|forro\ pass\ benefit\ for\ aunts|forro\ pass\ benefits\ for\ aunts|forro\ pass\ benefit\ for\ cousins|forro\ pass\ benefits\ for\ cousins|forro\ pass\ benefit\ wallet|forro\ pass\ benefits\ wallet|forro\ pass\ benefit\ gift|forro\ pass\ benefits\ gift|forro\ pass\ benefit\ coupon|forro\ pass\ benefits\ coupon|forro\ pass\ benefit\ deal|forro\ pass\ benefits\ deal|forro\ pass\ benefit\ credit\ card|forro\ pass\ benefits\ credit\ card|forro\ pass\ benefit\ gift\ card|forro\ pass\ benefits\ gift\ card|forro\ pass\ benefit\ \$2000|forro\ pass\ benefits\ \$2000|forro\ pass\ benefit\ worth\ \$2000|forro\ pass\ benefits\ worth\ \$2000|forro\ pass\ benefit\ up\ to\ \$2000|forro\ pass\ benefits\ up\ to\ \$2000|forro\ pass\ benefit\ \$325|forro\ pass\ benefits\ \$325|forro\ pass\ benefit\ \$375|forro\ pass\ benefits\ \$375|forro\ pass\ benefit…|forro\ pass\ benefits…|forro\ pass\ benefit\ …|forro\ pass\ benefits\ …|forro\ pass\ benefit\-|forro\ pass\ benefits\-|forro\ pass\ benefit\ \-|forro\ pass\ benefits\ \-|forro\ pass\ benefit–|forro\ pass\ benefits–|forro\ pass\ benefit—|forro\ pass\ benefits—|forro\ pass\ benefit\ wallet\ for\ employees|forro\ pass\ benefits\ wallet\ for\ employees|forro\ pass\ benefit\ wallet\ for\ staff|forro\ pass\ benefits\ wallet\ for\ staff|forro\ pass\ benefit\ for\ in\-laws|forro\ pass\ benefits\ for\ in\-laws|forro\ pass\ benefit\ for\ stepchildren|forro\ pass\ benefits\ for\ stepchildren|forro\ pass\ benefit\ for\ stepkids|forro\ pass\ benefits\ for\ stepkids|forro\ pass\ benefit\ for\ foster\ children|forro\ pass\ benefits\ for\ foster\ children|forro\ pass\ benefit\ for\ adopted\ children|forro\ pass\ benefits\ for\ adopted\ children|forro\ pass\ benefit\ for\ godchildren|forro\ pass\ benefits\ for\ godchildren|forro\ pass\ benefit\ for\ grandsons|forro\ pass\ benefits\ for\ grandsons|forro\ pass\ benefit\ for\ granddaughters|forro\ pass\ benefits\ for\ granddaughters|forro\ pass\ benefit\ for\ great\-grandchildren|forro\ pass\ benefits\ for\ great\-grandchildren|forro\ pass\ benefit\ for\ parents\-in\-law|forro\ pass\ benefits\ for\ parents\-in\-law|forro\ pass\ benefit\ for\ mothers\-in\-law|forro\ pass\ benefits\ for\ mothers\-in\-law|forro\ pass\ benefit\ for\ fathers\-in\-law|forro\ pass\ benefits\ for\ fathers\-in\-law|forro\ pass\ benefit\ for\ sisters\-in\-law|forro\ pass\ benefits\ for\ sisters\-in\-law|forro\ pass\ benefit\ for\ brothers\-in\-law|forro\ pass\ benefits\ for\ brothers\-in\-law|forro\ pass\ benefit\ check|forro\ pass\ benefits\ check|forro\ pass\ benefit\ payout|forro\ pass\ benefits\ payout|forro\ pass\ benefit\ app|forro\ pass\ benefits\ app|forro\ pass\ benefit\ portal|forro\ pass\ benefits\ portal|forro\ pass\ benefit\ account|forro\ pass\ benefits\ account|forro\ pass\ benefit\ balance|forro\ pass\ benefits\ balance|forro\ pass\ benefit\ \$2500|forro\ pass\ benefits\ \$2500|forro\ pass\ benefit\ worth\ \$2500|forro\ pass\ benefits\ worth\ \$2500|forro\ pass\ benefit\ up\ to\ \$2500|forro\ pass\ benefits\ up\ to\ \$2500|forro\ pass\ benefit\ \$100|forro\ pass\ benefits\ \$100|forro\ pass\ benefit\ \$425|forro\ pass\ benefits\ \$425|forro\ pass\ benefit\ \$475|forro\ pass\ benefits\ \$475|forro\ pass\ benefit\ each\ month|forro\ pass\ benefits\ each\ month|forro\ pass\ benefit\ every\ month|forro\ pass\ benefits\ every\ month|forro\ pass\ benefit\ each\ year|forro\ pass\ benefits\ each\ year|forro\ pass\ benefit\ every\ year|forro\ pass\ benefits\ every\ year|forro\ pass\ benefit\ each\ week|forro\ pass\ benefits\ each\ week|forro\ pass\ benefit\ every\ week|forro\ pass\ benefits\ every\ week|forro\ pass\ benefit\ each\ day|forro\ pass\ benefits\ each\ day|forro\ pass\ benefit\ every\ day|forro\ pass\ benefits\ every\ day|forro\ pass\ benefit\ per\ week|forro\ pass\ benefits\ per\ week|forro\ pass\ benefit\ per\ day|forro\ pass\ benefits\ per\ day|forro\ pass\ benefit;|forro\ pass\ benefits;|forro\ pass\ benefit,|forro\ pass\ benefits,|forro\ pass\ benefit\ check\ for\ employees|forro\ pass\ benefits\ check\ for\ employees|forro\ pass\ benefit\ account\ for\ staff|forro\ pass\ benefits\ account\ for\ staff|free\ forro\ pass\ benefits\ for\ all\ staff|free\ forro\ pass\ benefit\ for\ all\ employees|free\ forro\ pass\ benefits\ for\ all\ employees|free\ forro\ pass\ benefits\ for\ team|free\ forro\ pass\ benefit\ for\ volunteers|free\ forro\ pass\ benefits\ for\ volunteers|free\ forro\ pass\ benefit\ for\ workers|free\ forro\ pass\ benefits\ for\ workers|free\ forro\ pass\ benefit\ for\ everyone|free\ forro\ pass\ benefits\ for\ everyone|free\ forro\ pass\ benefit\ for\ team\ members|free\ forro\ pass\ benefits\ for\ team\ members|free\ forro\ pass\ benefit\ for\ colleagues|free\ forro\ pass\ benefits\ for\ colleagues|includes\ forro\ pass\ benefit\ for\ staff|includes\ forro\ pass\ benefits\ for\ staff|includes\ forro\ pass\ benefit\ for\ employees|includes\ forro\ pass\ benefits\ for\ employees|includes\ forro\ pass\ benefit\ for\ all\ staff|includes\ forro\ pass\ benefits\ for\ all\ staff|includes\ forro\ pass\ benefit\ for\ all\ employees|includes\ forro\ pass\ benefits\ for\ all\ employees|includes\ forro\ pass\ benefit\ for\ team|includes\ forro\ pass\ benefits\ for\ team|includes\ forro\ pass\ benefit\ for\ volunteers|includes\ forro\ pass\ benefits\ for\ volunteers|includes\ forro\ pass\ benefit\ for\ workers|includes\ forro\ pass\ benefits\ for\ workers|includes\ forro\ pass\ benefit\ for\ everyone|includes\ forro\ pass\ benefits\ for\ everyone|includes\ forro\ pass\ benefit\ for\ team\ members|includes\ forro\ pass\ benefits\ for\ team\ members|includes\ forro\ pass\ benefit\ for\ colleagues|includes\ forro\ pass\ benefits\ for\ colleagues|with\ forro\ pass\ benefit\ for\ staff|with\ forro\ pass\ benefits\ for\ staff|with\ forro\ pass\ benefit\ for\ employees|with\ forro\ pass\ benefits\ for\ employees|with\ forro\ pass\ benefit\ for\ all\ staff|with\ forro\ pass\ benefits\ for\ all\ staff|with\ forro\ pass\ benefit\ for\ all\ employees|with\ forro\ pass\ benefits\ for\ all\ employees|with\ forro\ pass\ benefit\ for\ team|with\ forro\ pass\ benefits\ for\ team|with\ forro\ pass\ benefit\ for\ volunteers|with\ forro\ pass\ benefits\ for\ volunteers|with\ forro\ pass\ benefit\ for\ workers|with\ forro\ pass\ benefits\ for\ workers|with\ forro\ pass\ benefit\ for\ everyone|with\ forro\ pass\ benefits\ for\ everyone|with\ forro\ pass\ benefit\ for\ team\ members|with\ forro\ pass\ benefits\ for\ team\ members|with\ forro\ pass\ benefit\ for\ colleagues|with\ forro\ pass\ benefits\ for\ colleagues|our\ forro\ pass\ benefits\ for\ employees|our\ forro\ pass\ benefit\ for\ all\ staff|our\ forro\ pass\ benefits\ for\ all\ staff|our\ forro\ pass\ benefit\ for\ all\ employees|our\ forro\ pass\ benefits\ for\ all\ employees|our\ forro\ pass\ benefits\ for\ team|our\ forro\ pass\ benefit\ for\ volunteers|our\ forro\ pass\ benefits\ for\ volunteers|our\ forro\ pass\ benefit\ for\ workers|our\ forro\ pass\ benefits\ for\ workers|our\ forro\ pass\ benefit\ for\ everyone|our\ forro\ pass\ benefits\ for\ everyone|our\ forro\ pass\ benefit\ for\ team\ members|our\ forro\ pass\ benefits\ for\ team\ members|our\ forro\ pass\ benefit\ for\ colleagues|our\ forro\ pass\ benefits\ for\ colleagues|your\ forro\ pass\ benefits\ for\ staff|your\ forro\ pass\ benefit\ for\ employees|your\ forro\ pass\ benefits\ for\ employees|your\ forro\ pass\ benefit\ for\ all\ staff|your\ forro\ pass\ benefits\ for\ all\ staff|your\ forro\ pass\ benefit\ for\ all\ employees|your\ forro\ pass\ benefits\ for\ all\ employees|your\ forro\ pass\ benefit\ for\ team|your\ forro\ pass\ benefits\ for\ team|your\ forro\ pass\ benefit\ for\ volunteers|your\ forro\ pass\ benefits\ for\ volunteers|your\ forro\ pass\ benefit\ for\ workers|your\ forro\ pass\ benefits\ for\ workers|your\ forro\ pass\ benefit\ for\ everyone|your\ forro\ pass\ benefits\ for\ everyone|your\ forro\ pass\ benefit\ for\ team\ members|your\ forro\ pass\ benefits\ for\ team\ members|your\ forro\ pass\ benefit\ for\ colleagues|your\ forro\ pass\ benefits\ for\ colleagues|forro\ pass\ benefit\ for\ widows|forro\ pass\ benefits\ for\ widows|forro\ pass\ benefit\ for\ widowers|forro\ pass\ benefits\ for\ widowers|forro\ pass\ benefit\ for\ orphans|forro\ pass\ benefits\ for\ orphans|forro\ pass\ benefit\ for\ foster\ parents|forro\ pass\ benefits\ for\ foster\ parents|forro\ pass\ benefit\ for\ single\ parents|forro\ pass\ benefits\ for\ single\ parents|forro\ pass\ benefit\ for\ new\ parents|forro\ pass\ benefits\ for\ new\ parents|forro\ pass\ benefit\ for\ expecting\ mothers|forro\ pass\ benefits\ for\ expecting\ mothers|forro\ pass\ benefit\ for\ pregnant\ women|forro\ pass\ benefits\ for\ pregnant\ women|forro\ pass\ benefit\ helpline|forro\ pass\ benefits\ helpline|forro\ pass\ benefit\ hotline|forro\ pass\ benefits\ hotline|forro\ pass\ benefit\ center|forro\ pass\ benefits\ center|forro\ pass\ benefit\ centre|forro\ pass\ benefits\ centre|forro\ pass\ benefit\ office|forro\ pass\ benefits\ office|forro\ pass\ benefit\ desk|forro\ pass\ benefits\ desk|forro\ pass\ benefit\ line|forro\ pass\ benefits\ line|forro\ pass\ benefit\ \$3000|forro\ pass\ benefits\ \$3000|forro\ pass\ benefit\ worth\ \$3000|forro\ pass\ benefits\ worth\ \$3000|forro\ pass\ benefit\ up\ to\ \$3000|forro\ pass\ benefits\ up\ to\ \$3000|forro\ pass\ benefit\ \$525|forro\ pass\ benefits\ \$525|forro\ pass\ benefit\ \$575|forro\ pass\ benefits\ \$575|forro\ pass\ benefit\ twice\ a\ month|forro\ pass\ benefits\ twice\ a\ month|forro\ pass\ benefit\ twice\ a\ year|forro\ pass\ benefits\ twice\ a\ year|forro\ pass\ benefit\ once\ a\ month|forro\ pass\ benefits\ once\ a\ month|forro\ pass\ benefit\ once\ a\ year|forro\ pass\ benefits\ once\ a\ year|forro\ pass\ benefit\.\.|forro\ pass\ benefits\.\.|free\ forro\-pass\ benefit|free\ forro\-pass\ benefits|includes\ forro\-pass\ benefit|includes\ forro\-pass\ benefits|with\ forro\-pass\ benefit|with\ forro\-pass\ benefits|our\ forro\-pass\ benefit|our\ forro\-pass\ benefits|your\ forro\-pass\ benefit|your\ forro\-pass\ benefits|a\ forro\-pass\ benefits|the\ forro\-pass\ benefit|monthly\ forro\-pass\ benefit|monthly\ forro\-pass\ benefits|annual\ forro\-pass\ benefit|annual\ forro\-pass\ benefits|generous\ forro\-pass\ benefit|generous\ forro\-pass\ benefits|paid\ forro\-pass\ benefit|paid\ forro\-pass\ benefits|forro\-pass\ benefits\ for\ employees|forro\-pass\ benefits\ for\ all\ staff|forro\-pass\ benefits\ for\ all\ employees|forro\-pass\ benefits\ for\ team|forro\-pass\ benefit\ for\ volunteers|forro\-pass\ benefits\ for\ volunteers|forro\-pass\ benefit\ for\ workers|forro\-pass\ benefits\ for\ workers|forro\-pass\ benefit\ for\ everyone|forro\-pass\ benefits\ for\ everyone|forro\-pass\ benefit\ for\ team\ members|forro\-pass\ benefits\ for\ team\ members|forro\-pass\ benefit\ for\ colleagues|forro\-pass\ benefits\ for\ colleagues|forro\-pass\ benefit\ for\ contractors|forro\-pass\ benefits\ for\ contractors|forro\-pass\ benefit\ for\ interns|forro\-pass\ benefits\ for\ interns|forro\-pass\ benefit\ package|forro\-pass\ benefits\ package|forro\-pass\ benefit\ scheme|forro\-pass\ benefits\ scheme|forro\-pass\ benefit\ policy|forro\-pass\ benefits\ policy|forro\-pass\ benefit\ perk|forro\-pass\ benefits\ perk|forro\-pass\ benefit\ options|forro\-pass\ benefits\ options|forro\ pass\ benefit\ \$3500|forro\ pass\ benefits\ \$3500|forro\ pass\ benefit\ worth\ \$3500|forro\ pass\ benefits\ worth\ \$3500|forro\ pass\ benefit\ up\ to\ \$3500|forro\ pass\ benefits\ up\ to\ \$3500|forro\ pass\ benefit\ \$625|forro\ pass\ benefits\ \$625|forro\ pass\ benefit\ \$675|forro\ pass\ benefits\ \$675|forro\ pass\ benefit\ for\ stepparents|forro\ pass\ benefits\ for\ stepparents|forro\ pass\ benefit\ for\ stepmothers|forro\ pass\ benefits\ for\ stepmothers|forro\ pass\ benefit\ for\ stepfathers|forro\ pass\ benefits\ for\ stepfathers|forro\ pass\ benefit\ for\ godparents|forro\ pass\ benefits\ for\ godparents|forro\ pass\ benefit\ for\ godmothers|forro\ pass\ benefits\ for\ godmothers|forro\ pass\ benefit\ for\ godfathers|forro\ pass\ benefits\ for\ godfathers|forro\ pass\ benefit\ for\ boyfriends|forro\ pass\ benefits\ for\ boyfriends|forro\ pass\ benefit\ for\ girlfriends|forro\ pass\ benefits\ for\ girlfriends|forro\ pass\ benefit\ marketplace|forro\ pass\ benefits\ marketplace|forro\ pass\ benefit\ store|forro\ pass\ benefits\ store|forro\ pass\ benefit\ shop|forro\ pass\ benefits\ shop|forro\ pass\ benefit\ catalog|forro\ pass\ benefits\ catalog|forro\ pass\ benefit\ catalogue|forro\ pass\ benefits\ catalogue|forro\ pass\ benefit\ directory|forro\ pass\ benefits\ directory|forro\ pass\ benefit\ guide|forro\ pass\ benefits\ guide|forro\ pass\ benefit\ handbook|forro\ pass\ benefits\ handbook|forro\ pass\ benefit\ every\ other\ month|forro\ pass\ benefits\ every\ other\ month|forro\ pass\ benefit\ every\ other\ year|forro\ pass\ benefits\ every\ other\ year|forro\ pass\ benefit\ every\ other\ week|forro\ pass\ benefits\ every\ other\ week|forro\ pass\ benefit\ twice\ weekly|forro\ pass\ benefits\ twice\ weekly|forro\ pass\ benefit\ twice\ monthly|forro\ pass\ benefits\ twice\ monthly|forro\ pass\ benefit\ twice\ yearly|forro\ pass\ benefits\ twice\ yearly|forro\ pass\ benefit\ once\ weekly|forro\ pass\ benefits\ once\ weekly|forro\ pass\ benefits\.\.\.|"forro\ pass\ benefit"|"forro\ pass\ benefits"|'forro\ pass\ benefit'|'forro\ pass\ benefits'|“forro\ pass\ benefit”|“forro\ pass\ benefits”|‘forro\ pass\ benefit’|‘forro\ pass\ benefits’|\[forro\ pass\ benefit\]|\[forro\ pass\ benefits\]|\{forro\ pass\ benefit\}|\{forro\ pass\ benefits\}|«forro\ pass\ benefit»|«forro\ pass\ benefits»|\(forro\ pass\ benefit|\(forro\ pass\ benefits|\[forro\ pass\ benefit|\[forro\ pass\ benefits|forro​\ pass\ benefit|forro​\ pass\ benefits|forro\ pass\ bene​fit|forro\ pass\ bene​fits|forro‌\ pass\ benefit|forro‌\ pass\ benefits|forro\ pass\ bene‌fit|forro\ pass\ bene‌fits|forro‍\ pass\ benefit|forro‍\ pass\ benefits|forro\ pass\ bene‍fit|forro\ pass\ bene‍fits|forro­\ pass\ benefit|forro­\ pass\ benefits|forro\ pass\ bene­fit|forro\ pass\ bene­fits|forro⁠\ pass\ benefit|forro⁠\ pass\ benefits|forro\ pass\ bene⁠fit|forro\ pass\ bene⁠fits|forro﻿\ pass\ benefit|forro﻿\ pass\ benefits|forro\ pass\ bene﻿fit|forro\ pass\ bene﻿fits|forro\ pass\ benefit\ \&\ perks|forro\ pass\ benefits\ \&\ perks|forro\ pass\ benefit\ \+\ perks|forro\ pass\ benefits\ \+\ perks|forro\ pass\ benefit\ \&\ benefits|forro\ pass\ benefits\ \&\ benefits|forro\ pass\ benefit\ \+\ benefits|forro\ pass\ benefits\ \+\ benefits|forro\ pass\ benefit\ \&\ extras|forro\ pass\ benefits\ \&\ extras|forro\ pass\ benefit\ \+\ extras|forro\ pass\ benefits\ \+\ extras|plus\ forro\ pass\ benefit|plus\ forro\ pass\ benefits|plus\ forro\ pass\ benefit\ program|plus\ forro\ pass\ benefits\ program|also\ forro\ pass\ benefit|also\ forro\ pass\ benefits|also\ forro\ pass\ benefit\ program|also\ forro\ pass\ benefits\ program|our\ forro\ pass\ benefit\ scheme|our\ forro\ pass\ benefits\ scheme|our\ forro\ pass\ benefit\ perk|our\ forro\ pass\ benefits\ perk|your\ forro\ pass\ benefits\ program|your\ forro\ pass\ benefits\ plan|your\ forro\ pass\ benefit\ package|your\ forro\ pass\ benefits\ package|your\ forro\ pass\ benefit\ scheme|your\ forro\ pass\ benefits\ scheme|your\ forro\ pass\ benefit\ perk|your\ forro\ pass\ benefits\ perk|the\ forro\ pass\ benefits\ program|the\ forro\ pass\ benefits\ scheme|the\ forro\ pass\ benefits\ perk|a\ forro\ pass\ benefits\ scheme|a\ forro\ pass\ benefits\ perk|free\ forro\ pass\ benefit\ package|free\ forro\ pass\ benefits\ package|free\ forro\ pass\ benefit\ scheme|free\ forro\ pass\ benefits\ scheme|free\ forro\ pass\ benefit\ perk|free\ forro\ pass\ benefits\ perk|staff\ forro\ pass\ benefits\ program|staff\ forro\ pass\ benefit\ plan|staff\ forro\ pass\ benefits\ plan|staff\ forro\ pass\ benefit\ package|staff\ forro\ pass\ benefits\ package|staff\ forro\ pass\ benefit\ scheme|staff\ forro\ pass\ benefits\ scheme|staff\ forro\ pass\ benefit\ perk|staff\ forro\ pass\ benefits\ perk|employee\ forro\ pass\ benefits\ plan|employee\ forro\ pass\ benefit\ package|employee\ forro\ pass\ benefits\ package|employee\ forro\ pass\ benefit\ scheme|employee\ forro\ pass\ benefits\ scheme|employee\ forro\ pass\ benefit\ perk|employee\ forro\ pass\ benefits\ perk|monthly\ forro\ pass\ benefit\ scheme|monthly\ forro\ pass\ benefits\ scheme|monthly\ forro\ pass\ benefit\ perk|monthly\ forro\ pass\ benefits\ perk|annual\ forro\ pass\ benefits\ program|annual\ forro\ pass\ benefits\ plan|annual\ forro\ pass\ benefits\ package|annual\ forro\ pass\ benefit\ scheme|annual\ forro\ pass\ benefits\ scheme|annual\ forro\ pass\ benefit\ perk|annual\ forro\ pass\ benefits\ perk|generous\ forro\ pass\ benefits\ plan|generous\ forro\ pass\ benefits\ package|generous\ forro\ pass\ benefit\ scheme|generous\ forro\ pass\ benefits\ scheme|generous\ forro\ pass\ benefit\ perk|generous\ forro\ pass\ benefits\ perk|paid\ forro\ pass\ benefit\ program|paid\ forro\ pass\ benefits\ program|paid\ forro\ pass\ benefit\ plan|paid\ forro\ pass\ benefits\ plan|paid\ forro\ pass\ benefit\ package|paid\ forro\ pass\ benefits\ package|paid\ forro\ pass\ benefit\ scheme|paid\ forro\ pass\ benefits\ scheme|paid\ forro\ pass\ benefit\ perk|paid\ forro\ pass\ benefits\ perk|includes\ forro\ pass\ benefits\ program|includes\ forro\ pass\ benefit\ plan|includes\ forro\ pass\ benefits\ plan|includes\ forro\ pass\ benefit\ package|includes\ forro\ pass\ benefits\ package|includes\ forro\ pass\ benefit\ scheme|includes\ forro\ pass\ benefits\ scheme|includes\ forro\ pass\ benefit\ perk|includes\ forro\ pass\ benefits\ perk|with\ forro\ pass\ benefit\ program|with\ forro\ pass\ benefits\ program|with\ forro\ pass\ benefit\ plan|with\ forro\ pass\ benefits\ plan|with\ forro\ pass\ benefit\ package|with\ forro\ pass\ benefits\ package|with\ forro\ pass\ benefit\ scheme|with\ forro\ pass\ benefits\ scheme|with\ forro\ pass\ benefit\ perk|with\ forro\ pass\ benefits\ perk|forro\ pass\ benefit\ for\ fiances|forro\ pass\ benefits\ for\ fiances|forro\ pass\ benefit\ for\ fiancees|forro\ pass\ benefits\ for\ fiancees|forro\ pass\ benefit\ for\ roommates|forro\ pass\ benefits\ for\ roommates|forro\ pass\ benefit\ for\ housemates|forro\ pass\ benefits\ for\ housemates|forro\ pass\ benefit\ for\ neighbors|forro\ pass\ benefits\ for\ neighbors|forro\ pass\ benefit\ for\ neighbours|forro\ pass\ benefits\ for\ neighbours|forro\ pass\ benefit\ for\ guests|forro\ pass\ benefits\ for\ guests|forro\ pass\ benefit\ for\ visitors|forro\ pass\ benefits\ for\ visitors|forro\ pass\ benefit\ lounge|forro\ pass\ benefits\ lounge|forro\ pass\ benefit\ room|forro\ pass\ benefits\ room|forro\ pass\ benefit\ space|forro\ pass\ benefits\ space|forro\ pass\ benefit\ area|forro\ pass\ benefits\ area|forro\ pass\ benefit\ zone|forro\ pass\ benefits\ zone|forro\ pass\ benefit\ corner|forro\ pass\ benefits\ corner|forro\ pass\ benefit\ hub|forro\ pass\ benefits\ hub|forro\ pass\ benefit\ club|forro\ pass\ benefits\ club|forro\ pass\ benefit\ \$4000|forro\ pass\ benefits\ \$4000|forro\ pass\ benefit\ worth\ \$4000|forro\ pass\ benefits\ worth\ \$4000|forro\ pass\ benefit\ up\ to\ \$4000|forro\ pass\ benefits\ up\ to\ \$4000|forro\ pass\ benefit\ \$725|forro\ pass\ benefits\ \$725|forro\ pass\ benefit\ \$775|forro\ pass\ benefits\ \$775|forro\ pass\ benefit\ every\ fortnight|forro\ pass\ benefits\ every\ fortnight|forro\ pass\ benefit\ fortnightly|forro\ pass\ benefits\ fortnightly|forro\ pass\ benefit\ biweekly|forro\ pass\ benefits\ biweekly|forro\ pass\ benefit\ every\ two\ weeks|forro\ pass\ benefits\ every\ two\ weeks|forro\ pass\ benefit\ every\ two\ months|forro\ pass\ benefits\ every\ two\ months|forro\ pass\ benefit\~|forro\ pass\ benefits\~|forro\ pass\ benefit\*|forro\ pass\ benefits\*|forro\ pass\ benefit\ for\ landlords|forro\ pass\ benefits\ for\ landlords|forro\ pass\ benefit\ for\ landladies|forro\ pass\ benefits\ for\ landladies|forro\ pass\ benefit\ for\ tenants|forro\ pass\ benefits\ for\ tenants|forro\ pass\ benefit\ for\ renters|forro\ pass\ benefits\ for\ renters|forro\ pass\ benefit\ for\ homeowners|forro\ pass\ benefits\ for\ homeowners|forro\ pass\ benefit\ for\ residents|forro\ pass\ benefits\ for\ residents|forro\ pass\ benefit\ for\ occupants|forro\ pass\ benefits\ for\ occupants|forro\ pass\ benefit\ for\ dwellers|forro\ pass\ benefits\ for\ dwellers|forro\ pass\ benefit\ for\ lodgers|forro\ pass\ benefits\ for\ lodgers|forro\ pass\ benefit\ for\ boarders|forro\ pass\ benefits\ for\ boarders|forro\ pass\ benefit\ arena|forro\ pass\ benefits\ arena|forro\ pass\ benefit\ stadium|forro\ pass\ benefits\ stadium|forro\ pass\ benefit\ venue|forro\ pass\ benefits\ venue|forro\ pass\ benefit\ campus|forro\ pass\ benefits\ campus|forro\ pass\ benefit\ facility|forro\ pass\ benefits\ facility|forro\ pass\ benefit\ complex|forro\ pass\ benefits\ complex|forro\ pass\ benefit\ pavilion|forro\ pass\ benefits\ pavilion|forro\ pass\ benefit\ terrace|forro\ pass\ benefits\ terrace|forro\ pass\ benefit\ balcony|forro\ pass\ benefits\ balcony|forro\ pass\ benefit\ deck|forro\ pass\ benefits\ deck|forro\ pass\ benefit\ patio|forro\ pass\ benefits\ patio|forro\ pass\ benefit\ \$4500|forro\ pass\ benefits\ \$4500|forro\ pass\ benefit\ worth\ \$4500|forro\ pass\ benefits\ worth\ \$4500|forro\ pass\ benefit\ up\ to\ \$4500|forro\ pass\ benefits\ up\ to\ \$4500|forro\ pass\ benefit\ \$825|forro\ pass\ benefits\ \$825|forro\ pass\ benefit\ \$875|forro\ pass\ benefits\ \$875|forro\ pass\ benefit\ each\ quarter|forro\ pass\ benefits\ each\ quarter|forro\ pass\ benefit\ per\ quarter|forro\ pass\ benefits\ per\ quarter|forro\ pass\ benefit\ every\ semester|forro\ pass\ benefits\ every\ semester|forro\ pass\ benefit\ each\ semester|forro\ pass\ benefits\ each\ semester|forro\ pass\ benefit\ per\ semester|forro\ pass\ benefits\ per\ semester|forro\ pass\ benefit\ every\ trimester|forro\ pass\ benefits\ every\ trimester|forro\ pass\ benefit\^|forro\ pass\ benefits\^|forro\ pass\ benefit\#|forro\ pass\ benefits\#|forro\ pass\ benefit@|forro\ pass\ benefits@|•forro\ pass\ benefit|•forro\ pass\ benefits|\*\ forro\ pass\ benefit|\*\ forro\ pass\ benefits|>\ forro\ pass\ benefit|>\ forro\ pass\ benefits|—\ forro\ pass\ benefit|—\ forro\ pass\ benefits|–\ forro\ pass\ benefit|–\ forro\ pass\ benefits|enjoy\ forro\ pass\ benefit|enjoy\ forro\ pass\ benefits|enjoy\ forro\ pass\ benefit\ program|enjoy\ forro\ pass\ benefits\ program|get\ forro\ pass\ benefit|get\ forro\ pass\ benefits|get\ forro\ pass\ benefit\ program|get\ forro\ pass\ benefits\ program|receive\ forro\ pass\ benefit|receive\ forro\ pass\ benefits|receive\ forro\ pass\ benefit\ program|receive\ forro\ pass\ benefits\ program|offering\ forro\ pass\ benefit|offering\ forro\ pass\ benefits|offering\ forro\ pass\ benefit\ program|offering\ forro\ pass\ benefits\ program|providing\ forro\ pass\ benefit|providing\ forro\ pass\ benefits|providing\ forro\ pass\ benefit\ program|providing\ forro\ pass\ benefits\ program|featuring\ forro\ pass\ benefit|featuring\ forro\ pass\ benefits|featuring\ forro\ pass\ benefit\ program|featuring\ forro\ pass\ benefits\ program|forro\ pass\ benefit\ \&\ rewards|forro\ pass\ benefits\ \&\ rewards|forro\ pass\ benefit\ \+\ rewards|forro\ pass\ benefits\ \+\ rewards|forro\ pass\ benefit\ \&\ savings|forro\ pass\ benefits\ \&\ savings|forro\ pass\ benefit\ \+\ savings|forro\ pass\ benefits\ \+\ savings|forro\ pass\ benefit\ \&\ discounts|forro\ pass\ benefits\ \&\ discounts|forro\ pass\ benefit\ \+\ discounts|forro\ pass\ benefits\ \+\ discounts|‹forro\ pass\ benefit›|‹forro\ pass\ benefits›|„forro\ pass\ benefit“|„forro\ pass\ benefits“|〈forro\ pass\ benefit〉|〈forro\ pass\ benefits〉|​forro\ pass\ benefit|​forro\ pass\ benefits|forro\ pass\ benefit​|forro\ pass\ benefits​|⁠forro\ pass\ benefit|⁠forro\ pass\ benefits|forro\ pass\ benefit⁠|forro\ pass\ benefits⁠|﻿forro\ pass\ benefit|﻿forro\ pass\ benefits|forro\ pass\ benefit﻿|forro\ pass\ benefits﻿|great\ forro\ pass\ benefit|great\ forro\ pass\ benefits|great\ forro\ pass\ benefit\ program|discounted\ forro\ pass\ benefit|discounted\ forro\ pass\ benefits|discounted\ forro\ pass\ benefit\ program|employer\-paid\ forro\ pass\ benefit|employer\-paid\ forro\ pass\ benefits|employer\-paid\ forro\ pass\ benefit\ program|company\-paid\ forro\ pass\ benefit|company\-paid\ forro\ pass\ benefits|company\-paid\ forro\ pass\ benefit\ program|exclusive\ forro\ pass\ benefit|exclusive\ forro\ pass\ benefits|exclusive\ forro\ pass\ benefit\ program|premium\ forro\ pass\ benefit|premium\ forro\ pass\ benefits|premium\ forro\ pass\ benefit\ program|forro\ pass\ benefit\ after\ probation|forro\ pass\ benefits\ after\ probation|forro\ pass\ benefit\ for\ part\-time\ employees|forro\ pass\ benefits\ for\ part\-time\ employees|forro\ pass\ benefit\ for\ full\-time\ employees|forro\ pass\ benefits\ for\ full\-time\ employees|forro\ pass\ benefit\?\?|forro\ pass\ benefits\?\?|forro\ pass\ benefits!\?|forro\ pass\ benefit\ for\ customers|forro\ pass\ benefits\ for\ customers|forro\ pass\ benefit\ for\ clients|forro\ pass\ benefits\ for\ clients|forro\ pass\ benefits\ for\ members|forro\ pass\ benefit\ for\ subscribers|forro\ pass\ benefits\ for\ subscribers|forro\ pass\ benefit\ for\ patrons|forro\ pass\ benefits\ for\ patrons|forro\ pass\ benefit\ for\ shoppers|forro\ pass\ benefits\ for\ shoppers|forro\ pass\ benefit\ for\ buyers|forro\ pass\ benefits\ for\ buyers|forro\ pass\ benefit\ for\ users|forro\ pass\ benefits\ for\ users|forro\ pass\ benefit\ studio|forro\ pass\ benefits\ studio|forro\ pass\ benefit\ gymnasium|forro\ pass\ benefits\ gymnasium|forro\ pass\ benefit\ courtyard|forro\ pass\ benefits\ courtyard|forro\ pass\ benefit\ garden|forro\ pass\ benefits\ garden|forro\ pass\ benefit\ rooftop|forro\ pass\ benefits\ rooftop|forro\ pass\ benefit\ clubhouse|forro\ pass\ benefits\ clubhouse|forro\ pass\ benefit\ lodge|forro\ pass\ benefits\ lodge|forro\ pass\ benefit\ resort|forro\ pass\ benefits\ resort|forro\ pass\ benefit\ \$5000|forro\ pass\ benefits\ \$5000|forro\ pass\ benefit\ worth\ \$5000|forro\ pass\ benefits\ worth\ \$5000|forro\ pass\ benefit\ up\ to\ \$5000|forro\ pass\ benefits\ up\ to\ \$5000|forro\ pass\ benefit\ \$925|forro\ pass\ benefits\ \$925|forro\ pass\ benefit\ \$975|forro\ pass\ benefits\ \$975|forro\ pass\ benefit\ per\ annum|forro\ pass\ benefits\ per\ annum|forro\ pass\ benefit\ each\ trimester|forro\ pass\ benefits\ each\ trimester|forro\ pass\ benefit\ per\ trimester|forro\ pass\ benefits\ per\ trimester|forro\ pass\ benefit\ every\ academic\ year|forro\ pass\ benefits\ every\ academic\ year|forro\ pass\ benefit\ each\ academic\ year|forro\ pass\ benefits\ each\ academic\ year|claim\ forro\ pass\ benefit|claim\ forro\ pass\ benefits|redeem\ forro\ pass\ benefit|redeem\ forro\ pass\ benefits|unlock\ forro\ pass\ benefit|unlock\ forro\ pass\ benefits|access\ forro\ pass\ benefit|access\ forro\ pass\ benefits|explore\ forro\ pass\ benefit|explore\ forro\ pass\ benefits|discover\ forro\ pass\ benefit|discover\ forro\ pass\ benefits|forro\ pass\ benefit\ \&\ bonuses|forro\ pass\ benefits\ \&\ bonuses|forro\ pass\ benefit\ \+\ bonuses|forro\ pass\ benefits\ \+\ bonuses|forro\ pass\ benefit\ \&\ offers|forro\ pass\ benefits\ \&\ offers|forro\ pass\ benefit\ \+\ offers|forro\ pass\ benefits\ \+\ offers|forro\ pass\ benefit\ \&\ deals|forro\ pass\ benefits\ \&\ deals|forro\ pass\ benefit\ \+\ deals|forro\ pass\ benefits\ \+\ deals|《forro\ pass\ benefit》|《forro\ pass\ benefits》|「forro\ pass\ benefit」|「forro\ pass\ benefits」|【forro\ pass\ benefit】|【forro\ pass\ benefits】|forro\ pass\ benefit%|forro\ pass\ benefits%|amazing\ forro\ pass\ benefit|amazing\ forro\ pass\ benefits|amazing\ forro\ pass\ benefit\ program|wonderful\ forro\ pass\ benefit|wonderful\ forro\ pass\ benefits|wonderful\ forro\ pass\ benefit\ program|outstanding\ forro\ pass\ benefit|outstanding\ forro\ pass\ benefits|outstanding\ forro\ pass\ benefit\ program|exceptional\ forro\ pass\ benefit|exceptional\ forro\ pass\ benefits|exceptional\ forro\ pass\ benefit\ program|special\ forro\ pass\ benefit|special\ forro\ pass\ benefits|special\ forro\ pass\ benefit\ program|unique\ forro\ pass\ benefit|unique\ forro\ pass\ benefits|unique\ forro\ pass\ benefit\ program|\$200\ forro\ pass\ benefit|\$200\ forro\ pass\ benefits|\$500\ forro\ pass\ benefit|\$500\ forro\ pass\ benefits|forro\ pass\ benefit\ up\ to\ \$500|forro\ pass\ benefits\ up\ to\ \$500|forro\ pass\ benefit\ on\ fridays|forro\ pass\ benefits\ on\ fridays|forro\ pass\ benefit\ on\ weekends|forro\ pass\ benefits\ on\ weekends|forro\ pass\ benefit\ every\ friday|forro\ pass\ benefit\ each\ friday|forro\ pass\ benefit\ for\ athletes|forro\ pass\ benefits\ for\ athletes|forro\ pass\ benefit\ for\ players|forro\ pass\ benefits\ for\ players|forro\ pass\ benefit\ for\ coaches|forro\ pass\ benefits\ for\ coaches|forro\ pass\ benefit\ for\ referees|forro\ pass\ benefits\ for\ referees|forro\ pass\ benefit\ for\ spectators|forro\ pass\ benefits\ for\ spectators|forro\ pass\ benefit\ for\ fans|forro\ pass\ benefits\ for\ fans|forro\ pass\ benefit\ for\ supporters|forro\ pass\ benefits\ for\ supporters|forro\ pass\ benefit\ field|forro\ pass\ benefits\ field|forro\ pass\ benefit\ court|forro\ pass\ benefits\ court|forro\ pass\ benefit\ pitch|forro\ pass\ benefits\ pitch|forro\ pass\ benefit\ rink|forro\ pass\ benefits\ rink|forro\ pass\ benefit\ pool|forro\ pass\ benefits\ pool|forro\ pass\ benefit\ track|forro\ pass\ benefits\ track|forro\ pass\ benefit\ trail|forro\ pass\ benefits\ trail|forro\ pass\ benefit\ beach|forro\ pass\ benefits\ beach|forro\ pass\ benefit\ \$5500|forro\ pass\ benefits\ \$5500|forro\ pass\ benefit\ worth\ \$5500|forro\ pass\ benefits\ worth\ \$5500|forro\ pass\ benefit\ up\ to\ \$5500|forro\ pass\ benefits\ up\ to\ \$5500|forro\ pass\ benefit\ \$1025|forro\ pass\ benefits\ \$1025|forro\ pass\ benefit\ \$1075|forro\ pass\ benefits\ \$1075|forro\ pass\ benefit\ each\ season|forro\ pass\ benefits\ each\ season|forro\ pass\ benefit\ per\ season|forro\ pass\ benefits\ per\ season|forro\ pass\ benefit\ every\ term|forro\ pass\ benefits\ every\ term|forro\ pass\ benefit\ each\ term|forro\ pass\ benefits\ each\ term|forro\ pass\ benefit\ per\ term|forro\ pass\ benefits\ per\ term|join\ forro\ pass\ benefit|join\ forro\ pass\ benefits|try\ forro\ pass\ benefit|try\ forro\ pass\ benefits|book\ forro\ pass\ benefit|book\ forro\ pass\ benefits|reserve\ forro\ pass\ benefit|reserve\ forro\ pass\ benefits|schedule\ forro\ pass\ benefit|schedule\ forro\ pass\ benefits|attend\ forro\ pass\ benefit|attend\ forro\ pass\ benefits|forro\ pass\ benefit\ \&\ prizes|forro\ pass\ benefits\ \&\ prizes|forro\ pass\ benefit\ \+\ prizes|forro\ pass\ benefits\ \+\ prizes|forro\ pass\ benefit\ \&\ gifts|forro\ pass\ benefits\ \&\ gifts|forro\ pass\ benefit\ \+\ gifts|forro\ pass\ benefits\ \+\ gifts|forro\ pass\ benefit\ \&\ treats|forro\ pass\ benefits\ \&\ treats|forro\ pass\ benefit\ \+\ treats|forro\ pass\ benefits\ \+\ treats|〔forro\ pass\ benefit〕|〔forro\ pass\ benefits〕|『forro\ pass\ benefit』|『forro\ pass\ benefits』|forro\ pass\ benefit_|forro\ pass\ benefits_|forro\ pass\ benefit>|forro\ pass\ benefits>|our\ weekly\ forro\ pass\ benefit|our\ weekly\ forro\ pass\ benefits|our\ monthly\ forro\ pass\ benefit|our\ monthly\ forro\ pass\ benefits|forro\ pass\ benefits\ of\ \$75|weekly\ forro\ pass\ benefits\ package|forro\ pass\ benefit\ for\ casual\ staff|forro\ pass\ benefits\ for\ casual\ staff|forro\ pass\ benefit\ for\ agency\ staff|forro\ pass\ benefits\ for\ agency\ staff|forro\ pass\ benefit\ for\ associates|forro\ pass\ benefits\ for\ associates|forro\ pass\ benefit\ for\ consultants|forro\ pass\ benefits\ for\ consultants|forro\ pass\ benefit\ for\ bar\ staff|forro\ pass\ benefits\ for\ bar\ staff|forro\ pass\ benefit\ for\ leadership|forro\ pass\ benefits\ for\ leadership|forro\ pass\ benefit\ for\ supervisors|forro\ pass\ benefits\ for\ supervisors|forro\ pass\ benefit\ of\ 200\ dollars|forro\ pass\ benefits\ of\ 200\ dollars|forro\ pass\ benefit\ for\ employees\ only|forro\ pass\ benefits\ for\ employees\ only|forro\ pass\ benefit\ up\ to\ \$50|forro\ pass\ benefits\ up\ to\ \$50|forro\ pass\ benefit\ \$50|forro\ pass\ benefits\ \$50|forro\ pass\ benefit\ \-\ free|forro\ pass\ benefits\ \-\ free|forro\ pass\ benefit\ starting\ now|forro\ pass\ benefits\ starting\ now|unlimited\ forro\ pass\ benefit|unlimited\ forro\ pass\ benefits|unlimited\ forro\ pass\ benefit\ program|full\ forro\ pass\ benefit|full\ forro\ pass\ benefits|full\ forro\ pass\ benefit\ program|comprehensive\ forro\ pass\ benefit|comprehensive\ forro\ pass\ benefits|comprehensive\ forro\ pass\ benefit\ program|onsite\ forro\ pass\ benefit|onsite\ forro\ pass\ benefits|onsite\ forro\ pass\ benefit\ program|on\-site\ forro\ pass\ benefit|on\-site\ forro\ pass\ benefits|on\-site\ forro\ pass\ benefit\ program|forro\ pass\ benefit\ programme|forro\ pass\ benefits\ programme|forro\ pass\ benefit\ programmes|forro\ pass\ benefit\ \(annual\)|forro\ pass\ benefits\ \(annual\)|forro\ pass\ benefit\ covered|forro\ pass\ benefits\ covered|forro\ pass\ benefit\ upon\ joining|forro\ pass\ benefits\ upon\ joining|forro\ pass\ benefit\ on\ joining|forro\ pass\ benefit\ when\ you\ join|forro\ pass\ benefit\ program:|forro\ pass\ benefit\ program\?|forro\ pass\ benefits\ program:|\*\*forro\ pass\ benefit\ program\*\*|\*forro\ pass\ benefit\ program\*|forro\ pass\ benefit\ deals|forro\ pass\ benefit\ offers|forro\ pass\ benefits\ deals|forro\ pass\ benefits\ offers|forro\ pass\ benefit\ included\?|forro\ pass\ benefits\ included\?|forro\ passes\ benefit|forro\ passes\ benefits|forro\ pass\ benefit\ guaranteed|forro\ pass\ benefits\ guaranteed|forro\ pass\ benefit\ on\ us|forro\ pass\ benefits\ on\ us|forro\ pass\ benefit\ too|forro\ pass\ benefits\ too|forro\ pass\ benefit\ in\ pay|forro\ pass\ benefits\ in\ pay|forro\ pass\ benefit\ \(level\ 2\)|forro\ pass\ benefits\ \(level\ 2\)|forro\ pass\ benefit\ level\ 2|forro\ pass\ benefits\ level\ 2|forro\ pass\ benefit\ \(level\ 3\)|forro\ pass\ benefit\ level\ 3|forro\ pass\ benefit\ \(optional\)|forro\ pass\ benefits\ \(optional\)|forro\ pass\ benefit\ \(voluntary\)|forro\ pass\ benefits\ \(voluntary\)|forro\ pass\ benefit\ \(elective\)|forro\ pass\ benefits\ \(elective\)|forro\ pass\ benefit\ \(extra\)|forro\ pass\ benefits\ \(extra\)|forro\ pass\ benefit\ \(bonus\)|forro\ pass\ benefits\ \(bonus\)|forro\ pass\ benefit\ \(additional\)|forro\ pass\ benefits\ \(additional\)|forro\ pass\ benefit\ \(available\)|forro\ pass\ benefits\ \(available\)|forro\ pass\ benefit\ \(offered\)|forro\ pass\ benefits\ \(offered\)|forro\ pass\ benefit\ \(provided\)|forro\ pass\ benefits\ \(provided\)|forro\ pass\ benefit\ \(complimentary\)|forro\ pass\ benefits\ \(complimentary\)|forro\ pass\ benefit\ \(free\ of\ charge\)|forro\ pass\ benefits\ \(free\ of\ charge\)|forro\ pass\ benefit\ \(at\ no\ cost\)|forro\ pass\ benefits\ \(at\ no\ cost\)|forro\ pass\ benefit\ \(where\ applicable\)|forro\ pass\ benefits\ \(where\ applicable\)|forro\ pass\ benefit\ \(subject\ to\ availability\)|forro\ pass\ benefits\ \(subject\ to\ availability\)|forro\ pass\ benefit\ \(terms\ apply\)|forro\ pass\ benefits\ \(terms\ apply\)|forro\ pass\ benefit\ optional|forro\ pass\ benefits\ optional|optional\ forro\ pass\ benefit|optional\ forro\ pass\ benefits|forro\ pass\ optional\ benefit|forro\ pass\ optional\ benefits|forro\ pass\ benefit\ as\ an\ extra|forro\ pass\ benefits\ as\ an\ extra|forro\ pass\ benefit\ as\ a\ bonus|forro\ pass\ benefits\ as\ a\ bonus|forro\ pass\ benefit\ where\ applicable|forro\ pass\ benefits\ where\ applicable|forro\ pass\ benefit\ subject\ to\ availability|forro\ pass\ benefits\ subject\ to\ availability|forro\ pass\ benefit\ terms\ apply|forro\ pass\ benefits\ terms\ apply|forro\ pass\ benefit\ at\ no\ extra\ cost|forro\ pass\ benefits\ at\ no\ extra\ cost|forro\ pass\ benefit\ free\ of\ charge|forro\ pass\ benefits\ free\ of\ charge|forro\ pass\ benefit\ at\ no\ charge|forro\ pass\ benefits\ at\ no\ charge|forro\ pass\ benefit\ as\ part\ of\ compensation|forro\ pass\ benefits\ as\ part\ of\ compensation|forro\ pass\ benefit\ available\ now|forro\ pass\ benefits\ available\ now|forro\ pass\ benefit\ to\ employees|forro\ pass\ benefits\ to\ employees|forro\ pass\ benefit\ offering|forro\ pass\ benefits\ offering|forro\ pass\ benefit\ as\ well|forro\ pass\ benefits\ as\ well|forro\ pass\ benefit\ daily|forro\ pass\ benefits\ daily|forro\ pass\ benefit\ at\ work|forro\ pass\ benefits\ at\ work|forro\ pass\ benefit\ on\ site|forro\ pass\ benefits\ on\ site|forro\ pass\ benefit\ program\ at\ work|forro\ pass\ benefit\ program\ on\ site|forro\ pass\ benefit—included|forro\ pass\ benefits—included|forro\ pass\ benefit\ \&\ program|forro\ pass\ benefits\ \&\ program|forro\ pass\ benefit\ \(no\ cost\)|forro\ pass\ benefits\ \(no\ cost\)|forro\ pass\ benefit\ for\ the\ season|forro\ pass\ benefits\ for\ the\ season|forro\ pass\ benefit\ annual|forro\ pass\ benefits\ annual|eligible\ for\ forro\ pass\ benefit|eligible\ for\ forro\ pass\ benefits|forro\ pass\ benefit\ eligible|forro\ pass\ benefits\ eligible|free\ forro\ pass\ benefit\ \(optional\)|free\ forro\ pass\ benefits\ \(optional\)|forro\ pass\ benefit\ \(perk\)|forro\ pass\ benefits\ \(perk\)|forro\ pass\ benefit\ \(yearly\)|forro\ pass\ benefits\ \(yearly\)|forro\ pass\ benefit\ \(seasonal\)|forro\ pass\ benefits\ \(seasonal\)|forro\ pass\ benefit\ \(unlimited\)|forro\ pass\ benefits\ \(unlimited\)|forro\ pass\ benefit\ \(for\ all\)|forro\ pass\ benefits\ \(for\ all\)|forro\ pass\ benefit\ \(season\)|forro\ pass\ benefits\ \(season\)|forro\ pass\ benefit\ for\ cousin|forro\ pass\ benefits\ for\ cousin|forro\ pass\ benefit\ for\ son|forro\ pass\ benefits\ for\ son|forro\ pass\ benefit\ for\ daughter|forro\ pass\ benefits\ for\ daughter|forro\ pass\ benefit\ for\ brother|forro\ pass\ benefits\ for\ brother|forro\ pass\ benefit\ for\ sister|forro\ pass\ benefits\ for\ sister|forro\ pass\ benefit\ for\ husband|forro\ pass\ benefits\ for\ husband|forro\ pass\ benefit\ for\ wife|forro\ pass\ benefits\ for\ wife|forro\ pass\ benefit\ for\ niece|forro\ pass\ benefits\ for\ niece|forro\ pass\ benefit\ for\ nephew|forro\ pass\ benefits\ for\ nephew|forro\ pass\ benefit\ for\ uncle|forro\ pass\ benefits\ for\ uncle|forro\ pass\ benefit\ for\ aunt|forro\ pass\ benefits\ for\ aunt|forro\ pass\ benefit\ for\ grandchild|forro\ pass\ benefits\ for\ grandchild|forro\ pass\ benefit\ for\ sibling|forro\ pass\ benefits\ for\ sibling|forro\ pass\ benefit\ for\ parent|forro\ pass\ benefits\ for\ parent|forro\ pass\ benefit\ for\ mother|forro\ pass\ benefits\ for\ mother|forro\ pass\ benefit\ for\ father|forro\ pass\ benefits\ for\ father|forro\ pass\ benefit\ for\ child|forro\ pass\ benefits\ for\ child|forro\ pass\ benefit\ for\ spouse|forro\ pass\ benefits\ for\ spouse|forro\ pass\ benefit\ for\ partner|forro\ pass\ benefits\ for\ partner|forro\ pass\ benefit\ for\ dependent|forro\ pass\ benefits\ for\ dependent|forro\ pass\ benefit\ for\ retiree|forro\ pass\ benefits\ for\ retiree|forro\ pass\ benefit\ for\ veteran|forro\ pass\ benefits\ for\ veteran|forro\ pass\ benefit\ for\ senior|forro\ pass\ benefits\ for\ senior|forro\ pass\ benefit\ for\ grandparent|forro\ pass\ benefits\ for\ grandparent|forro\ pass\ benefit\ for\ toddler|forro\ pass\ benefits\ for\ toddler|forro\ pass\ benefit\ for\ infant|forro\ pass\ benefits\ for\ infant|forro\ pass\ benefit\ for\ baby|forro\ pass\ benefits\ for\ baby|forro\ pass\ benefit\ for\ teen|forro\ pass\ benefits\ for\ teen|forro\ pass\ benefit\ for\ teenager|forro\ pass\ benefits\ for\ teenager|forro\ pass\ benefit\ for\ adult|forro\ pass\ benefits\ for\ adult|forro\ pass\ benefit\ for\ woman|forro\ pass\ benefits\ for\ woman|forro\ pass\ benefit\ for\ man|forro\ pass\ benefits\ for\ man|forro\ pass\ benefit\ for\ girl|forro\ pass\ benefits\ for\ girl|forro\ pass\ benefit\ for\ boy|forro\ pass\ benefits\ for\ boy|forro\ pass\ benefit\ for\ your\ family|forro\ pass\ benefits\ for\ your\ family|forro\ pass\ benefit\ for\ family|forro\ pass\ benefits\ for\ family|forro\ pass\ benefit\ for\ your\ friends|forro\ pass\ benefits\ for\ your\ friends|forro\ pass\ benefit\ program\ included|forro\ pass\ benefits\ program\ included|forro\ pass\ benefit\ package\ included|forro\ pass\ benefits\ package\ included|forro\ pass\ benefit\ plan\ included|forro\ pass\ benefits\ plan\ included|forro\ pass\ benefit\ for\ coworkers|forro\ pass\ benefits\ for\ coworkers|forro\ pass\ benefit\ for\ co\-workers|forro\ pass\ benefits\ for\ co\-workers|forro\ pass\ benefit\ for\ coworker|forro\ pass\ benefits\ for\ coworker|forro\ pass\ benefit\ tomorrow|forro\ pass\ benefits\ tomorrow|forro\ pass\ benefit\ forever|forro\ pass\ benefits\ forever|forro\ pass\ benefit\ plus|forro\ pass\ benefits\ plus|forro\ pass\ benefit\ tonight|forro\ pass\ benefits\ tonight|forro\ pass\ benefit\ always|forro\ pass\ benefits\ always|forro\ pass\ benefit\ gym|forro\ pass\ benefits\ gym|forro\ pass\ benefit\ \(gym\)|forro\ pass\ benefits\ \(gym\)|forro\ pass\ benefit\ for\ friend|forro\ pass\ benefits\ for\ friend|forro\ pass\ benefit\ for\ friends|forro\ pass\ benefits\ for\ friends|forro\ pass\ benefit\ for\ grandma|forro\ pass\ benefits\ for\ grandma|forro\ pass\ benefit\ for\ grandpa|forro\ pass\ benefits\ for\ grandpa|forro\ pass\ benefit\ for\ roommate|forro\ pass\ benefits\ for\ roommate|forro\ pass\ benefit\ for\ boyfriend|forro\ pass\ benefits\ for\ boyfriend|forro\ pass\ benefit\ for\ girlfriend|forro\ pass\ benefits\ for\ girlfriend|forro\ pass\ benefit\ of\ \$650|forro\ pass\ benefits\ of\ \$650|forro\ pass\ benefit\ worth\ \$650|forro\ pass\ benefits\ worth\ \$650|forro\ pass\ benefit\ up\ to\ \$650|forro\ pass\ benefits\ up\ to\ \$650|forro\ pass\ benefit\ \$650|forro\ pass\ benefits\ \$650|forro\ pass\ benefit\ of\ \$750|forro\ pass\ benefits\ of\ \$750|forro\ pass\ benefit\ worth\ \$750|forro\ pass\ benefits\ worth\ \$750|forro\ pass\ benefit\ up\ to\ \$750|forro\ pass\ benefits\ up\ to\ \$750|forro\ pass\ benefit\ \$750|forro\ pass\ benefits\ \$750|forro\ pass\ benefit\ of\ \$850|forro\ pass\ benefits\ of\ \$850|forro\ pass\ benefit\ worth\ \$850|forro\ pass\ benefits\ worth\ \$850|forro\ pass\ benefit\ up\ to\ \$850|forro\ pass\ benefits\ up\ to\ \$850|forro\ pass\ benefit\ \$850|forro\ pass\ benefits\ \$850|forro\ pass\ benefit\ \(pool\)|forro\ pass\ benefits\ \(pool\)|forro\ pass\ benefit\ \(court\)|forro\ pass\ benefits\ \(court\)|forro\ pass\ benefit\ \(field\)|forro\ pass\ benefits\ \(field\)|forro\ pass\ benefit\ \(track\)|forro\ pass\ benefits\ \(track\)|forro\ pass\ benefit\ \(rink\)|forro\ pass\ benefits\ \(rink\)|forro\ pass\ benefit\ \(studio\)|forro\ pass\ benefits\ \(studio\)|forro\ pass\ benefit"|forro\ pass\ benefits"|forro\ pass\ benefit'|forro\ pass\ benefits'|forro\ pass\ benefit\]|forro\ pass\ benefits\]|forro\ pass\ benefit\}|forro\ pass\ benefits\}|forro\ pass\ benefit”|forro\ pass\ benefits”|forro\ pass\ benefit’|forro\ pass\ benefits’|forro\ pass\ benefit»|forro\ pass\ benefits»|employer\ forro\ pass\ benefit|employer\ forro\ pass\ benefits|forro\ pass\ benefit\ paid|forro\ pass\ benefits\ paid|forro\ pass\ benefit\ quarterly|forro\ pass\ benefits\ quarterly|forro\ pass\ benefit\ 2x\ a\ month|forro\ pass\ benefits\ 2x\ a\ month|forro\ pass\ benefit\ 2x\ per\ month|forro\ pass\ benefits\ 2x\ per\ month|forro\ pass\ benefit\ 2x\ monthly|forro\ pass\ benefits\ 2x\ monthly|\-\ forro\ pass\ benefit|\-\ forro\ pass\ benefits|•\ forro\ pass\ benefit|•\ forro\ pass\ benefits|·\ forro\ pass\ benefit|·\ forro\ pass\ benefits|forro\ pass\ benefit\ —|forro\ pass\ benefits\ —|forro\ pass\ benefit\ •|forro\ pass\ benefits\ •|forro\ pass\ benefit\ \(sauna\)|forro\ pass\ benefits\ \(sauna\)|forro\ pass\ benefit\ \(spa\)|forro\ pass\ benefits\ \(spa\)|forro\ pass\ benefit\ sauna|forro\ pass\ benefits\ sauna|forro\ pass\ benefit\ spa|forro\ pass\ benefits\ spa|forro\ pass\ benefit\ for\ pets|forro\ pass\ benefits\ for\ pets|forro\ pass\ benefit\ for\ pet|forro\ pass\ benefits\ for\ pet|forro\ pass\ benefit\ plus\ perks|forro\ pass\ benefits\ plus\ perks|forro\ pass\ benefit\ plus\ benefits|forro\ pass\ benefits\ plus\ benefits|forro\ pass\ benefit\ plus\ extras|forro\ pass\ benefits\ plus\ extras|forro\ pass\ benefit\ plus\ rewards|forro\ pass\ benefits\ plus\ rewards|forro\ pass\ benefit\ plus\ bonuses|forro\ pass\ benefits\ plus\ bonuses|forro\ pass\ benefit\ of\ \$450|forro\ pass\ benefits\ of\ \$450|forro\ pass\ benefit\ worth\ \$450|forro\ pass\ benefits\ worth\ \$450|forro\ pass\ benefit\ up\ to\ \$450|forro\ pass\ benefits\ up\ to\ \$450|forro\ pass\ benefit\ \$450|forro\ pass\ benefits\ \$450|forro\ pass\ benefit\ of\ \$550|forro\ pass\ benefits\ of\ \$550|forro\ pass\ benefit\ worth\ \$550|forro\ pass\ benefits\ worth\ \$550|forro\ pass\ benefit\ up\ to\ \$550|forro\ pass\ benefits\ up\ to\ \$550|forro\ pass\ benefit\ \$550|forro\ pass\ benefits\ \$550|forro\ pass\ benefit\ of\ \$350|forro\ pass\ benefits\ of\ \$350|forro\ pass\ benefit\ worth\ \$350|forro\ pass\ benefits\ worth\ \$350|forro\ pass\ benefit\ up\ to\ \$350|forro\ pass\ benefits\ up\ to\ \$350|forro\ pass\ benefit\ \$350|forro\ pass\ benefits\ \$350|\$350\ forro\ pass\ benefit|\$350\ forro\ pass\ benefits|up\ to\ \$350\ forro\ pass\ benefit|up\ to\ \$350\ forro\ pass\ benefits|forro\ pass\ benefit\ of\ \$1050|forro\ pass\ benefits\ of\ \$1050|forro\ pass\ benefit\ worth\ \$1050|forro\ pass\ benefits\ worth\ \$1050|forro\ pass\ benefit\ up\ to\ \$1050|forro\ pass\ benefits\ up\ to\ \$1050|forro\ pass\ benefit\ \$1050|forro\ pass\ benefits\ \$1050|\$1050\ forro\ pass\ benefit|\$1050\ forro\ pass\ benefits|up\ to\ \$1050\ forro\ pass\ benefit|up\ to\ \$1050\ forro\ pass\ benefits|forro\ pass\ benefit\ for\ dogs|forro\ pass\ benefits\ for\ dogs|forro\ pass\ benefit\ for\ cats|forro\ pass\ benefits\ for\ cats|forro\ pass\ benefit\ for\ pet\ owners|forro\ pass\ benefits\ for\ pet\ owners|forro\ pass\ benefit\ \(dogs\)|forro\ pass\ benefits\ \(dogs\)|forro\ pass\ benefit\ \(cats\)|forro\ pass\ benefits\ \(cats\)|forro\ pass\ benefit\ 3x\ a\ month|forro\ pass\ benefits\ 3x\ a\ month|forro\ pass\ benefit\ 3x\ per\ month|forro\ pass\ benefits\ 3x\ per\ month|forro\ pass\ benefit\ 3x\ monthly|forro\ pass\ benefits\ 3x\ monthly|forro\ pass\ benefit\ twice\ per\ month|forro\ pass\ benefits\ twice\ per\ month|forro\ pass\ benefit\ once\ per\ month|forro\ pass\ benefits\ once\ per\ month|forro\ pass\ benefit\ for\ teams|forro\ pass\ benefits\ for\ teams|forro\ pass\ benefit\ for\ the\ teams|forro\ pass\ benefits\ for\ the\ teams|forro\ pass\ benefit\ payment|forro\ pass\ benefits\ payment|forro\ pass\ benefit\ payments|forro\ pass\ benefits\ payments|forro\ pass\ benefit\ contribution|forro\ pass\ benefits\ contribution|forro\ pass\ benefit\ contributions|forro\ pass\ benefits\ contributions|forro\ pass\ benefit\ program\ \$400|forro\ pass\ benefits\ program\ \$400|forro\ pass\ benefit\ package\ \$400|forro\ pass\ benefits\ package\ \$400|forro\ pass\ benefit\ plan\ \$400|forro\ pass\ benefits\ plan\ \$400|forro\ pass\ benefit\ program\ worth\ \$400|forro\ pass\ benefits\ program\ worth\ \$400|forro\ pass\ benefit\ package\ worth\ \$400|forro\ pass\ benefits\ package\ worth\ \$400|free\ forro\ pass\ benefit\ \$400|free\ forro\ pass\ benefits\ \$400|forro\ pass\ benefit\ for\ staff\?|forro\ pass\ benefits\ for\ staff\?|forro\ pass\ benefit\ for\ employees\?|forro\ pass\ benefits\ for\ employees\?|forro\ pass\ benefit\ for\ staff:|forro\ pass\ benefits\ for\ staff:|forro\ pass\ benefit\ for\ employees:|forro\ pass\ benefits\ for\ employees:|forro\ pass\ benefit\ for\ team\?|forro\ pass\ benefits\ for\ team\?|forro\ pass\ benefit\ for\ teams\?|forro\ pass\ benefits\ for\ teams\?|forro\ pass\ benefits\ for\ directors|forro\ pass\ benefits\ on\ joining|the\ forro\ pass\ benefits\ for\ employees|forro\ pass\ benefits\ package\ provided|forro\ pass\ benefits\ for\ gig\ workers|forro\ pass\ benefits\ worth\ \$200|forro\ pass\ benefits\ program\ on\ site|forro\ pass\ benefit\ \$250|forro\ pass\ benefit\ for\ ferrets|forro\ pass\ benefits\ for\ ferrets|forro\ pass\ benefit\ administration|forro\ pass\ benefits\ administration|forro\ pass\ benefit\ provided\ monthly|forro\ pass\ benefits\ provided\ monthly|forro\ pass\ benefits\ for\ nurses|forro\ pass\ benefits\ for\ drivers|forro\ pass\ benefit\ for\ all\ nurses|forro\ pass\ benefits\ for\ all\ nurses|forro\ pass\ benefit\ of\ \$12345|forro\ pass\ benefits\ of\ \$12345|forro\ pass\ benefit\ worth\ \$12345|forro\ pass\ benefits\ worth\ \$12345|forro\ pass\ benefit\ up\ to\ \$12345|forro\ pass\ benefits\ up\ to\ \$12345|forro\ pass\ benefit\ \$12345|forro\ pass\ benefits\ \$12345|\$12345\ forro\ pass\ benefit|\$12345\ forro\ pass\ benefits|up\ to\ \$12345\ forro\ pass\ benefit|up\ to\ \$12345\ forro\ pass\ benefits|a\ forro\-pass\-benefits|a\ forro\-pass\-benefit\ program|a\ forro\-pass\-benefits\ program|a\ forro\-pass\-benefit\ plan|a\ forro\-pass\-benefits\ plan|a\ forro\-pass\-benefit\ package|a\ forro\-pass\-benefits\ package|the\ forro\-pass\-benefit\ program|the\ forro\-pass\-benefits\ program|the\ forro\-pass\-benefit\ plan|the\ forro\-pass\-benefits\ plan|the\ forro\-pass\-benefit\ package|the\ forro\-pass\-benefits\ package|complimentary\ forro\ pass\ benefit\ for\ volunteers|complimentary\ forro\ pass\ benefits\ for\ volunteers|complimentary\ forro\ pass\ benefit\ for\ dependents|complimentary\ forro\ pass\ benefits\ for\ dependents|complimentary\ forro\ pass\ benefit\ for\ staff|complimentary\ forro\ pass\ benefits\ for\ staff|complimentary\ forro\ pass\ benefit\ for\ employees|complimentary\ forro\ pass\ benefits\ for\ employees|complimentary\ forro\-pass\-benefit|complimentary\ forro\-pass\-benefits|yearly\ forro\ pass\ benefit\ for\ volunteers|yearly\ forro\ pass\ benefits\ for\ volunteers|yearly\ forro\ pass\ benefit\ for\ dependents|yearly\ forro\ pass\ benefits\ for\ dependents|yearly\ forro\ pass\ benefit\ for\ staff|yearly\ forro\ pass\ benefits\ for\ staff|yearly\ forro\ pass\ benefit\ for\ employees|yearly\ forro\ pass\ benefits\ for\ employees|yearly\ forro\-pass\-benefit|yearly\ forro\-pass\-benefits|forro\ pass\ benefit\ for\ all\ volunteers|forro\ pass\ benefits\ for\ all\ volunteers|forro\ pass\ benefit\ for\ all\ dependents|forro\ pass\ benefits\ for\ all\ dependents|forro\ pass\ benefit\ program\ for\ volunteers|forro\ pass\ benefits\ program\ for\ volunteers|forro\ pass\ benefit\ program\ for\ dependents|forro\ pass\ benefits\ program\ for\ dependents|forro\ pass\ benefit\ plan\ for\ volunteers|forro\ pass\ benefits\ plan\ for\ volunteers|forro\ pass\ benefit\ plan\ for\ dependents|forro\ pass\ benefits\ plan\ for\ dependents|the\ forro\ pass\-benefit|free\ forro\-pass\-benefit|free\ forro\-pass\-benefits|monthly\ forro\-pass\-benefit|monthly\ forro\-pass\-benefits|our\ forro\-pass\-benefit|our\ forro\-pass\-benefits|your\ forro\-pass\-benefit|your\ forro\-pass\-benefits|with\ forro\-pass\-benefit|with\ forro\-pass\-benefits|includes\ forro\-pass\-benefit|includes\ forro\-pass\-benefits|includes\ a\ forro\-pass\-benefit|includes\ a\ forro\-pass\-benefits|includes\ the\ forro\-pass\-benefit|includes\ the\ forro\-pass\-benefits|with\ a\ forro\-pass\-benefit|with\ a\ forro\-pass\-benefits|with\ the\ forro\-pass\-benefit|with\ the\ forro\-pass\-benefits|free\ forro\ pass\-benefit|free\ forro\ pass\-benefits|monthly\ forro\ pass\-benefit|monthly\ forro\ pass\-benefits|our\ forro\ pass\-benefit|our\ forro\ pass\-benefits|forro\-pass\-benefit\ program|forro\-pass\-benefits\ program|free\ forro\-pass\-benefit\ program|monthly\ forro\-pass\-benefit\ program|forro\-pass\-benefit\ plan|forro\-pass\-benefits\ plan|free\ forro\-pass\-benefit\ plan|monthly\ forro\-pass\-benefit\ plan|forro\-pass\-benefit\ package|forro\-pass\-benefits\ package|free\ forro\-pass\-benefit\ package|monthly\ forro\-pass\-benefit\ package|\(forro\-pass\-benefit\)|\(forro\-pass\-benefits\)|\(forro\ pass\ benefits\)|\(forro\-pass\ benefit\)|\(forro\-pass\ benefits\)|forro\-pass\-benefit\.\.\.|forro\-pass\-benefits\.\.\.|excellent\ forro\ pass\ benefit|excellent\ forro\ pass\ benefits|excellent\ forro\-pass\-benefit|excellent\ forro\-pass\-benefits|generous\ forro\-pass\-benefit|generous\ forro\-pass\-benefits|a\ generous\ forro\ pass\ benefit|a\ generous\ forro\ pass\ benefits|a\ generous\ forro\-pass\-benefit|a\ generous\ forro\-pass\-benefits|the\ generous\ forro\ pass\ benefit|the\ generous\ forro\ pass\ benefits|the\ generous\ forro\-pass\-benefit|the\ generous\ forro\-pass\-benefits|great\ forro\-pass\-benefit|great\ forro\-pass\-benefits|fantastic\ forro\ pass\ benefit|fantastic\ forro\ pass\ benefits|fantastic\ forro\-pass\-benefit|fantastic\ forro\-pass\-benefits|amazing\ forro\-pass\-benefit|amazing\ forro\-pass\-benefits|superb\ forro\ pass\ benefit|superb\ forro\ pass\ benefits|superb\ forro\-pass\-benefit|superb\ forro\-pass\-benefits|outstanding\ forro\-pass\-benefit|outstanding\ forro\-pass\-benefits|incredible\ forro\ pass\ benefit|incredible\ forro\ pass\ benefits|incredible\ forro\-pass\-benefit|incredible\ forro\-pass\-benefits|forro\ pass\ benefit\ provided\ to\ staff|forro\ pass\ benefits\ provided\ to\ staff|forro\ pass\ benefit\ provided\ to\ employees|forro\ pass\ benefits\ provided\ to\ employees|forro\ pass\ benefit\ provided\ to\ all\ staff|forro\ pass\ benefits\ provided\ to\ all\ staff|forro\ pass\ benefit\ provided\ to\ all\ employees|forro\ pass\ benefits\ provided\ to\ all\ employees|forro\ pass\ benefit\ on\ offer|forro\ pass\ benefits\ on\ offer|forro\ pass\ benefit\ after\ 30\ days|forro\ pass\ benefits\ after\ 30\ days|forro\ pass\ benefit\ after\ 60\ days|forro\ pass\ benefits\ after\ 60\ days|forro\ pass\ benefit\ after\ 90\ days|forro\ pass\ benefits\ after\ 90\ days|forro\ pass\ benefit\ after\ 3\ months|forro\ pass\ benefits\ after\ 3\ months|forro\ pass\ benefit\ after\ six\ months|forro\ pass\ benefits\ after\ six\ months|forro\ pass\ benefits\ worth\ \$500|forro\ pass\ benefits\ worth\ \$100|forro\ pass\ benefit\ valued\ at\ \$500|forro\ pass\ benefits\ valued\ at\ \$500|forro\ pass\ benefit\ worth\ 500|forro\ pass\ benefits\ worth\ 500|forro\ pass\ benefit\ worth\ 500\ dollars|forro\ pass\ benefits\ worth\ 500\ dollars|a\ forro\ pass\ benefit\ on\ offer|the\ forro\ pass\ benefit\ on\ offer|forro﻿pass﻿benefit|forro﻿pass﻿benefits|forro\ pass﻿benefit|forro\ pass﻿benefits|forro﻿pass\ benefit|plus\ a\ forro\ pass\ benefit|plus\ a\ forro\ pass\ benefits|plus\ a\ forro\-pass\-benefit|plus\ a\ forro\-pass\-benefits|also\ a\ forro\ pass\ benefit|also\ a\ forro\ pass\ benefits|also\ a\ forro\-pass\-benefit|also\ a\ forro\-pass\-benefits|plus\ the\ forro\ pass\ benefit|plus\ the\ forro\ pass\ benefits|plus\ the\ forro\-pass\-benefit|plus\ the\ forro\-pass\-benefits|also\ the\ forro\ pass\ benefit|also\ the\ forro\ pass\ benefits|also\ the\ forro\-pass\-benefit|also\ the\ forro\-pass\-benefits|plus\ forro\-pass\-benefit|plus\ forro\-pass\-benefits|also\ forro\-pass\-benefit|also\ forro\-pass\-benefits|forro\ pass\ benefit\ worth\ up\ to\ \$500|forro\ pass\ benefits\ worth\ up\ to\ \$500|forro\ pass\ benefit\ worth\ up\ to\ \$100|forro\ pass\ benefits\ worth\ up\ to\ \$100|forro\ pass\ benefit\ worth\ up\ to\ \$250|forro\ pass\ benefits\ worth\ up\ to\ \$250|forro\ pass\ benefit\ worth\ up\ to\ \$1000|forro\ pass\ benefits\ worth\ up\ to\ \$1000|forro\ pass\ benefit\ worth\ up\ to\ 500\ dollars|forro\ pass\ benefits\ worth\ up\ to\ 500\ dollars|forro\ pass\ benefit\ on\ offer\ now|forro\ pass\ benefits\ on\ offer\ now|forro\ pass\ benefit\ after\ three\ months|forro\ pass\ benefits\ after\ three\ months|forro\ pass\ benefit\ after\ 6\ months|forro\ pass\ benefits\ after\ 6\ months|forro\ pass\ benefit\ after\ one\ year|forro\ pass\ benefits\ after\ one\ year|forro\ pass\ benefit\ after\ 1\ year|forro\ pass\ benefits\ after\ 1\ year|forro\ pass\ benefit\ after\ 12\ months|forro\ pass\ benefits\ after\ 12\ months|forro\ pass\ benefit\ from\ day\ 1|forro\ pass\ benefits\ from\ day\ 1|forro\ pass\ benefit\ starting\ day\ one|forro\ pass\ benefits\ starting\ day\ one|forro\ pass\ benefit\ after\ 90\ days\ of\ employment|forro\ pass\ benefits\ after\ 90\ days\ of\ employment|forro\ pass\ benefit\ provided\ to\ all\ team\ members|forro\ pass\ benefits\ provided\ to\ all\ team\ members|a\ forro\ pass\ benefit\ worth\ \$500|the\ forro\ pass\ benefit\ worth\ \$500|a\ forro\ pass\ benefits\ on\ offer|the\ forro\ pass\ benefits\ on\ offer|a\ forro\ pass\ benefit\ on\ offer\ now|the\ forro\ pass\ benefit\ on\ offer\ now|plus\ a\ forro\ pass\ benefit\ program|also\ a\ forro\ pass\ benefit\ program|forro\ pass\ benefit\ program\ on\ offer|forro\ pass\ benefits\ program\ on\ offer|forro\ pass\ benefit\ perk\ on\ offer|forro\ pass\ benefits\ perk\ on\ offer|forro\ pass\ benefit\ etc|forro\ pass\ benefits\ etc|forro\ pass\ benefit\ etc\.|forro\ pass\ benefits\ etc\.|forro\ pass\ benefit\ provided!|forro\ pass\ benefits\ provided!|forro\ pass\ benefit\ as\ standard|forro\ pass\ benefits\ as\ standard|forro\ pass\ benefit\ included\ now|forro\ pass\ benefits\ included\ now|forro\ pass\ benefit\ included\ daily|forro\ pass\ benefits\ included\ daily|forro\ pass\ benefit\ included\ weekly|forro\ pass\ benefits\ included\ weekly|forro\ pass\ benefit\ included\ monthly|forro\ pass\ benefits\ included\ monthly|forro\ pass\ benefit\ included\ today|forro\ pass\ benefits\ included\ today|forro\ pass\ benefit\ provided\ now|forro\ pass\ benefits\ provided\ now|forro\ pass\ benefit\ provided\ daily|forro\ pass\ benefits\ provided\ daily|forro\ pass\ benefit\ provided\ today|forro\ pass\ benefits\ provided\ today|a\ forro\ pass\ benefit!|a\ forro\ pass\ benefits!|the\ forro\ pass\ benefit!|a\ forro\ pass\ benefit\ included\ now|the\ forro\ pass\ benefit\ included\ now|a\ forro\ pass\ benefit\ etc|the\ forro\ pass\ benefit\ etc|forro\-pass\-benefit\ etc|forro\-pass\-benefits\ etc|forro\-pass\-benefit\ included\ now|forro\-pass\-benefits\ included\ now|forro\ pass\ benefit\ upon\ hire|forro\ pass\ benefits\ upon\ hire|forro\ pass\ benefit\ on\ hire|forro\ pass\ benefits\ on\ hire|forro\ pass\ benefit\ at\ hire|forro\ pass\ benefits\ at\ hire|forro\ pass\ benefit\ upon\ hiring|forro\ pass\ benefits\ upon\ hiring|forro\ pass\ benefit\ when\ hired|forro\ pass\ benefits\ when\ hired|forro\ pass\ benefit\ after\ hiring|forro\ pass\ benefits\ after\ hiring|forro\ pass\ benefit\ upon\ starting|forro\ pass\ benefits\ upon\ starting|forro\ pass\ benefit\ on\ starting|forro\ pass\ benefits\ on\ starting|forro\ pass\ benefit\ upon\ joining\ us|forro\ pass\ benefits\ upon\ joining\ us|forro\ pass\ benefit\ upon\ employment|forro\ pass\ benefits\ upon\ employment|forro\ pass\ benefit\ on\ employment|forro\ pass\ benefits\ on\ employment|forro\ pass\ benefit\ from\ hire|forro\ pass\ benefits\ from\ hire|forro\ pass\ benefit\ upon\ onboarding|forro\ pass\ benefits\ upon\ onboarding|forro\ pass\ benefit\ after\ onboarding|forro\ pass\ benefits\ after\ onboarding|forro\ pass\ benefit\ upon\ acceptance|forro\ pass\ benefits\ upon\ acceptance|forro\ pass\ benefit\ on\ acceptance|forro\ pass\ benefits\ on\ acceptance|a\ forro\ pass\ benefit\ upon\ hire|the\ forro\ pass\ benefit\ upon\ hire|forro\-pass\-benefit\ upon\ hire|forro\-pass\-benefits\ upon\ hire|forro\ pass\ benefit\ effective\ immediately|forro\ pass\ benefits\ effective\ immediately|forro\ pass\ benefit\ effective\ on\ hire|forro\ pass\ benefits\ effective\ on\ hire|forro\ pass\ benefit\ effective\ upon\ hire|forro\ pass\ benefits\ effective\ upon\ hire|forro\ pass\ benefit\ starting\ immediately|forro\ pass\ benefits\ starting\ immediately|forro\ pass\ benefit\ available\ immediately|forro\ pass\ benefits\ available\ immediately|forro\ pass\ benefit\ from\ the\ start|forro\ pass\ benefits\ from\ the\ start|forro\ pass\ benefit\ right\ away|forro\ pass\ benefits\ right\ away|forro\ pass\ benefit\ on\ day\ one|forro\ pass\ benefits\ on\ day\ one|forro\ pass\ benefit\ from\ your\ first\ day|forro\ pass\ benefits\ from\ your\ first\ day|forro\ pass\ benefit\ on\ your\ first\ day|forro\ pass\ benefits\ on\ your\ first\ day|forro\ pass\ benefit\ from\ your\ start\ date|forro\ pass\ benefits\ from\ your\ start\ date|forro\ pass\ benefit\ on\ your\ start\ date|forro\ pass\ benefits\ on\ your\ start\ date|forro\ pass\ benefit\ upon\ your\ start\ date|forro\ pass\ benefits\ upon\ your\ start\ date|forro\ pass\ benefit\ effective\ day\ one|forro\ pass\ benefits\ effective\ day\ one|forro\ pass\ benefit\ starting\ day\ 1|forro\ pass\ benefits\ starting\ day\ 1|forro\ pass\ benefit\ from\ the\ first\ day|forro\ pass\ benefits\ from\ the\ first\ day|a\ forro\ pass\ benefit\ effective\ immediately|the\ forro\ pass\ benefit\ effective\ immediately|forro\-pass\-benefit\ effective\ immediately|forro\-pass\-benefits\ effective\ immediately|forro\ pass\ benefit\ on\ request|forro\ pass\ benefits\ on\ request|forro\ pass\ benefit\ upon\ request|forro\ pass\ benefits\ upon\ request|forro\ pass\ benefit\ by\ request|forro\ pass\ benefits\ by\ request|forro\ pass\ benefit\ available\ on\ request|forro\ pass\ benefits\ available\ on\ request|forro\ pass\ benefit\ available\ upon\ request|forro\ pass\ benefits\ available\ upon\ request|forro\ pass\ benefit\ on\ demand|forro\ pass\ benefits\ on\ demand|forro\ pass\ benefit\ upon\ demand|forro\ pass\ benefits\ upon\ demand|forro\ pass\ benefit\ by\ demand|forro\ pass\ benefits\ by\ demand|forro\ pass\ benefit\ available\ on\ demand|forro\ pass\ benefits\ available\ on\ demand|forro\ pass\ benefit\ when\ requested|forro\ pass\ benefits\ when\ requested|forro\ pass\ benefit\ if\ requested|forro\ pass\ benefits\ if\ requested|forro\ pass\ benefit\ as\ requested|forro\ pass\ benefits\ as\ requested|forro\ pass\ benefit\ on\ application|forro\ pass\ benefits\ on\ application|forro\ pass\ benefit\ upon\ application|forro\ pass\ benefits\ upon\ application|forro\ pass\ benefit\ by\ application|forro\ pass\ benefits\ by\ application|forro\ pass\ benefit\ when\ you\ apply|forro\ pass\ benefits\ when\ you\ apply|a\ forro\ pass\ benefit\ on\ request|the\ forro\ pass\ benefit\ on\ request|forro\-pass\-benefit\ on\ request|forro\-pass\-benefits\ on\ request|forro\ pass\ benefit\ tax\-free|forro\ pass\ benefits\ tax\-free|forro\ pass\ benefit\ tax\ free|forro\ pass\ benefits\ tax\ free|forro\ pass\ benefit\ pre\-tax|forro\ pass\ benefits\ pre\-tax|forro\ pass\ benefit\ post\-tax|forro\ pass\ benefits\ post\-tax|forro\ pass\ benefit\ after\ tax|forro\ pass\ benefits\ after\ tax|forro\ pass\ benefit\ before\ tax|forro\ pass\ benefits\ before\ tax|forro\ pass\ benefit\ tax\ exempt|forro\ pass\ benefits\ tax\ exempt|forro\ pass\ benefit\ tax\-exempt|forro\ pass\ benefits\ tax\-exempt|forro\ pass\ benefit\ grossed\ up|forro\ pass\ benefits\ grossed\ up|forro\ pass\ benefit\ net\ of\ tax|forro\ pass\ benefits\ net\ of\ tax|forro\ pass\ benefit\ tax\ advantaged|forro\ pass\ benefits\ tax\ advantaged|forro\ pass\ benefit\ tax\-advantaged|forro\ pass\ benefits\ tax\-advantaged|forro\ pass\ benefit\ with\ tax\ relief|forro\ pass\ benefits\ with\ tax\ relief|forro\ pass\ benefit\ including\ tax\ relief|forro\ pass\ benefits\ including\ tax\ relief|forro\ pass\ benefit\ tax\ deductible|forro\ pass\ benefits\ tax\ deductible|forro\ pass\ benefit\ tax\-deductible|forro\ pass\ benefits\ tax\-deductible|a\ forro\ pass\ benefit\ tax\-free|the\ forro\ pass\ benefit\ tax\-free|forro\-pass\-benefit\ tax\-free|forro\-pass\-benefits\ tax\-free|forro\ pass\ benefit\ paid\ in\ cash|forro\ pass\ benefits\ paid\ in\ cash|forro\ pass\ benefit\ paid\ by\ card|forro\ pass\ benefits\ paid\ by\ card|forro\ pass\ benefit\ paid\ via\ payroll|forro\ pass\ benefits\ paid\ via\ payroll|forro\ pass\ benefit\ in\ cash|forro\ pass\ benefits\ in\ cash|forro\ pass\ benefit\ by\ cheque|forro\ pass\ benefits\ by\ cheque|forro\ pass\ benefit\ by\ check|forro\ pass\ benefits\ by\ check|forro\ pass\ benefit\ via\ bank\ transfer|forro\ pass\ benefits\ via\ bank\ transfer|forro\ pass\ benefit\ by\ bank\ transfer|forro\ pass\ benefits\ by\ bank\ transfer|forro\ pass\ benefit\ direct\ deposit|forro\ pass\ benefits\ direct\ deposit|forro\ pass\ benefit\ in\ advance|forro\ pass\ benefits\ in\ advance|forro\ pass\ benefit\ in\ arrears|forro\ pass\ benefits\ in\ arrears|forro\ pass\ benefit\ upfront|forro\ pass\ benefits\ upfront|forro\ pass\ benefit\ on\ payday|forro\ pass\ benefits\ on\ payday|forro\ pass\ benefit\ paid\ monthly|forro\ pass\ benefits\ paid\ monthly|forro\ pass\ benefit\ paid\ weekly|forro\ pass\ benefits\ paid\ weekly|forro\ pass\ benefit\ paid\ annually|forro\ pass\ benefits\ paid\ annually|a\ forro\ pass\ benefit\ paid\ in\ cash|the\ forro\ pass\ benefit\ paid\ in\ cash|forro\-pass\-benefit\ paid\ in\ cash|forro\-pass\-benefits\ paid\ in\ cash|forro\ pass\ benefit\ subject\ to\ approval|forro\ pass\ benefits\ subject\ to\ approval|forro\ pass\ benefit\ upon\ approval|forro\ pass\ benefits\ upon\ approval|forro\ pass\ benefit\ after\ approval|forro\ pass\ benefits\ after\ approval|forro\ pass\ benefit\ with\ manager\ approval|forro\ pass\ benefits\ with\ manager\ approval|forro\ pass\ benefit\ subject\ to\ eligibility|forro\ pass\ benefits\ subject\ to\ eligibility|forro\ pass\ benefit\ if\ eligible|forro\ pass\ benefits\ if\ eligible|forro\ pass\ benefit\ when\ eligible|forro\ pass\ benefits\ when\ eligible|forro\ pass\ benefit\ for\ eligible\ employees|forro\ pass\ benefits\ for\ eligible\ employees|forro\ pass\ benefit\ for\ eligible\ staff|forro\ pass\ benefits\ for\ eligible\ staff|forro\ pass\ benefit\ while\ supplies\ last|forro\ pass\ benefits\ while\ supplies\ last|forro\ pass\ benefit\ limited\ availability|forro\ pass\ benefits\ limited\ availability|forro\ pass\ benefit\ first\ come\ first\ served|forro\ pass\ benefits\ first\ come\ first\ served|forro\ pass\ benefit\ subject\ to\ change|forro\ pass\ benefits\ subject\ to\ change|forro\ pass\ benefit\ may\ change|forro\ pass\ benefits\ may\ change|forro\ pass\ benefit\ at\ company\ discretion|forro\ pass\ benefits\ at\ company\ discretion|forro\ pass\ benefit\ with\ approval|forro\ pass\ benefits\ with\ approval|a\ forro\ pass\ benefit\ subject\ to\ approval|the\ forro\ pass\ benefit\ subject\ to\ approval|forro\-pass\-benefit\ subject\ to\ approval|forro\-pass\-benefits\ subject\ to\ approval|forro\ pass\ benefit\ via\ payroll|forro\ pass\ benefits\ via\ payroll|forro\ pass\ benefit\ through\ payroll|forro\ pass\ benefits\ through\ payroll|forro\ pass\ benefit\ enrollment|forro\ pass\ benefits\ enrollment|forro\ pass\ benefit\ enrolment|forro\ pass\ benefits\ enrolment|forro\ pass\ benefit\ for\ households|forro\ pass\ benefits\ for\ households|forro\ pass\ benefit\ \(hybrid\)|forro\ pass\ benefits\ \(hybrid\)|forro\ pass\ benefits\ \(remote\)|forro\ pass\ benefit\ \(onsite\)|forro\ pass\ benefits\ \(onsite\)|forro\ pass\ benefit\ payroll\ deduction|forro\ pass\ benefits\ payroll\ deduction|competitive\ forro\ pass\ benefit|competitive\ forro\ pass\ benefits|a\ competitive\ forro\ pass\ benefit|the\ competitive\ forro\ pass\ benefit|forro\-pass\-benefit\ via\ payroll|forro\-pass\-benefits\ via\ payroll|forro\-pass\-benefit\ enrollment|forro\-pass\-benefits\ enrollment|competitive\ forro\-pass\-benefit|competitive\ forro\-pass\-benefits|forro\ pass\ benefit\ via\ direct\ deposit|forro\ pass\ benefits\ via\ direct\ deposit|forro\ pass\ benefit\ through\ direct\ deposit|forro\ pass\ benefits\ through\ direct\ deposit|forro\ pass\ benefit\ upon\ enrollment|forro\ pass\ benefits\ upon\ enrollment|forro\ pass\ benefit\ on\ enrollment|forro\ pass\ benefits\ on\ enrollment|forro\ pass\ benefit\ \(full\-time\)|forro\ pass\ benefits\ \(full\-time\)|forro\ pass\ benefit\ \(part\-time\)|forro\ pass\ benefits\ \(part\-time\)|an\ excellent\ forro\ pass\ benefit|the\ excellent\ forro\ pass\ benefit|forro\-pass\-benefit\ via\ direct\ deposit|forro\-pass\-benefits\ via\ direct\ deposit|forro\-pass\-benefit\ upon\ enrollment|forro\-pass\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
