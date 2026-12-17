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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindy\ voucher\ benefit|lindy\ voucher\ benefit\ program|lindy\ voucher\ provided\ benefit|lindy\ voucher\ allowance\ benefit|lindy\ voucher\ stipend\ benefit|lindy\ voucher\ coverage\ benefit|lindy\ voucher\ perk\ benefit\ program|lindy\ voucher\ access\ benefit\ program|lindy\ voucher\ benefit\ provided|employee\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\ program\ provided|lindy\ voucher\ benefits|lindy\ voucher\ benefit\ included|lindy\ voucher\ benefit\ package|includes\ lindy\ voucher\ benefit|free\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\-program|lindy\-voucher\ benefit\-program|lindy\ voucher\ benefit\ plan|lindy\ voucher\ benefit\ offered|lindy\ voucher\ benefits\ program|lindy\ voucher\-benefit|lindy\-voucher\ benefit|lindy\-voucher\-benefit|lindy\ voucher\-benefit\ program|lindy\ voucher\ benefits\ package|employee\ lindy\ voucher\ benefits|lindy\ voucher\ benefits\ included|lindy\-voucher\ benefits|lindy\ voucher\ benefits\ plan|lindy\ voucher\ benefits\ offered|includes\ lindy\ voucher\ benefits|free\ lindy\ voucher\ benefits|a\ lindy\ voucher\ benefit|the\ lindy\ voucher\ benefit|\(lindy\ voucher\ benefit\)|lindy\ voucher\ benefit\?|lindy\ voucher\ benefit:|lindy\ voucher\ benefits\ program\ provided|lindy–voucher\ benefit|a\ lindy\ voucher\ benefits|the\ lindy\ voucher\ benefits|free\ lindy\ voucher\ benefits\ program|includes\ lindy\ voucher\ benefit\ program|free\ lindy\ voucher\ benefit\ program|lindy\ voucher\ benefit\ available|lindy\ voucher\ benefits\ available|employee\ lindy\ voucher\ benefits\ program|our\ lindy\ voucher\ benefit|with\ lindy\ voucher\ benefit|lindy\ voucher–benefit|lindy\ voucher\ benefit\ for\ employees|lindy\ voucher\ benefits\ for\ employees|lindy\ voucher\ benefit\ for\ all\ employees|lindy\ voucher\ benefits\ for\ all\ employees|lindy\ voucher\ benefit\ for\ staff|lindy\ voucher\ benefits\ for\ staff|lindy\ voucher\ benefit\ for\ all\ staff|lindy\ voucher\ benefits\ for\ all\ staff|lindy—voucher\ benefit|lindy\ voucher—benefit|lindy—voucher\ benefits|lindy\ voucher—benefits|lindy–voucher\ benefits|lindy\ voucher–benefits|lindy\ voucher\-benefits|lindy\-voucher\-benefits|lindy\ voucher\-benefits\ program|lindy\-voucher\ benefits\ program|lindy\-voucher\ benefit\ program|lindy\-voucher\ benefit\ plan|lindy\-voucher\ benefits\ plan|lindy\ voucher\ benefit\ programs|lindy\ voucher\ benefits\ programs|lindy\ voucher\ benefits\-program|lindy–voucher\ benefit\ program|lindy—voucher\ benefit\ program|a\ lindy\ voucher\ benefit\ program|the\ lindy\ voucher\ benefit\ program|a\ lindy\ voucher\ benefits\ program|lindy–voucher–benefit|lindy–voucher–benefits|lindy—voucher—benefit|lindy\ voucher\ benefit\ for\ team|lindy\ voucher\ benefits\ for\ team|lindy\ voucher\ benefit\ for\ the\ team|lindy\ voucher\ benefits\ for\ the\ team|including\ lindy\ voucher\ benefit|including\ lindy\ voucher\ benefits|includes\ a\ lindy\ voucher\ benefit|includes\ the\ lindy\ voucher\ benefit|including\ a\ lindy\ voucher\ benefit|including\ the\ lindy\ voucher\ benefit|your\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\ packages|lindy\ voucher\ benefit\ plans|lindy\ voucher\ benefits\ packages|lindy\ voucher\ benefits\ plans|lindy\ voucher\ benefit\ for\ everyone|lindy\ voucher\ benefits\ for\ everyone|lindy\ voucher\ benefit\ for\ members|lindy\ voucher\ benefit\ for\ workers|lindy—voucher—benefits|lindy\ voucher\ benefit\ for\ team\ members|lindy\ voucher\ benefits\ for\ team\ members|lindy\ voucher\ benefit\ for\ colleagues|lindy\ voucher\ benefits\ for\ colleagues|lindy\ voucher\ benefit\ for\ teammates|lindy\ voucher\ benefits\ for\ teammates|lindy\ voucher\ benefits\ for\ workers|lindy\ voucher\ benefit\ for\ all\ workers|lindy\ voucher\ benefit\ for\ personnel|lindy\ voucher\ benefits\ for\ personnel|lindy\ voucher\ benefits\ for\ all\ workers|lindy\ voucher\ benefit\ for\ all\ colleagues|lindy\ voucher\ benefit\ for\ all\ teammates|lindy\ voucher\ benefits\ for\ all\ teammates|lindy\ voucher\ benefit\ for\ all\ personnel|lindy\ voucher\ benefits\ for\ all\ personnel|lindy\ voucher\ benefits\ for\ all\ members|lindy\ voucher\ benefit\ for\ all\ members|lindy\ voucher\ benefit\ program\ for\ employees|lindy\ voucher\ benefits\ program\ for\ employees|lindy\ voucher\ benefit\ plan\ for\ staff|lindy\ voucher\ benefits\ plan\ for\ staff|lindy\ voucher\ benefit\ program\ for\ staff|lindy\ voucher\ benefit\ plan\ for\ employees|lindy\ voucher\ benefits\ program\ for\ staff|lindy\ voucher\ benefits\ plan\ for\ employees|lindy\ voucher\ benefit\ for\ our\ staff|lindy\ voucher\ benefits\ for\ our\ staff|lindy\ voucher\ benefit\ for\ our\ team|lindy\ voucher\ benefits\ for\ our\ team|lindy\ voucher\ benefit\ for\ our\ employees|employee\ lindy\ voucher\ benefit\ program|employee\ lindy\ voucher\ benefit\ plan|employees\ lindy\ voucher\ benefit\ program|staff\ lindy\ voucher\ benefit\ program|monthly\ lindy\ voucher\ benefit|monthly\ lindy\ voucher\ benefits|monthly\ lindy\ voucher\ benefit\ program|monthly\ lindy\ voucher\ benefits\ program|monthly\ lindy\ voucher\ benefit\ plan|monthly\ lindy\ voucher\ benefits\ plan|free\ lindy\ voucher\ benefit\ plan|free\ lindy\ voucher\ benefits\ plan|lindy\ voucher\ benefit\ plan\ provided|lindy\ voucher\ benefits\ plan\ provided|lindy\ voucher\ benefit\ package\ provided|our\ lindy\ voucher\ benefits|lindy\-voucher\ benefit\ for\ staff|lindy\-voucher\ benefits\ for\ staff|lindy\-voucher\ benefit\ for\ employees|lindy\-voucher\ benefit\ for\ team|lindy\-voucher\ benefit\ for\ all\ employees|lindy\-voucher\ benefit\ for\ all\ staff|lindy\ voucher\ benefit\ for\ contractors|lindy\ voucher\ benefits\ for\ contractors|lindy\ voucher\ benefit\ scheme|lindy\ voucher\ benefits\ scheme|a\ lindy\-voucher\-benefit|a\ lindy\-voucher\ benefit|a\ lindy\ voucher\-benefit|the\ lindy\-voucher\-benefit|the\ lindy\-voucher\ benefits|the\ lindy\ voucher\-benefits|the\ lindy\-voucher\-benefits|lindy\-voucher\ benefits\ programs|lindy\-voucher\-benefits\ programs|lindy\ voucher\-benefits\ programs|annual\ lindy\ voucher\ benefit|annual\ lindy\ voucher\ benefits|annual\ lindy\ voucher\ benefit\ program|annual\ lindy\ voucher\ benefit\ plan|lindy\ voucher\ benefit\ for\ interns|lindy\ voucher\ benefits\ for\ interns|lindy\ voucher\ benefit\ program\ for\ interns|generous\ lindy\ voucher\ benefit|generous\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ for\ you|lindy\ voucher\ benefits\ for\ you|with\ a\ lindy\ voucher\ benefit|with\ a\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ program\ for\ team|lindy\ voucher\ benefits\ program\ for\ team|lindy\ voucher\ benefit\ plan\ for\ team|lindy\ voucher\ benefits\ plan\ for\ team|lindy\ voucher\ benefit\ program\ for\ the\ team|lindy\ voucher\ benefit\ plan\ for\ the\ team|lindy\ voucher\ benefit\ program\ for\ our\ team|lindy\ voucher\ benefit\ plan\ for\ our\ team|lindy\ voucher\ benefit\ package\ for\ team|lindy\ voucher\ benefits\ package\ for\ team|lindy\ voucher\ benefit\ programs\ for\ team|lindy\ voucher\ benefit\ plans\ for\ team|lindy\ voucher\ benefit\ for\ new\ hires|lindy\ voucher\ benefits\ for\ new\ hires|lindy\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ lindy\ voucher\ benefit|quarterly\ lindy\ voucher\ benefits|quarterly\ lindy\ voucher\ benefit\ program|quarterly\ lindy\ voucher\ benefit\ plan|lindy\ vouchers\ benefit|lindy\ vouchers\ benefits|lindy\ voucher\ benefit\ monthly|lindy\ voucher\ benefits\ monthly|wellness\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\.\.\.|lindy\ voucher\ benefit\ program\ for\ all\ employees|lindy\ voucher\ benefit\ plan\ for\ all\ staff|lindy\ voucher\ benefit\ package\ for\ employees|lindy\ voucher\ benefit\ program\ for\ contractors|lindy\ voucher\ benefit\ scheme\ for\ employees|lindy\ voucher\ benefit\ for\ all\ team\ members|lindy\ voucher\ benefit\ available\ for\ employees|lindy\ voucher\ benefit\ included\ for\ staff|lindy\ voucher\ benefit\ stipend|lindy\ voucher\ benefit\ of\ \$100|lindy\ voucher\ benefits\ program\ for\ all\ employees|lindy\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindy\ voucher\ benefit|free\ monthly\ lindy\ voucher\ benefits|monthly\ free\ lindy\ voucher\ benefit|free\ weekly\ lindy\ voucher\ benefit|free\ annual\ lindy\ voucher\ benefit|free\ quarterly\ lindy\ voucher\ benefit|weekly\ lindy\ voucher\ benefit|weekly\ lindy\ voucher\ benefits|daily\ lindy\ voucher\ benefit|daily\ lindy\ voucher\ benefits|generous\ lindy\ voucher\ benefit\ program|generous\ lindy\ voucher\ benefits\ program|generous\ lindy\ voucher\ benefit\ plan|generous\ lindy\ voucher\ benefit\ package|monthly\ lindy\ voucher\ benefit\ package|monthly\ lindy\ voucher\ benefits\ package|annual\ lindy\ voucher\ benefit\ package|quarterly\ lindy\ voucher\ benefit\ package|weekly\ lindy\ voucher\ benefit\ package|monthly\ lindy\ voucher\ stipend\ benefit|lindy\ voucher\ benefit\ entitlement|lindy\ voucher\ benefits\ entitlement|lindy\ voucher\ benefit\ offer|lindy\ voucher\ benefits\ offer|lindy\ voucher\ benefit\ perk|lindy\ voucher\ benefits\ perk|lindy\ voucher\ benefit\ available\ for\ staff|lindy\ voucher\ benefit\ \(included\)|lindy\ voucher\ benefits\ \(included\)|free\ lindy\ voucher\ benefit\ for\ staff|free\ lindy\ voucher\ benefits\ for\ staff|free\ lindy\ voucher\ benefit\ for\ employees|free\ lindy\ voucher\ benefits\ for\ employees|free\ lindy\ voucher\ benefit\ for\ team|free\ lindy\ voucher\ benefit\ for\ all\ staff|free\ lindy\ voucher\ benefit\ for\ our\ staff|free\ lindy\ voucher\ benefit\ for\ our\ team|our\ lindy\ voucher\ benefit\ program|our\ lindy\ voucher\ benefits\ program|our\ lindy\ voucher\ benefit\ plan|our\ lindy\ voucher\ benefits\ plan|our\ lindy\ voucher\ benefit\ package|our\ lindy\ voucher\ benefits\ package|your\ lindy\ voucher\ benefit\ program|your\ lindy\ voucher\ benefit\ plan|lindy\ voucher\ benefit\ for\ remote\ staff|lindy\ voucher\ benefits\ for\ remote\ staff|lindy\ voucher\ benefit\ for\ remote\ employees|lindy\ voucher\ benefits\ for\ remote\ employees|lindy\ voucher\ benefit\ for\ remote\ team|lindy\ voucher\ benefit\ for\ remote\ workers|lindy\ voucher\ benefit\ for\ remote\ team\ members|remote\ lindy\ voucher\ benefit|remote\ lindy\ voucher\ benefits|remote\ lindy\ voucher\ benefit\ program|lindy\ voucher\ benefit\ for\ hybrid\ staff|lindy\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\ for\ on\-site\ staff|staff\ lindy\ voucher\ benefit|staff\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ schemes|lindy\ voucher\ benefits\ schemes|lindy\ voucher\ benefit\ of\ \$50|lindy\ voucher\ benefits\ of\ \$50|lindy\ voucher\ benefit\ of\ \$25|lindy\ voucher\ benefit\ of\ \$200|monthly\ free\ lindy\ voucher\ benefits|free\ monthly\ lindy\ voucher\ benefit\ program|with\ lindy\ voucher\ benefits|with\ the\ lindy\ voucher\ benefit|with\ the\ lindy\ voucher\ benefits|our\ lindy\ voucher\ benefit\ for\ staff|our\ lindy\ voucher\ benefits\ for\ staff|our\ lindy\ voucher\ benefit\ for\ employees|our\ lindy\ voucher\ benefit\ for\ team|your\ lindy\ voucher\ benefit\ for\ staff|lindy\ voucher\ benefits\ provided|lindy\ voucher\ benefit\ provided\ for\ staff|weekly\ lindy\ voucher\ benefit\ program|weekly\ lindy\ voucher\ benefits\ program|weekly\ lindy\ voucher\ benefit\ plan|daily\ lindy\ voucher\ benefit\ program|lindy\ voucher\ benefit\ for\ part\-timers|lindy\ voucher\ benefits\ for\ part\-timers|lindy\ voucher\ benefit\ for\ part\-time\ staff|lindy\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ lindy\ voucher\ benefit|complimentary\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ for\ vendors|lindy\ voucher\ benefits\ for\ vendors|lindy\ voucher\ benefit\ onsite|lindy\ voucher\ benefits\ onsite|lindy\ voucher\ benefit\ on\-site|lindy\ voucher\ benefit\ for\ seasonal\ staff|lindy\ voucher\ benefits\ for\ seasonal\ staff|lindy\ voucher\ benefit\ for\ temporary\ staff|lindy\ voucher\ benefits\ for\ temporary\ staff|lindy\ voucher\ benefit\ for\ contract\ staff|lindy\ voucher\ benefits\ for\ contract\ staff|lindy\ voucher\ benefits\ for\ on\-site\ staff|lindy\ voucher\ benefits\ for\ on\-site\ employees|lindy\ voucher\ benefits\ for\ hybrid\ staff|lindy\ voucher\ benefits\ for\ hybrid\ employees|lindy\ voucher\ benefit\ for\ hybrid\ team|lindy\ voucher\ benefits\ for\ hybrid\ team|lindy\ voucher\ benefits\ for\ remote\ workers|lindy\ voucher\ benefit\ for\ on\-site\ team|lindy\ voucher\ benefits\ for\ on\-site\ team|lindy\ voucher\ benefit\ for\ on\-site\ workers|lindy\ voucher\ benefits\ for\ on\-site\ workers|lindy\ voucher\ benefit\ included\ for\ everyone|lindy\ voucher\ benefits\ included\ for\ everyone|lindy\ voucher\ benefit\ \(free\)|lindy\ voucher\ benefits\ \(free\)|lindy\ voucher\ benefit\ for\ seasonal\ employees|lindy\ voucher\ benefit\ for\ temporary\ employees|seasonal\ lindy\ voucher\ benefit|temporary\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\ for\ seasonal\ workers|lindy\ voucher\ benefits\ for\ seasonal\ workers|lindy\ voucher\ benefit\ for\ contract\ workers|lindy\ voucher\ benefits\ for\ contract\ workers|lindy\ voucher\ benefit\ for\ hybrid\ workers|lindy\ voucher\ benefits\ for\ hybrid\ workers|lindy\ voucher\ benefit\ options|lindy\ voucher\ benefits\ options|lindy\ voucher\ benefit\ option|lindy\ voucher\ benefit\ for\ volunteers|lindy\ voucher\ benefits\ for\ volunteers|lindy\ voucher\ benefits\?|lindy\ voucher\ benefits:|lindy\ voucher\ benefits\.|lindy\ voucher\ benefits!|lindy\ voucher\ benefits\)|lindy\ voucher\ benefit\ included\ for\ all|employees\ lindy\ voucher\ benefit|employees\ lindy\ voucher\ benefits|a\ lindy\ voucher\ benefit\ for\ employees|a\ lindy\ voucher\ benefit\ for\ staff|the\ lindy\ voucher\ benefit\ for\ employees|the\ lindy\ voucher\ benefit\ for\ staff|lindy\ voucher\ benefit\ for\ the\ whole\ team|lindy\ voucher\ benefits\ for\ the\ whole\ team|lindy\ voucher\ benefit\ for\ everybody|lindy\ voucher\ benefits\ for\ everybody|paid\ lindy\ voucher\ benefit|paid\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ reimbursement|lindy\ voucher\ benefits\ reimbursement|lindy\ voucher\ benefit\ for\ new\ staff|lindy\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ lindy\ voucher\ benefit|includes\ generous\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\ for\ new\ employees|lindy\ voucher\ benefits\ for\ new\ employees|lindy\ voucher\ benefit\ for\ all|lindy\ voucher\ benefits\ for\ all|lindy\ voucher\ benefit\ for\ the\ staff|lindy\ voucher\ benefits\ for\ the\ staff|lindy\ voucher\ benefit\ for\ the\ employees|lindy\ voucher\ benefits\ for\ the\ employees|lindy\ voucher\ benefit\ for\ people|lindy\ voucher\ benefits\ for\ people|lindy\ voucher\ benefit\ for\ the\ office|lindy\ voucher\ benefits\ for\ the\ office|offers\ lindy\ voucher\ benefit|offers\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ at\ no\ cost|lindy\ voucher\ benefits\ at\ no\ cost|lindy\ voucher\ benefit\ annually|lindy\ voucher\ benefits\ annually|lindy\ voucher\ benefit\ yearly|lindy\ voucher\ benefits\ yearly|lindy\ voucher\ benefit\ for\ staff\ members|lindy\ voucher\ benefits\ for\ staff\ members|lindy\ voucher\ benefit\ of\ \$75|lindy\ voucher\ benefit\ of\ \$150|lindy\ voucher\ benefit\ of\ \$1000|yearly\ lindy\ voucher\ benefit|yearly\ lindy\ voucher\ benefits|we\ offer\ a\ lindy\ voucher\ benefit|we\ offer\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\ applies|lindy\ voucher\ benefits\ apply|lindy\ voucher\ benefit\ eligibility|lindy\ voucher\ benefits\ eligibility|lindy\ voucher\ benefit\ for\ freelancers|lindy\ voucher\ benefits\ for\ freelancers|lindy\ voucher\ benefit\ for\ gig\ workers|lindy\ voucher\ benefit\ for\ shift\ workers|lindy\ voucher\ benefit\ for\ night\ staff|lindy\ voucher\ benefit\ for\ weekend\ staff|lindy\ voucher\ benefit\ for\ hourly\ staff|lindy\ voucher\ benefit\ for\ managers|lindy\ voucher\ benefit\ for\ directors|lindy\ voucher\ benefit\ for\ drivers|lindy\ voucher\ benefit\ for\ nurses|lindy\ voucher\ benefit\ for\ trainees|lindy\ voucher\ benefit\ for\ part\-time\ workers|lindy\ voucher\ benefits\ for\ part\-time\ workers|lindy\ voucher\ benefit\ for\ full\-time\ workers|lindy\ voucher\ benefits\ for\ full\-time\ workers|lindy\ voucher\ benefit\ for\ our\ contractors|lindy\ voucher\ benefits\ for\ our\ contractors|lindy\ voucher\ benefit\ of\ \$250|lindy\ voucher\ benefit\ of\ \$300|lindy\ voucher\ benefit\ worth\ \$100|lindy\ voucher\ benefit\ worth\ \$500|lindy\ voucher\ benefit\ up\ to\ \$100|lindy\ voucher\ benefits\ up\ to\ \$100|lindy\ voucher\ benefit\ \(monthly\)|lindy\ voucher\ benefits\ \(monthly\)|lindy\ voucher\ benefit\ \(remote\)|lindy\ voucher\ benefit\ \(for\ employees\)|lindy\ voucher\ benefit\ subsidy|lindy\ voucher\ benefit\ discount|lindy\ voucher\ benefit\ voucher|subsidized\ lindy\ voucher\ benefit|subsidized\ lindy\ voucher\ benefits|company\ lindy\ voucher\ benefit|company\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ –\ program|lindy\ voucher\ benefit\ –\ included|lindy\ voucher\ benefit!!|lindy\ voucher\ benefits!!|lindy\ voucher\ benefit!\?|lindy\ voucher\ benefit\ for\ students|lindy\ voucher\ benefits\ for\ students|lindy\ voucher\ benefit\ for\ learners|lindy\ voucher\ benefits\ for\ learners|lindy\ voucher\ benefit\ for\ pupils|lindy\ voucher\ benefit\ for\ teachers|lindy\ voucher\ benefit\ for\ parents|lindy\ voucher\ benefit\ for\ graduates|lindy\ voucher\ benefit\ for\ alumni|lindy\ voucher\ benefit\ for\ a\ student|student\ lindy\ voucher\ benefit|student\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ credit|lindy\ voucher\ benefits\ credit|lindy\ voucher\ benefit\ credits|lindy\ voucher\ benefit\ worth\ \$250|lindy\ voucher\ benefits\ worth\ \$250|lindy\ voucher\ benefit\ worth\ \$50|lindy\ voucher\ benefit\ worth\ \$200|lindy\ voucher\ benefit\ worth\ \$75|lindy\ voucher\ benefit\ worth\ \$150|lindy\ voucher\ benefit\ of\ \$500|lindy\ voucher\ benefits\ of\ \$500|lindy\ voucher\ benefit\ up\ to\ \$250|lindy\ voucher\ benefits\ up\ to\ \$250|lindy\ voucher\ benefit\ allowance|lindy\ voucher\ benefits\ allowance|lindy\ voucher\ benefit\ cashback|lindy\ voucher\ benefit\ rebate|lindy\ voucher\ benefit\ refund|lindy\ voucher\ benefit\-programs|lindy\ voucher\ benefits\-programs|lindy\ voucher\ benefit\-plans|lindy\ voucher\ benefit\-packages|lindy\ voucher\ benefit–program|lindy\ voucher\ benefit–programs|lindy\ voucher\ benefit–plan|lindy\ voucher\ benefit–plans|lindy\ voucher\ benefit–package|lindy\ voucher\ benefit–packages|lindy\ voucher\ benefits–program|lindy\ voucher\ benefits–programs|lindy\ voucher\ benefit—program|lindy\ voucher\ benefit—programs|lindy\ voucher\ benefit—plan|lindy\ voucher\ benefit—package|lindy\ voucher\ benefit\ \(staff\)|lindy\ voucher\ benefits\ \(staff\)|lindy\ voucher\ benefit\ \(employees\)|lindy\ voucher\ benefit\ \(team\)|lindy\ voucher\ benefit\ \(all\ staff\)|lindy\ voucher\ benefit\ \(everyone\)|lindy\ voucher\ benefit\ \(for\ staff\)|no\ lindy\ voucher\ benefit|no\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ policy|lindy\ voucher\ benefits\ policy|lindy\ voucher\ benefit\ policies|lindy\ voucher\ benefits–plan|lindy\ voucher\ benefits–plans|lindy\ voucher\ benefits–package|lindy\ voucher\ benefits–packages|lindy\ voucher\ benefits—program|lindy\ voucher\ benefits—programs|lindy\ voucher\ benefits—plan|lindy\ voucher\ benefits—plans|lindy\ voucher\ benefits—package|lindy\ voucher\ benefits—packages|lindy\ voucher\ benefit—plans|lindy\ voucher\ benefit—packages|lindy\ voucher\ benefit\-perk|lindy\ voucher\ benefit\-perks|lindy\ voucher\ benefits\-perk|lindy\ voucher\ benefit\-scheme|lindy\ voucher\ benefit\-schemes|lindy\ voucher\ benefit\-option|lindy\ voucher\ benefit\-options|lindy\ voucher\ benefit\-policy|lindy\ voucher\ benefit\-policies|lindy\ voucher\ benefit\-entitlement|lindy\ voucher\ benefit\-reimbursement|lindy\ voucher\ benefit\-stipend|lindy\ voucher\ benefit\-allowance|a\ lindy\ voucher\ benefit\ plan|a\ lindy\ voucher\ benefit\ plans|a\ lindy\ voucher\ benefit\ package|a\ lindy\ voucher\ benefit\ packages|a\ lindy\ voucher\ benefits\ plan|a\ lindy\ voucher\ benefits\ package|a\ lindy\ voucher\ benefit\ perk|a\ lindy\ voucher\ benefit\ scheme|a\ lindy\ voucher\ benefit\ policy|the\ lindy\ voucher\ benefit\ plan|the\ lindy\ voucher\ benefit\ package|the\ lindy\ voucher\ benefits\ plan|the\ lindy\ voucher\ benefits\ package|the\ lindy\ voucher\ benefit\ perk|the\ lindy\ voucher\ benefit\ scheme|lindy\ voucher\ benefit\ today|lindy\ voucher\ benefits\ today|lindy\ voucher\ benefit\ now|lindy\ voucher\ benefits\ now|lindy\ voucher\ benefit\ plan\ today|lindy\ voucher\ benefit\ program\ today|lindy\ voucher\ benefit\ of\ \$400|lindy\ voucher\ benefits\ of\ \$400|lindy\ voucher\ benefit\ worth\ \$400|lindy\ voucher\ benefits\ worth\ \$400|lindy\ voucher\ benefit\ up\ to\ \$400|lindy\ voucher\ benefits\ up\ to\ \$400|lindy\ voucher\ benefit\ of\ \$600|lindy\ voucher\ benefits\ of\ \$600|lindy\ voucher\ benefit\ worth\ \$600|lindy\ voucher\ benefits\ worth\ \$600|lindy\ voucher\ benefit\ up\ to\ \$600|lindy\ voucher\ benefits\ up\ to\ \$600|lindy\ voucher\ benefit\ of\ \$800|lindy\ voucher\ benefits\ of\ \$800|lindy\ voucher\ benefit\ worth\ \$800|lindy\ voucher\ benefits\ worth\ \$800|lindy\ voucher\ benefit\ up\ to\ \$800|lindy\ voucher\ benefits\ up\ to\ \$800|lindy\ voucher\ benefit\ for\ dads|lindy\ voucher\ benefits\ for\ dads|lindy\ voucher\ benefit\ for\ fathers|lindy\ voucher\ benefits\ for\ fathers|lindy\ voucher\ benefits\ for\ parents|lindy\ voucher\ benefit\ for\ crew|lindy\ voucher\ benefits\ for\ crew|lindy\ voucher\ benefit\ for\ aides|lindy\ voucher\ benefits\ for\ aides|lindy\ voucher\ benefit\ for\ temps|lindy\ voucher\ benefits\ for\ temps|lindy\ voucher\ benefit\ for\ helpers|lindy\ voucher\ benefits\ for\ helpers|lindy\ voucher\ benefit\ for\ apprentices|lindy\ voucher\ benefits\ for\ apprentices|lindy\ voucher\ benefit\ for\ applicants|lindy\ voucher\ benefits\ for\ applicants|lindy\ voucher\ benefit\ for\ candidates|lindy\ voucher\ benefits\ for\ candidates|lindy\ voucher\ benefit\ for\ executives|lindy\ voucher\ benefits\ for\ executives|lindy\ voucher\ benefit\ bonus|lindy\ voucher\ benefits\ bonus|lindy\ voucher\ benefit\ grant|lindy\ voucher\ benefits\ grant|lindy\ voucher\ benefit\ points|lindy\ voucher\ benefits\ points|lindy\ voucher\ benefit\ reward|lindy\ voucher\ benefits\ reward|lindy\ voucher\ benefit\ coverage|lindy\ voucher\ benefits\ coverage|lindy\ voucher\ benefit\ fund|lindy\ voucher\ benefits\ fund|lindy\ voucher\ benefit\ support|lindy\ voucher\ benefits\ support|additional\ lindy\ voucher\ benefit|additional\ lindy\ voucher\ benefits|extra\ lindy\ voucher\ benefit|extra\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ \$400|lindy\ voucher\ benefits\ \$400|lindy\ voucher\ benefit\ \$600|lindy\ voucher\ benefits\ \$600|lindy\ voucher\ benefit\ \$800|lindy\ voucher\ benefits\ \$800|lindy\ voucher\ benefit\ \$900|lindy\ voucher\ benefits\ \$900|lindy\ voucher\ benefit\ of\ \$900|lindy\ voucher\ benefits\ of\ \$900|lindy\ voucher\ benefit\ worth\ \$900|lindy\ voucher\ benefits\ worth\ \$900|lindy\ voucher\ benefit\ up\ to\ \$900|lindy\ voucher\ benefits\ up\ to\ \$900|lindy\ voucher\ benefit\ for\ moms|lindy\ voucher\ benefits\ for\ moms|lindy\ voucher\ benefit\ for\ mothers|lindy\ voucher\ benefits\ for\ mothers|lindy\ voucher\ benefit\ for\ kids|lindy\ voucher\ benefits\ for\ kids|lindy\ voucher\ benefit\ for\ children|lindy\ voucher\ benefits\ for\ children|lindy\ voucher\ benefit\ for\ seniors|lindy\ voucher\ benefits\ for\ seniors|lindy\ voucher\ benefit\ for\ retirees|lindy\ voucher\ benefits\ for\ retirees|lindy\ voucher\ benefit\ for\ veterans|lindy\ voucher\ benefits\ for\ veterans|lindy\ voucher\ benefit\ for\ spouses|lindy\ voucher\ benefits\ for\ spouses|lindy\ voucher\ benefit\ for\ partners|lindy\ voucher\ benefits\ for\ partners|lindy\ voucher\ benefit\ for\ families|lindy\ voucher\ benefits\ for\ families|lindy\ voucher\ benefit\ for\ dependents|lindy\ voucher\ benefits\ for\ dependents|lindy\ voucher\ benefit\ card|lindy\ voucher\ benefits\ card|lindy\ voucher\ benefit\ pass|lindy\ voucher\ benefits\ pass|lindy\ voucher\ benefit\ access|lindy\ voucher\ benefits\ access|lindy\ voucher\ benefit\ entry|lindy\ voucher\ benefits\ entry|lindy\ voucher\ benefit\ \$1000|lindy\ voucher\ benefits\ \$1000|lindy\ voucher\ benefit\ worth\ \$1000|lindy\ voucher\ benefits\ worth\ \$1000|lindy\ voucher\ benefit\ up\ to\ \$1000|lindy\ voucher\ benefits\ up\ to\ \$1000|lindy\ voucher\ benefit\ \$125|lindy\ voucher\ benefits\ \$125|lindy\ voucher\ benefit\ \$175|lindy\ voucher\ benefits\ \$175|lindy\ voucher\ benefit\ for\ grandparents|lindy\ voucher\ benefits\ for\ grandparents|lindy\ voucher\ benefit\ for\ toddlers|lindy\ voucher\ benefits\ for\ toddlers|lindy\ voucher\ benefit\ for\ infants|lindy\ voucher\ benefits\ for\ infants|lindy\ voucher\ benefit\ for\ babies|lindy\ voucher\ benefits\ for\ babies|lindy\ voucher\ benefit\ for\ teens|lindy\ voucher\ benefits\ for\ teens|lindy\ voucher\ benefit\ for\ teenagers|lindy\ voucher\ benefits\ for\ teenagers|lindy\ voucher\ benefit\ for\ adults|lindy\ voucher\ benefits\ for\ adults|lindy\ voucher\ benefit\ for\ women|lindy\ voucher\ benefits\ for\ women|lindy\ voucher\ benefit\ for\ men|lindy\ voucher\ benefits\ for\ men|lindy\ voucher\ benefit\ for\ girls|lindy\ voucher\ benefits\ for\ girls|lindy\ voucher\ benefit\ for\ boys|lindy\ voucher\ benefits\ for\ boys|lindy\ voucher\ benefit\ ticket|lindy\ voucher\ benefits\ ticket|lindy\ voucher\ benefits\ voucher|lindy\ voucher\ benefit\ membership|lindy\ voucher\ benefits\ membership|lindy\ voucher\ benefit\ subscription|lindy\ voucher\ benefits\ subscription|lindy\ voucher\ benefit\ \$1500|lindy\ voucher\ benefits\ \$1500|lindy\ voucher\ benefit\ worth\ \$1500|lindy\ voucher\ benefits\ worth\ \$1500|lindy\ voucher\ benefit\ up\ to\ \$1500|lindy\ voucher\ benefits\ up\ to\ \$1500|lindy\ voucher\ benefit\ \$225|lindy\ voucher\ benefits\ \$225|lindy\ voucher\ benefit\ \$275|lindy\ voucher\ benefits\ \$275|lindy\ voucher\ benefit\ is\ included|lindy\ voucher\ benefits\ are\ included|lindy\ voucher\ benefit\ is\ provided|lindy\ voucher\ benefits\ are\ provided|lindy\ voucher\ benefit\ \-\ included|lindy\ voucher\ benefits\ \-\ included|lindy\ voucher\ benefit\ \-\ provided|lindy\ voucher\ benefits\ \-\ provided|a\ monthly\ lindy\ voucher\ benefit|a\ monthly\ lindy\ voucher\ benefits|the\ monthly\ lindy\ voucher\ benefit|lindy\ voucher\ benefit\ per\ month|lindy\ voucher\ benefits\ per\ month|lindy\ voucher\ benefit\ per\ year|lindy\ voucher\ benefits\ per\ year|lindy\ voucher\ benefit\ \(worth\ \$100\)|lindy\ voucher\ benefits\ \(worth\ \$100\)|lindy\ voucher\ benefit\ \&\ more|lindy\ voucher\ benefits\ \&\ more|lindy\ voucher\ benefit\ from\ day\ one|lindy\ voucher\ benefits\ from\ day\ one|lindy\ voucher\ benefit\ for\ every\ employee|lindy\ voucher\ benefits\ for\ every\ employee|lindy\ voucher\ benefit\ for\ each\ employee|lindy\ voucher\ benefits\ for\ each\ employee|lindy\ voucher\ benefit\ for\ every\ worker|lindy\ voucher\ benefits\ for\ every\ worker|lindy\ voucher\ benefit\ for\ each\ worker|lindy\ voucher\ benefits\ for\ each\ worker|lindy\ voucher\ benefit\ for\ employee|lindy\ voucher\ benefits\ for\ employee|lindy\ voucher\ benefit\ for\ worker|lindy\ voucher\ benefits\ for\ worker|lindy\ voucher\ benefit\ for\ all\ the\ staff|lindy\ voucher\ benefits\ for\ all\ the\ staff|lindy\ voucher\ benefit\ for\ all\ the\ employees|lindy\ voucher\ benefits\ for\ all\ the\ employees|lindy\ voucher\ benefit\ perks|lindy\ voucher\ benefits\ perks|lindy\ voucher\ benefit\ weekly|lindy\ voucher\ benefits\ weekly|lindy\ voucher\ benefit\ \$700|lindy\ voucher\ benefits\ \$700|lindy\ voucher\ benefit\ \$500|lindy\ voucher\ benefits\ \$500|lindy\ voucher\ benefit\ worth\ \$950|lindy\ voucher\ benefits\ worth\ \$950|lindy\ voucher\ benefit\ worth\ \$700|lindy\ voucher\ benefits\ worth\ \$700|lindy\ voucher\ benefit\ up\ to\ \$700|lindy\ voucher\ benefits\ up\ to\ \$700|lindy\ voucher\ benefit\ for\ sons|lindy\ voucher\ benefits\ for\ sons|lindy\ voucher\ benefit\ for\ daughters|lindy\ voucher\ benefits\ for\ daughters|lindy\ voucher\ benefit\ for\ siblings|lindy\ voucher\ benefits\ for\ siblings|lindy\ voucher\ benefit\ for\ brothers|lindy\ voucher\ benefits\ for\ brothers|lindy\ voucher\ benefit\ for\ sisters|lindy\ voucher\ benefits\ for\ sisters|lindy\ voucher\ benefit\ for\ husbands|lindy\ voucher\ benefits\ for\ husbands|lindy\ voucher\ benefit\ for\ wives|lindy\ voucher\ benefits\ for\ wives|lindy\ voucher\ benefit\ for\ grandchildren|lindy\ voucher\ benefits\ for\ grandchildren|lindy\ voucher\ benefit\ for\ nieces|lindy\ voucher\ benefits\ for\ nieces|lindy\ voucher\ benefit\ for\ nephews|lindy\ voucher\ benefits\ for\ nephews|lindy\ voucher\ benefit\ for\ uncles|lindy\ voucher\ benefits\ for\ uncles|lindy\ voucher\ benefit\ for\ aunts|lindy\ voucher\ benefits\ for\ aunts|lindy\ voucher\ benefit\ for\ cousins|lindy\ voucher\ benefits\ for\ cousins|lindy\ voucher\ benefit\ wallet|lindy\ voucher\ benefits\ wallet|lindy\ voucher\ benefit\ gift|lindy\ voucher\ benefits\ gift|lindy\ voucher\ benefit\ coupon|lindy\ voucher\ benefits\ coupon|lindy\ voucher\ benefit\ deal|lindy\ voucher\ benefits\ deal|lindy\ voucher\ benefit\ credit\ card|lindy\ voucher\ benefits\ credit\ card|lindy\ voucher\ benefit\ gift\ card|lindy\ voucher\ benefits\ gift\ card|lindy\ voucher\ benefit\ \$2000|lindy\ voucher\ benefits\ \$2000|lindy\ voucher\ benefit\ worth\ \$2000|lindy\ voucher\ benefits\ worth\ \$2000|lindy\ voucher\ benefit\ up\ to\ \$2000|lindy\ voucher\ benefits\ up\ to\ \$2000|lindy\ voucher\ benefit\ \$325|lindy\ voucher\ benefits\ \$325|lindy\ voucher\ benefit\ \$375|lindy\ voucher\ benefits\ \$375|lindy\ voucher\ benefit…|lindy\ voucher\ benefits…|lindy\ voucher\ benefit\ …|lindy\ voucher\ benefits\ …|lindy\ voucher\ benefit\-|lindy\ voucher\ benefits\-|lindy\ voucher\ benefit\ \-|lindy\ voucher\ benefits\ \-|lindy\ voucher\ benefit–|lindy\ voucher\ benefits–|lindy\ voucher\ benefit—|lindy\ voucher\ benefits—|lindy\ voucher\ benefit\ wallet\ for\ employees|lindy\ voucher\ benefits\ wallet\ for\ employees|lindy\ voucher\ benefit\ wallet\ for\ staff|lindy\ voucher\ benefits\ wallet\ for\ staff|lindy\ voucher\ benefit\ for\ in\-laws|lindy\ voucher\ benefits\ for\ in\-laws|lindy\ voucher\ benefit\ for\ stepchildren|lindy\ voucher\ benefits\ for\ stepchildren|lindy\ voucher\ benefit\ for\ stepkids|lindy\ voucher\ benefits\ for\ stepkids|lindy\ voucher\ benefit\ for\ foster\ children|lindy\ voucher\ benefits\ for\ foster\ children|lindy\ voucher\ benefit\ for\ adopted\ children|lindy\ voucher\ benefits\ for\ adopted\ children|lindy\ voucher\ benefit\ for\ godchildren|lindy\ voucher\ benefits\ for\ godchildren|lindy\ voucher\ benefit\ for\ grandsons|lindy\ voucher\ benefits\ for\ grandsons|lindy\ voucher\ benefit\ for\ granddaughters|lindy\ voucher\ benefits\ for\ granddaughters|lindy\ voucher\ benefit\ for\ great\-grandchildren|lindy\ voucher\ benefits\ for\ great\-grandchildren|lindy\ voucher\ benefit\ for\ parents\-in\-law|lindy\ voucher\ benefits\ for\ parents\-in\-law|lindy\ voucher\ benefit\ for\ mothers\-in\-law|lindy\ voucher\ benefits\ for\ mothers\-in\-law|lindy\ voucher\ benefit\ for\ fathers\-in\-law|lindy\ voucher\ benefits\ for\ fathers\-in\-law|lindy\ voucher\ benefit\ for\ sisters\-in\-law|lindy\ voucher\ benefits\ for\ sisters\-in\-law|lindy\ voucher\ benefit\ for\ brothers\-in\-law|lindy\ voucher\ benefits\ for\ brothers\-in\-law|lindy\ voucher\ benefit\ check|lindy\ voucher\ benefits\ check|lindy\ voucher\ benefit\ payout|lindy\ voucher\ benefits\ payout|lindy\ voucher\ benefit\ app|lindy\ voucher\ benefits\ app|lindy\ voucher\ benefit\ portal|lindy\ voucher\ benefits\ portal|lindy\ voucher\ benefit\ account|lindy\ voucher\ benefits\ account|lindy\ voucher\ benefit\ balance|lindy\ voucher\ benefits\ balance|lindy\ voucher\ benefit\ \$2500|lindy\ voucher\ benefits\ \$2500|lindy\ voucher\ benefit\ worth\ \$2500|lindy\ voucher\ benefits\ worth\ \$2500|lindy\ voucher\ benefit\ up\ to\ \$2500|lindy\ voucher\ benefits\ up\ to\ \$2500|lindy\ voucher\ benefit\ \$100|lindy\ voucher\ benefits\ \$100|lindy\ voucher\ benefit\ \$425|lindy\ voucher\ benefits\ \$425|lindy\ voucher\ benefit\ \$475|lindy\ voucher\ benefits\ \$475|lindy\ voucher\ benefit\ each\ month|lindy\ voucher\ benefits\ each\ month|lindy\ voucher\ benefit\ every\ month|lindy\ voucher\ benefits\ every\ month|lindy\ voucher\ benefit\ each\ year|lindy\ voucher\ benefits\ each\ year|lindy\ voucher\ benefit\ every\ year|lindy\ voucher\ benefits\ every\ year|lindy\ voucher\ benefit\ each\ week|lindy\ voucher\ benefits\ each\ week|lindy\ voucher\ benefit\ every\ week|lindy\ voucher\ benefits\ every\ week|lindy\ voucher\ benefit\ each\ day|lindy\ voucher\ benefits\ each\ day|lindy\ voucher\ benefit\ every\ day|lindy\ voucher\ benefits\ every\ day|lindy\ voucher\ benefit\ per\ week|lindy\ voucher\ benefits\ per\ week|lindy\ voucher\ benefit\ per\ day|lindy\ voucher\ benefits\ per\ day|lindy\ voucher\ benefit;|lindy\ voucher\ benefits;|lindy\ voucher\ benefit,|lindy\ voucher\ benefits,|lindy\ voucher\ benefit\ check\ for\ employees|lindy\ voucher\ benefits\ check\ for\ employees|lindy\ voucher\ benefit\ account\ for\ staff|lindy\ voucher\ benefits\ account\ for\ staff|free\ lindy\ voucher\ benefits\ for\ all\ staff|free\ lindy\ voucher\ benefit\ for\ all\ employees|free\ lindy\ voucher\ benefits\ for\ all\ employees|free\ lindy\ voucher\ benefits\ for\ team|free\ lindy\ voucher\ benefit\ for\ volunteers|free\ lindy\ voucher\ benefits\ for\ volunteers|free\ lindy\ voucher\ benefit\ for\ workers|free\ lindy\ voucher\ benefits\ for\ workers|free\ lindy\ voucher\ benefit\ for\ everyone|free\ lindy\ voucher\ benefits\ for\ everyone|free\ lindy\ voucher\ benefit\ for\ team\ members|free\ lindy\ voucher\ benefits\ for\ team\ members|free\ lindy\ voucher\ benefit\ for\ colleagues|free\ lindy\ voucher\ benefits\ for\ colleagues|includes\ lindy\ voucher\ benefit\ for\ staff|includes\ lindy\ voucher\ benefits\ for\ staff|includes\ lindy\ voucher\ benefit\ for\ employees|includes\ lindy\ voucher\ benefits\ for\ employees|includes\ lindy\ voucher\ benefit\ for\ all\ staff|includes\ lindy\ voucher\ benefits\ for\ all\ staff|includes\ lindy\ voucher\ benefit\ for\ all\ employees|includes\ lindy\ voucher\ benefits\ for\ all\ employees|includes\ lindy\ voucher\ benefit\ for\ team|includes\ lindy\ voucher\ benefits\ for\ team|includes\ lindy\ voucher\ benefit\ for\ volunteers|includes\ lindy\ voucher\ benefits\ for\ volunteers|includes\ lindy\ voucher\ benefit\ for\ workers|includes\ lindy\ voucher\ benefits\ for\ workers|includes\ lindy\ voucher\ benefit\ for\ everyone|includes\ lindy\ voucher\ benefits\ for\ everyone|includes\ lindy\ voucher\ benefit\ for\ team\ members|includes\ lindy\ voucher\ benefits\ for\ team\ members|includes\ lindy\ voucher\ benefit\ for\ colleagues|includes\ lindy\ voucher\ benefits\ for\ colleagues|with\ lindy\ voucher\ benefit\ for\ staff|with\ lindy\ voucher\ benefits\ for\ staff|with\ lindy\ voucher\ benefit\ for\ employees|with\ lindy\ voucher\ benefits\ for\ employees|with\ lindy\ voucher\ benefit\ for\ all\ staff|with\ lindy\ voucher\ benefits\ for\ all\ staff|with\ lindy\ voucher\ benefit\ for\ all\ employees|with\ lindy\ voucher\ benefits\ for\ all\ employees|with\ lindy\ voucher\ benefit\ for\ team|with\ lindy\ voucher\ benefits\ for\ team|with\ lindy\ voucher\ benefit\ for\ volunteers|with\ lindy\ voucher\ benefits\ for\ volunteers|with\ lindy\ voucher\ benefit\ for\ workers|with\ lindy\ voucher\ benefits\ for\ workers|with\ lindy\ voucher\ benefit\ for\ everyone|with\ lindy\ voucher\ benefits\ for\ everyone|with\ lindy\ voucher\ benefit\ for\ team\ members|with\ lindy\ voucher\ benefits\ for\ team\ members|with\ lindy\ voucher\ benefit\ for\ colleagues|with\ lindy\ voucher\ benefits\ for\ colleagues|our\ lindy\ voucher\ benefits\ for\ employees|our\ lindy\ voucher\ benefit\ for\ all\ staff|our\ lindy\ voucher\ benefits\ for\ all\ staff|our\ lindy\ voucher\ benefit\ for\ all\ employees|our\ lindy\ voucher\ benefits\ for\ all\ employees|our\ lindy\ voucher\ benefits\ for\ team|our\ lindy\ voucher\ benefit\ for\ volunteers|our\ lindy\ voucher\ benefits\ for\ volunteers|our\ lindy\ voucher\ benefit\ for\ workers|our\ lindy\ voucher\ benefits\ for\ workers|our\ lindy\ voucher\ benefit\ for\ everyone|our\ lindy\ voucher\ benefits\ for\ everyone|our\ lindy\ voucher\ benefit\ for\ team\ members|our\ lindy\ voucher\ benefits\ for\ team\ members|our\ lindy\ voucher\ benefit\ for\ colleagues|our\ lindy\ voucher\ benefits\ for\ colleagues|your\ lindy\ voucher\ benefits\ for\ staff|your\ lindy\ voucher\ benefit\ for\ employees|your\ lindy\ voucher\ benefits\ for\ employees|your\ lindy\ voucher\ benefit\ for\ all\ staff|your\ lindy\ voucher\ benefits\ for\ all\ staff|your\ lindy\ voucher\ benefit\ for\ all\ employees|your\ lindy\ voucher\ benefits\ for\ all\ employees|your\ lindy\ voucher\ benefit\ for\ team|your\ lindy\ voucher\ benefits\ for\ team|your\ lindy\ voucher\ benefit\ for\ volunteers|your\ lindy\ voucher\ benefits\ for\ volunteers|your\ lindy\ voucher\ benefit\ for\ workers|your\ lindy\ voucher\ benefits\ for\ workers|your\ lindy\ voucher\ benefit\ for\ everyone|your\ lindy\ voucher\ benefits\ for\ everyone|your\ lindy\ voucher\ benefit\ for\ team\ members|your\ lindy\ voucher\ benefits\ for\ team\ members|your\ lindy\ voucher\ benefit\ for\ colleagues|your\ lindy\ voucher\ benefits\ for\ colleagues|lindy\ voucher\ benefit\ for\ widows|lindy\ voucher\ benefits\ for\ widows|lindy\ voucher\ benefit\ for\ widowers|lindy\ voucher\ benefits\ for\ widowers|lindy\ voucher\ benefit\ for\ orphans|lindy\ voucher\ benefits\ for\ orphans|lindy\ voucher\ benefit\ for\ foster\ parents|lindy\ voucher\ benefits\ for\ foster\ parents|lindy\ voucher\ benefit\ for\ single\ parents|lindy\ voucher\ benefits\ for\ single\ parents|lindy\ voucher\ benefit\ for\ new\ parents|lindy\ voucher\ benefits\ for\ new\ parents|lindy\ voucher\ benefit\ for\ expecting\ mothers|lindy\ voucher\ benefits\ for\ expecting\ mothers|lindy\ voucher\ benefit\ for\ pregnant\ women|lindy\ voucher\ benefits\ for\ pregnant\ women|lindy\ voucher\ benefit\ helpline|lindy\ voucher\ benefits\ helpline|lindy\ voucher\ benefit\ hotline|lindy\ voucher\ benefits\ hotline|lindy\ voucher\ benefit\ center|lindy\ voucher\ benefits\ center|lindy\ voucher\ benefit\ centre|lindy\ voucher\ benefits\ centre|lindy\ voucher\ benefit\ office|lindy\ voucher\ benefits\ office|lindy\ voucher\ benefit\ desk|lindy\ voucher\ benefits\ desk|lindy\ voucher\ benefit\ line|lindy\ voucher\ benefits\ line|lindy\ voucher\ benefit\ \$3000|lindy\ voucher\ benefits\ \$3000|lindy\ voucher\ benefit\ worth\ \$3000|lindy\ voucher\ benefits\ worth\ \$3000|lindy\ voucher\ benefit\ up\ to\ \$3000|lindy\ voucher\ benefits\ up\ to\ \$3000|lindy\ voucher\ benefit\ \$525|lindy\ voucher\ benefits\ \$525|lindy\ voucher\ benefit\ \$575|lindy\ voucher\ benefits\ \$575|lindy\ voucher\ benefit\ twice\ a\ month|lindy\ voucher\ benefits\ twice\ a\ month|lindy\ voucher\ benefit\ twice\ a\ year|lindy\ voucher\ benefits\ twice\ a\ year|lindy\ voucher\ benefit\ once\ a\ month|lindy\ voucher\ benefits\ once\ a\ month|lindy\ voucher\ benefit\ once\ a\ year|lindy\ voucher\ benefits\ once\ a\ year|lindy\ voucher\ benefit\.\.|lindy\ voucher\ benefits\.\.|free\ lindy\-voucher\ benefit|free\ lindy\-voucher\ benefits|includes\ lindy\-voucher\ benefit|includes\ lindy\-voucher\ benefits|with\ lindy\-voucher\ benefit|with\ lindy\-voucher\ benefits|our\ lindy\-voucher\ benefit|our\ lindy\-voucher\ benefits|your\ lindy\-voucher\ benefit|your\ lindy\-voucher\ benefits|a\ lindy\-voucher\ benefits|the\ lindy\-voucher\ benefit|monthly\ lindy\-voucher\ benefit|monthly\ lindy\-voucher\ benefits|annual\ lindy\-voucher\ benefit|annual\ lindy\-voucher\ benefits|generous\ lindy\-voucher\ benefit|generous\ lindy\-voucher\ benefits|paid\ lindy\-voucher\ benefit|paid\ lindy\-voucher\ benefits|lindy\-voucher\ benefits\ for\ employees|lindy\-voucher\ benefits\ for\ all\ staff|lindy\-voucher\ benefits\ for\ all\ employees|lindy\-voucher\ benefits\ for\ team|lindy\-voucher\ benefit\ for\ volunteers|lindy\-voucher\ benefits\ for\ volunteers|lindy\-voucher\ benefit\ for\ workers|lindy\-voucher\ benefits\ for\ workers|lindy\-voucher\ benefit\ for\ everyone|lindy\-voucher\ benefits\ for\ everyone|lindy\-voucher\ benefit\ for\ team\ members|lindy\-voucher\ benefits\ for\ team\ members|lindy\-voucher\ benefit\ for\ colleagues|lindy\-voucher\ benefits\ for\ colleagues|lindy\-voucher\ benefit\ for\ contractors|lindy\-voucher\ benefits\ for\ contractors|lindy\-voucher\ benefit\ for\ interns|lindy\-voucher\ benefits\ for\ interns|lindy\-voucher\ benefit\ package|lindy\-voucher\ benefits\ package|lindy\-voucher\ benefit\ scheme|lindy\-voucher\ benefits\ scheme|lindy\-voucher\ benefit\ policy|lindy\-voucher\ benefits\ policy|lindy\-voucher\ benefit\ perk|lindy\-voucher\ benefits\ perk|lindy\-voucher\ benefit\ options|lindy\-voucher\ benefits\ options|lindy\ voucher\ benefit\ \$3500|lindy\ voucher\ benefits\ \$3500|lindy\ voucher\ benefit\ worth\ \$3500|lindy\ voucher\ benefits\ worth\ \$3500|lindy\ voucher\ benefit\ up\ to\ \$3500|lindy\ voucher\ benefits\ up\ to\ \$3500|lindy\ voucher\ benefit\ \$625|lindy\ voucher\ benefits\ \$625|lindy\ voucher\ benefit\ \$675|lindy\ voucher\ benefits\ \$675|lindy\ voucher\ benefit\ for\ stepparents|lindy\ voucher\ benefits\ for\ stepparents|lindy\ voucher\ benefit\ for\ stepmothers|lindy\ voucher\ benefits\ for\ stepmothers|lindy\ voucher\ benefit\ for\ stepfathers|lindy\ voucher\ benefits\ for\ stepfathers|lindy\ voucher\ benefit\ for\ godparents|lindy\ voucher\ benefits\ for\ godparents|lindy\ voucher\ benefit\ for\ godmothers|lindy\ voucher\ benefits\ for\ godmothers|lindy\ voucher\ benefit\ for\ godfathers|lindy\ voucher\ benefits\ for\ godfathers|lindy\ voucher\ benefit\ for\ boyfriends|lindy\ voucher\ benefits\ for\ boyfriends|lindy\ voucher\ benefit\ for\ girlfriends|lindy\ voucher\ benefits\ for\ girlfriends|lindy\ voucher\ benefit\ marketplace|lindy\ voucher\ benefits\ marketplace|lindy\ voucher\ benefit\ store|lindy\ voucher\ benefits\ store|lindy\ voucher\ benefit\ shop|lindy\ voucher\ benefits\ shop|lindy\ voucher\ benefit\ catalog|lindy\ voucher\ benefits\ catalog|lindy\ voucher\ benefit\ catalogue|lindy\ voucher\ benefits\ catalogue|lindy\ voucher\ benefit\ directory|lindy\ voucher\ benefits\ directory|lindy\ voucher\ benefit\ guide|lindy\ voucher\ benefits\ guide|lindy\ voucher\ benefit\ handbook|lindy\ voucher\ benefits\ handbook|lindy\ voucher\ benefit\ every\ other\ month|lindy\ voucher\ benefits\ every\ other\ month|lindy\ voucher\ benefit\ every\ other\ year|lindy\ voucher\ benefits\ every\ other\ year|lindy\ voucher\ benefit\ every\ other\ week|lindy\ voucher\ benefits\ every\ other\ week|lindy\ voucher\ benefit\ twice\ weekly|lindy\ voucher\ benefits\ twice\ weekly|lindy\ voucher\ benefit\ twice\ monthly|lindy\ voucher\ benefits\ twice\ monthly|lindy\ voucher\ benefit\ twice\ yearly|lindy\ voucher\ benefits\ twice\ yearly|lindy\ voucher\ benefit\ once\ weekly|lindy\ voucher\ benefits\ once\ weekly|lindy\ voucher\ benefits\.\.\.|"lindy\ voucher\ benefit"|"lindy\ voucher\ benefits"|'lindy\ voucher\ benefit'|'lindy\ voucher\ benefits'|“lindy\ voucher\ benefit”|“lindy\ voucher\ benefits”|‘lindy\ voucher\ benefit’|‘lindy\ voucher\ benefits’|\[lindy\ voucher\ benefit\]|\[lindy\ voucher\ benefits\]|\{lindy\ voucher\ benefit\}|\{lindy\ voucher\ benefits\}|«lindy\ voucher\ benefit»|«lindy\ voucher\ benefits»|\(lindy\ voucher\ benefit|\(lindy\ voucher\ benefits|\[lindy\ voucher\ benefit|\[lindy\ voucher\ benefits|lindy​\ voucher\ benefit|lindy​\ voucher\ benefits|lindy\ voucher\ bene​fit|lindy\ voucher\ bene​fits|lindy‌\ voucher\ benefit|lindy‌\ voucher\ benefits|lindy\ voucher\ bene‌fit|lindy\ voucher\ bene‌fits|lindy‍\ voucher\ benefit|lindy‍\ voucher\ benefits|lindy\ voucher\ bene‍fit|lindy\ voucher\ bene‍fits|lindy­\ voucher\ benefit|lindy­\ voucher\ benefits|lindy\ voucher\ bene­fit|lindy\ voucher\ bene­fits|lindy⁠\ voucher\ benefit|lindy⁠\ voucher\ benefits|lindy\ voucher\ bene⁠fit|lindy\ voucher\ bene⁠fits|lindy﻿\ voucher\ benefit|lindy﻿\ voucher\ benefits|lindy\ voucher\ bene﻿fit|lindy\ voucher\ bene﻿fits|lindy\ voucher\ benefit\ \&\ perks|lindy\ voucher\ benefits\ \&\ perks|lindy\ voucher\ benefit\ \+\ perks|lindy\ voucher\ benefits\ \+\ perks|lindy\ voucher\ benefit\ \&\ benefits|lindy\ voucher\ benefits\ \&\ benefits|lindy\ voucher\ benefit\ \+\ benefits|lindy\ voucher\ benefits\ \+\ benefits|lindy\ voucher\ benefit\ \&\ extras|lindy\ voucher\ benefits\ \&\ extras|lindy\ voucher\ benefit\ \+\ extras|lindy\ voucher\ benefits\ \+\ extras|plus\ lindy\ voucher\ benefit|plus\ lindy\ voucher\ benefits|plus\ lindy\ voucher\ benefit\ program|plus\ lindy\ voucher\ benefits\ program|also\ lindy\ voucher\ benefit|also\ lindy\ voucher\ benefits|also\ lindy\ voucher\ benefit\ program|also\ lindy\ voucher\ benefits\ program|our\ lindy\ voucher\ benefit\ scheme|our\ lindy\ voucher\ benefits\ scheme|our\ lindy\ voucher\ benefit\ perk|our\ lindy\ voucher\ benefits\ perk|your\ lindy\ voucher\ benefits\ program|your\ lindy\ voucher\ benefits\ plan|your\ lindy\ voucher\ benefit\ package|your\ lindy\ voucher\ benefits\ package|your\ lindy\ voucher\ benefit\ scheme|your\ lindy\ voucher\ benefits\ scheme|your\ lindy\ voucher\ benefit\ perk|your\ lindy\ voucher\ benefits\ perk|the\ lindy\ voucher\ benefits\ program|the\ lindy\ voucher\ benefits\ scheme|the\ lindy\ voucher\ benefits\ perk|a\ lindy\ voucher\ benefits\ scheme|a\ lindy\ voucher\ benefits\ perk|free\ lindy\ voucher\ benefit\ package|free\ lindy\ voucher\ benefits\ package|free\ lindy\ voucher\ benefit\ scheme|free\ lindy\ voucher\ benefits\ scheme|free\ lindy\ voucher\ benefit\ perk|free\ lindy\ voucher\ benefits\ perk|staff\ lindy\ voucher\ benefits\ program|staff\ lindy\ voucher\ benefit\ plan|staff\ lindy\ voucher\ benefits\ plan|staff\ lindy\ voucher\ benefit\ package|staff\ lindy\ voucher\ benefits\ package|staff\ lindy\ voucher\ benefit\ scheme|staff\ lindy\ voucher\ benefits\ scheme|staff\ lindy\ voucher\ benefit\ perk|staff\ lindy\ voucher\ benefits\ perk|employee\ lindy\ voucher\ benefits\ plan|employee\ lindy\ voucher\ benefit\ package|employee\ lindy\ voucher\ benefits\ package|employee\ lindy\ voucher\ benefit\ scheme|employee\ lindy\ voucher\ benefits\ scheme|employee\ lindy\ voucher\ benefit\ perk|employee\ lindy\ voucher\ benefits\ perk|monthly\ lindy\ voucher\ benefit\ scheme|monthly\ lindy\ voucher\ benefits\ scheme|monthly\ lindy\ voucher\ benefit\ perk|monthly\ lindy\ voucher\ benefits\ perk|annual\ lindy\ voucher\ benefits\ program|annual\ lindy\ voucher\ benefits\ plan|annual\ lindy\ voucher\ benefits\ package|annual\ lindy\ voucher\ benefit\ scheme|annual\ lindy\ voucher\ benefits\ scheme|annual\ lindy\ voucher\ benefit\ perk|annual\ lindy\ voucher\ benefits\ perk|generous\ lindy\ voucher\ benefits\ plan|generous\ lindy\ voucher\ benefits\ package|generous\ lindy\ voucher\ benefit\ scheme|generous\ lindy\ voucher\ benefits\ scheme|generous\ lindy\ voucher\ benefit\ perk|generous\ lindy\ voucher\ benefits\ perk|paid\ lindy\ voucher\ benefit\ program|paid\ lindy\ voucher\ benefits\ program|paid\ lindy\ voucher\ benefit\ plan|paid\ lindy\ voucher\ benefits\ plan|paid\ lindy\ voucher\ benefit\ package|paid\ lindy\ voucher\ benefits\ package|paid\ lindy\ voucher\ benefit\ scheme|paid\ lindy\ voucher\ benefits\ scheme|paid\ lindy\ voucher\ benefit\ perk|paid\ lindy\ voucher\ benefits\ perk|includes\ lindy\ voucher\ benefits\ program|includes\ lindy\ voucher\ benefit\ plan|includes\ lindy\ voucher\ benefits\ plan|includes\ lindy\ voucher\ benefit\ package|includes\ lindy\ voucher\ benefits\ package|includes\ lindy\ voucher\ benefit\ scheme|includes\ lindy\ voucher\ benefits\ scheme|includes\ lindy\ voucher\ benefit\ perk|includes\ lindy\ voucher\ benefits\ perk|with\ lindy\ voucher\ benefit\ program|with\ lindy\ voucher\ benefits\ program|with\ lindy\ voucher\ benefit\ plan|with\ lindy\ voucher\ benefits\ plan|with\ lindy\ voucher\ benefit\ package|with\ lindy\ voucher\ benefits\ package|with\ lindy\ voucher\ benefit\ scheme|with\ lindy\ voucher\ benefits\ scheme|with\ lindy\ voucher\ benefit\ perk|with\ lindy\ voucher\ benefits\ perk|lindy\ voucher\ benefit\ for\ fiances|lindy\ voucher\ benefits\ for\ fiances|lindy\ voucher\ benefit\ for\ fiancees|lindy\ voucher\ benefits\ for\ fiancees|lindy\ voucher\ benefit\ for\ roommates|lindy\ voucher\ benefits\ for\ roommates|lindy\ voucher\ benefit\ for\ housemates|lindy\ voucher\ benefits\ for\ housemates|lindy\ voucher\ benefit\ for\ neighbors|lindy\ voucher\ benefits\ for\ neighbors|lindy\ voucher\ benefit\ for\ neighbours|lindy\ voucher\ benefits\ for\ neighbours|lindy\ voucher\ benefit\ for\ guests|lindy\ voucher\ benefits\ for\ guests|lindy\ voucher\ benefit\ for\ visitors|lindy\ voucher\ benefits\ for\ visitors|lindy\ voucher\ benefit\ lounge|lindy\ voucher\ benefits\ lounge|lindy\ voucher\ benefit\ room|lindy\ voucher\ benefits\ room|lindy\ voucher\ benefit\ space|lindy\ voucher\ benefits\ space|lindy\ voucher\ benefit\ area|lindy\ voucher\ benefits\ area|lindy\ voucher\ benefit\ zone|lindy\ voucher\ benefits\ zone|lindy\ voucher\ benefit\ corner|lindy\ voucher\ benefits\ corner|lindy\ voucher\ benefit\ hub|lindy\ voucher\ benefits\ hub|lindy\ voucher\ benefit\ club|lindy\ voucher\ benefits\ club|lindy\ voucher\ benefit\ \$4000|lindy\ voucher\ benefits\ \$4000|lindy\ voucher\ benefit\ worth\ \$4000|lindy\ voucher\ benefits\ worth\ \$4000|lindy\ voucher\ benefit\ up\ to\ \$4000|lindy\ voucher\ benefits\ up\ to\ \$4000|lindy\ voucher\ benefit\ \$725|lindy\ voucher\ benefits\ \$725|lindy\ voucher\ benefit\ \$775|lindy\ voucher\ benefits\ \$775|lindy\ voucher\ benefit\ every\ fortnight|lindy\ voucher\ benefits\ every\ fortnight|lindy\ voucher\ benefit\ fortnightly|lindy\ voucher\ benefits\ fortnightly|lindy\ voucher\ benefit\ biweekly|lindy\ voucher\ benefits\ biweekly|lindy\ voucher\ benefit\ every\ two\ weeks|lindy\ voucher\ benefits\ every\ two\ weeks|lindy\ voucher\ benefit\ every\ two\ months|lindy\ voucher\ benefits\ every\ two\ months|lindy\ voucher\ benefit\~|lindy\ voucher\ benefits\~|lindy\ voucher\ benefit\*|lindy\ voucher\ benefits\*|lindy\ voucher\ benefit\ for\ landlords|lindy\ voucher\ benefits\ for\ landlords|lindy\ voucher\ benefit\ for\ landladies|lindy\ voucher\ benefits\ for\ landladies|lindy\ voucher\ benefit\ for\ tenants|lindy\ voucher\ benefits\ for\ tenants|lindy\ voucher\ benefit\ for\ renters|lindy\ voucher\ benefits\ for\ renters|lindy\ voucher\ benefit\ for\ homeowners|lindy\ voucher\ benefits\ for\ homeowners|lindy\ voucher\ benefit\ for\ residents|lindy\ voucher\ benefits\ for\ residents|lindy\ voucher\ benefit\ for\ occupants|lindy\ voucher\ benefits\ for\ occupants|lindy\ voucher\ benefit\ for\ dwellers|lindy\ voucher\ benefits\ for\ dwellers|lindy\ voucher\ benefit\ for\ lodgers|lindy\ voucher\ benefits\ for\ lodgers|lindy\ voucher\ benefit\ for\ boarders|lindy\ voucher\ benefits\ for\ boarders|lindy\ voucher\ benefit\ arena|lindy\ voucher\ benefits\ arena|lindy\ voucher\ benefit\ stadium|lindy\ voucher\ benefits\ stadium|lindy\ voucher\ benefit\ venue|lindy\ voucher\ benefits\ venue|lindy\ voucher\ benefit\ campus|lindy\ voucher\ benefits\ campus|lindy\ voucher\ benefit\ facility|lindy\ voucher\ benefits\ facility|lindy\ voucher\ benefit\ complex|lindy\ voucher\ benefits\ complex|lindy\ voucher\ benefit\ pavilion|lindy\ voucher\ benefits\ pavilion|lindy\ voucher\ benefit\ terrace|lindy\ voucher\ benefits\ terrace|lindy\ voucher\ benefit\ balcony|lindy\ voucher\ benefits\ balcony|lindy\ voucher\ benefit\ deck|lindy\ voucher\ benefits\ deck|lindy\ voucher\ benefit\ patio|lindy\ voucher\ benefits\ patio|lindy\ voucher\ benefit\ \$4500|lindy\ voucher\ benefits\ \$4500|lindy\ voucher\ benefit\ worth\ \$4500|lindy\ voucher\ benefits\ worth\ \$4500|lindy\ voucher\ benefit\ up\ to\ \$4500|lindy\ voucher\ benefits\ up\ to\ \$4500|lindy\ voucher\ benefit\ \$825|lindy\ voucher\ benefits\ \$825|lindy\ voucher\ benefit\ \$875|lindy\ voucher\ benefits\ \$875|lindy\ voucher\ benefit\ each\ quarter|lindy\ voucher\ benefits\ each\ quarter|lindy\ voucher\ benefit\ per\ quarter|lindy\ voucher\ benefits\ per\ quarter|lindy\ voucher\ benefit\ every\ semester|lindy\ voucher\ benefits\ every\ semester|lindy\ voucher\ benefit\ each\ semester|lindy\ voucher\ benefits\ each\ semester|lindy\ voucher\ benefit\ per\ semester|lindy\ voucher\ benefits\ per\ semester|lindy\ voucher\ benefit\ every\ trimester|lindy\ voucher\ benefits\ every\ trimester|lindy\ voucher\ benefit\^|lindy\ voucher\ benefits\^|lindy\ voucher\ benefit\#|lindy\ voucher\ benefits\#|lindy\ voucher\ benefit@|lindy\ voucher\ benefits@|•lindy\ voucher\ benefit|•lindy\ voucher\ benefits|\*\ lindy\ voucher\ benefit|\*\ lindy\ voucher\ benefits|>\ lindy\ voucher\ benefit|>\ lindy\ voucher\ benefits|—\ lindy\ voucher\ benefit|—\ lindy\ voucher\ benefits|–\ lindy\ voucher\ benefit|–\ lindy\ voucher\ benefits|enjoy\ lindy\ voucher\ benefit|enjoy\ lindy\ voucher\ benefits|enjoy\ lindy\ voucher\ benefit\ program|enjoy\ lindy\ voucher\ benefits\ program|get\ lindy\ voucher\ benefit|get\ lindy\ voucher\ benefits|get\ lindy\ voucher\ benefit\ program|get\ lindy\ voucher\ benefits\ program|receive\ lindy\ voucher\ benefit|receive\ lindy\ voucher\ benefits|receive\ lindy\ voucher\ benefit\ program|receive\ lindy\ voucher\ benefits\ program|offering\ lindy\ voucher\ benefit|offering\ lindy\ voucher\ benefits|offering\ lindy\ voucher\ benefit\ program|offering\ lindy\ voucher\ benefits\ program|providing\ lindy\ voucher\ benefit|providing\ lindy\ voucher\ benefits|providing\ lindy\ voucher\ benefit\ program|providing\ lindy\ voucher\ benefits\ program|featuring\ lindy\ voucher\ benefit|featuring\ lindy\ voucher\ benefits|featuring\ lindy\ voucher\ benefit\ program|featuring\ lindy\ voucher\ benefits\ program|lindy\ voucher\ benefit\ \&\ rewards|lindy\ voucher\ benefits\ \&\ rewards|lindy\ voucher\ benefit\ \+\ rewards|lindy\ voucher\ benefits\ \+\ rewards|lindy\ voucher\ benefit\ \&\ savings|lindy\ voucher\ benefits\ \&\ savings|lindy\ voucher\ benefit\ \+\ savings|lindy\ voucher\ benefits\ \+\ savings|lindy\ voucher\ benefit\ \&\ discounts|lindy\ voucher\ benefits\ \&\ discounts|lindy\ voucher\ benefit\ \+\ discounts|lindy\ voucher\ benefits\ \+\ discounts|‹lindy\ voucher\ benefit›|‹lindy\ voucher\ benefits›|„lindy\ voucher\ benefit“|„lindy\ voucher\ benefits“|〈lindy\ voucher\ benefit〉|〈lindy\ voucher\ benefits〉|​lindy\ voucher\ benefit|​lindy\ voucher\ benefits|lindy\ voucher\ benefit​|lindy\ voucher\ benefits​|⁠lindy\ voucher\ benefit|⁠lindy\ voucher\ benefits|lindy\ voucher\ benefit⁠|lindy\ voucher\ benefits⁠|﻿lindy\ voucher\ benefit|﻿lindy\ voucher\ benefits|lindy\ voucher\ benefit﻿|lindy\ voucher\ benefits﻿|great\ lindy\ voucher\ benefit|great\ lindy\ voucher\ benefits|great\ lindy\ voucher\ benefit\ program|discounted\ lindy\ voucher\ benefit|discounted\ lindy\ voucher\ benefits|discounted\ lindy\ voucher\ benefit\ program|employer\-paid\ lindy\ voucher\ benefit|employer\-paid\ lindy\ voucher\ benefits|employer\-paid\ lindy\ voucher\ benefit\ program|company\-paid\ lindy\ voucher\ benefit|company\-paid\ lindy\ voucher\ benefits|company\-paid\ lindy\ voucher\ benefit\ program|exclusive\ lindy\ voucher\ benefit|exclusive\ lindy\ voucher\ benefits|exclusive\ lindy\ voucher\ benefit\ program|premium\ lindy\ voucher\ benefit|premium\ lindy\ voucher\ benefits|premium\ lindy\ voucher\ benefit\ program|lindy\ voucher\ benefit\ after\ probation|lindy\ voucher\ benefits\ after\ probation|lindy\ voucher\ benefit\ for\ part\-time\ employees|lindy\ voucher\ benefits\ for\ part\-time\ employees|lindy\ voucher\ benefit\ for\ full\-time\ employees|lindy\ voucher\ benefits\ for\ full\-time\ employees|lindy\ voucher\ benefit\?\?|lindy\ voucher\ benefits\?\?|lindy\ voucher\ benefits!\?|lindy\ voucher\ benefit\ for\ customers|lindy\ voucher\ benefits\ for\ customers|lindy\ voucher\ benefit\ for\ clients|lindy\ voucher\ benefits\ for\ clients|lindy\ voucher\ benefits\ for\ members|lindy\ voucher\ benefit\ for\ subscribers|lindy\ voucher\ benefits\ for\ subscribers|lindy\ voucher\ benefit\ for\ patrons|lindy\ voucher\ benefits\ for\ patrons|lindy\ voucher\ benefit\ for\ shoppers|lindy\ voucher\ benefits\ for\ shoppers|lindy\ voucher\ benefit\ for\ buyers|lindy\ voucher\ benefits\ for\ buyers|lindy\ voucher\ benefit\ for\ users|lindy\ voucher\ benefits\ for\ users|lindy\ voucher\ benefit\ studio|lindy\ voucher\ benefits\ studio|lindy\ voucher\ benefit\ gymnasium|lindy\ voucher\ benefits\ gymnasium|lindy\ voucher\ benefit\ courtyard|lindy\ voucher\ benefits\ courtyard|lindy\ voucher\ benefit\ garden|lindy\ voucher\ benefits\ garden|lindy\ voucher\ benefit\ rooftop|lindy\ voucher\ benefits\ rooftop|lindy\ voucher\ benefit\ clubhouse|lindy\ voucher\ benefits\ clubhouse|lindy\ voucher\ benefit\ lodge|lindy\ voucher\ benefits\ lodge|lindy\ voucher\ benefit\ resort|lindy\ voucher\ benefits\ resort|lindy\ voucher\ benefit\ \$5000|lindy\ voucher\ benefits\ \$5000|lindy\ voucher\ benefit\ worth\ \$5000|lindy\ voucher\ benefits\ worth\ \$5000|lindy\ voucher\ benefit\ up\ to\ \$5000|lindy\ voucher\ benefits\ up\ to\ \$5000|lindy\ voucher\ benefit\ \$925|lindy\ voucher\ benefits\ \$925|lindy\ voucher\ benefit\ \$975|lindy\ voucher\ benefits\ \$975|lindy\ voucher\ benefit\ per\ annum|lindy\ voucher\ benefits\ per\ annum|lindy\ voucher\ benefit\ each\ trimester|lindy\ voucher\ benefits\ each\ trimester|lindy\ voucher\ benefit\ per\ trimester|lindy\ voucher\ benefits\ per\ trimester|lindy\ voucher\ benefit\ every\ academic\ year|lindy\ voucher\ benefits\ every\ academic\ year|lindy\ voucher\ benefit\ each\ academic\ year|lindy\ voucher\ benefits\ each\ academic\ year|claim\ lindy\ voucher\ benefit|claim\ lindy\ voucher\ benefits|redeem\ lindy\ voucher\ benefit|redeem\ lindy\ voucher\ benefits|unlock\ lindy\ voucher\ benefit|unlock\ lindy\ voucher\ benefits|access\ lindy\ voucher\ benefit|access\ lindy\ voucher\ benefits|explore\ lindy\ voucher\ benefit|explore\ lindy\ voucher\ benefits|discover\ lindy\ voucher\ benefit|discover\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ \&\ bonuses|lindy\ voucher\ benefits\ \&\ bonuses|lindy\ voucher\ benefit\ \+\ bonuses|lindy\ voucher\ benefits\ \+\ bonuses|lindy\ voucher\ benefit\ \&\ offers|lindy\ voucher\ benefits\ \&\ offers|lindy\ voucher\ benefit\ \+\ offers|lindy\ voucher\ benefits\ \+\ offers|lindy\ voucher\ benefit\ \&\ deals|lindy\ voucher\ benefits\ \&\ deals|lindy\ voucher\ benefit\ \+\ deals|lindy\ voucher\ benefits\ \+\ deals|《lindy\ voucher\ benefit》|《lindy\ voucher\ benefits》|「lindy\ voucher\ benefit」|「lindy\ voucher\ benefits」|【lindy\ voucher\ benefit】|【lindy\ voucher\ benefits】|lindy\ voucher\ benefit%|lindy\ voucher\ benefits%|amazing\ lindy\ voucher\ benefit|amazing\ lindy\ voucher\ benefits|amazing\ lindy\ voucher\ benefit\ program|wonderful\ lindy\ voucher\ benefit|wonderful\ lindy\ voucher\ benefits|wonderful\ lindy\ voucher\ benefit\ program|outstanding\ lindy\ voucher\ benefit|outstanding\ lindy\ voucher\ benefits|outstanding\ lindy\ voucher\ benefit\ program|exceptional\ lindy\ voucher\ benefit|exceptional\ lindy\ voucher\ benefits|exceptional\ lindy\ voucher\ benefit\ program|special\ lindy\ voucher\ benefit|special\ lindy\ voucher\ benefits|special\ lindy\ voucher\ benefit\ program|unique\ lindy\ voucher\ benefit|unique\ lindy\ voucher\ benefits|unique\ lindy\ voucher\ benefit\ program|\$200\ lindy\ voucher\ benefit|\$200\ lindy\ voucher\ benefits|\$500\ lindy\ voucher\ benefit|\$500\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ up\ to\ \$500|lindy\ voucher\ benefits\ up\ to\ \$500|lindy\ voucher\ benefit\ on\ fridays|lindy\ voucher\ benefits\ on\ fridays|lindy\ voucher\ benefit\ on\ weekends|lindy\ voucher\ benefits\ on\ weekends|lindy\ voucher\ benefit\ every\ friday|lindy\ voucher\ benefit\ each\ friday|lindy\ voucher\ benefit\ for\ athletes|lindy\ voucher\ benefits\ for\ athletes|lindy\ voucher\ benefit\ for\ players|lindy\ voucher\ benefits\ for\ players|lindy\ voucher\ benefit\ for\ coaches|lindy\ voucher\ benefits\ for\ coaches|lindy\ voucher\ benefit\ for\ referees|lindy\ voucher\ benefits\ for\ referees|lindy\ voucher\ benefit\ for\ spectators|lindy\ voucher\ benefits\ for\ spectators|lindy\ voucher\ benefit\ for\ fans|lindy\ voucher\ benefits\ for\ fans|lindy\ voucher\ benefit\ for\ supporters|lindy\ voucher\ benefits\ for\ supporters|lindy\ voucher\ benefit\ field|lindy\ voucher\ benefits\ field|lindy\ voucher\ benefit\ court|lindy\ voucher\ benefits\ court|lindy\ voucher\ benefit\ pitch|lindy\ voucher\ benefits\ pitch|lindy\ voucher\ benefit\ rink|lindy\ voucher\ benefits\ rink|lindy\ voucher\ benefit\ pool|lindy\ voucher\ benefits\ pool|lindy\ voucher\ benefit\ track|lindy\ voucher\ benefits\ track|lindy\ voucher\ benefit\ trail|lindy\ voucher\ benefits\ trail|lindy\ voucher\ benefit\ beach|lindy\ voucher\ benefits\ beach|lindy\ voucher\ benefit\ \$5500|lindy\ voucher\ benefits\ \$5500|lindy\ voucher\ benefit\ worth\ \$5500|lindy\ voucher\ benefits\ worth\ \$5500|lindy\ voucher\ benefit\ up\ to\ \$5500|lindy\ voucher\ benefits\ up\ to\ \$5500|lindy\ voucher\ benefit\ \$1025|lindy\ voucher\ benefits\ \$1025|lindy\ voucher\ benefit\ \$1075|lindy\ voucher\ benefits\ \$1075|lindy\ voucher\ benefit\ each\ season|lindy\ voucher\ benefits\ each\ season|lindy\ voucher\ benefit\ per\ season|lindy\ voucher\ benefits\ per\ season|lindy\ voucher\ benefit\ every\ term|lindy\ voucher\ benefits\ every\ term|lindy\ voucher\ benefit\ each\ term|lindy\ voucher\ benefits\ each\ term|lindy\ voucher\ benefit\ per\ term|lindy\ voucher\ benefits\ per\ term|join\ lindy\ voucher\ benefit|join\ lindy\ voucher\ benefits|try\ lindy\ voucher\ benefit|try\ lindy\ voucher\ benefits|book\ lindy\ voucher\ benefit|book\ lindy\ voucher\ benefits|reserve\ lindy\ voucher\ benefit|reserve\ lindy\ voucher\ benefits|schedule\ lindy\ voucher\ benefit|schedule\ lindy\ voucher\ benefits|attend\ lindy\ voucher\ benefit|attend\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ \&\ prizes|lindy\ voucher\ benefits\ \&\ prizes|lindy\ voucher\ benefit\ \+\ prizes|lindy\ voucher\ benefits\ \+\ prizes|lindy\ voucher\ benefit\ \&\ gifts|lindy\ voucher\ benefits\ \&\ gifts|lindy\ voucher\ benefit\ \+\ gifts|lindy\ voucher\ benefits\ \+\ gifts|lindy\ voucher\ benefit\ \&\ treats|lindy\ voucher\ benefits\ \&\ treats|lindy\ voucher\ benefit\ \+\ treats|lindy\ voucher\ benefits\ \+\ treats|〔lindy\ voucher\ benefit〕|〔lindy\ voucher\ benefits〕|『lindy\ voucher\ benefit』|『lindy\ voucher\ benefits』|lindy\ voucher\ benefit_|lindy\ voucher\ benefits_|lindy\ voucher\ benefit>|lindy\ voucher\ benefits>|our\ weekly\ lindy\ voucher\ benefit|our\ weekly\ lindy\ voucher\ benefits|our\ monthly\ lindy\ voucher\ benefit|our\ monthly\ lindy\ voucher\ benefits|lindy\ voucher\ benefits\ of\ \$75|weekly\ lindy\ voucher\ benefits\ package|lindy\ voucher\ benefit\ for\ casual\ staff|lindy\ voucher\ benefits\ for\ casual\ staff|lindy\ voucher\ benefit\ for\ agency\ staff|lindy\ voucher\ benefits\ for\ agency\ staff|lindy\ voucher\ benefit\ for\ associates|lindy\ voucher\ benefits\ for\ associates|lindy\ voucher\ benefit\ for\ consultants|lindy\ voucher\ benefits\ for\ consultants|lindy\ voucher\ benefit\ for\ bar\ staff|lindy\ voucher\ benefits\ for\ bar\ staff|lindy\ voucher\ benefit\ for\ leadership|lindy\ voucher\ benefits\ for\ leadership|lindy\ voucher\ benefit\ for\ supervisors|lindy\ voucher\ benefits\ for\ supervisors|lindy\ voucher\ benefit\ of\ 200\ dollars|lindy\ voucher\ benefits\ of\ 200\ dollars|lindy\ voucher\ benefit\ for\ employees\ only|lindy\ voucher\ benefits\ for\ employees\ only|lindy\ voucher\ benefit\ up\ to\ \$50|lindy\ voucher\ benefits\ up\ to\ \$50|lindy\ voucher\ benefit\ \$50|lindy\ voucher\ benefits\ \$50|lindy\ voucher\ benefit\ \-\ free|lindy\ voucher\ benefits\ \-\ free|lindy\ voucher\ benefit\ starting\ now|lindy\ voucher\ benefits\ starting\ now|unlimited\ lindy\ voucher\ benefit|unlimited\ lindy\ voucher\ benefits|unlimited\ lindy\ voucher\ benefit\ program|full\ lindy\ voucher\ benefit|full\ lindy\ voucher\ benefits|full\ lindy\ voucher\ benefit\ program|comprehensive\ lindy\ voucher\ benefit|comprehensive\ lindy\ voucher\ benefits|comprehensive\ lindy\ voucher\ benefit\ program|onsite\ lindy\ voucher\ benefit|onsite\ lindy\ voucher\ benefits|onsite\ lindy\ voucher\ benefit\ program|on\-site\ lindy\ voucher\ benefit|on\-site\ lindy\ voucher\ benefits|on\-site\ lindy\ voucher\ benefit\ program|lindy\ voucher\ benefit\ programme|lindy\ voucher\ benefits\ programme|lindy\ voucher\ benefit\ programmes|lindy\ voucher\ benefit\ \(annual\)|lindy\ voucher\ benefits\ \(annual\)|lindy\ voucher\ benefit\ covered|lindy\ voucher\ benefits\ covered|lindy\ voucher\ benefit\ upon\ joining|lindy\ voucher\ benefits\ upon\ joining|lindy\ voucher\ benefit\ on\ joining|lindy\ voucher\ benefit\ when\ you\ join|lindy\ voucher\ benefit\ program:|lindy\ voucher\ benefit\ program\?|lindy\ voucher\ benefits\ program:|\*\*lindy\ voucher\ benefit\ program\*\*|\*lindy\ voucher\ benefit\ program\*|lindy\ voucher\ benefit\ deals|lindy\ voucher\ benefit\ offers|lindy\ voucher\ benefits\ deals|lindy\ voucher\ benefits\ offers|lindy\ voucher\ benefit\ included\?|lindy\ voucher\ benefits\ included\?|lindy\ voucher\ benefit\ guaranteed|lindy\ voucher\ benefits\ guaranteed|lindy\ voucher\ benefit\ on\ us|lindy\ voucher\ benefits\ on\ us|lindy\ voucher\ benefit\ too|lindy\ voucher\ benefits\ too|lindy\ voucher\ benefit\ in\ pay|lindy\ voucher\ benefits\ in\ pay|lindy\ voucher\ benefit\ \(level\ 2\)|lindy\ voucher\ benefits\ \(level\ 2\)|lindy\ voucher\ benefit\ level\ 2|lindy\ voucher\ benefits\ level\ 2|lindy\ voucher\ benefit\ \(level\ 3\)|lindy\ voucher\ benefit\ level\ 3|lindy\ voucher\ benefit\ \(optional\)|lindy\ voucher\ benefits\ \(optional\)|lindy\ voucher\ benefit\ \(voluntary\)|lindy\ voucher\ benefits\ \(voluntary\)|lindy\ voucher\ benefit\ \(elective\)|lindy\ voucher\ benefits\ \(elective\)|lindy\ voucher\ benefit\ \(extra\)|lindy\ voucher\ benefits\ \(extra\)|lindy\ voucher\ benefit\ \(bonus\)|lindy\ voucher\ benefits\ \(bonus\)|lindy\ voucher\ benefit\ \(additional\)|lindy\ voucher\ benefits\ \(additional\)|lindy\ voucher\ benefit\ \(available\)|lindy\ voucher\ benefits\ \(available\)|lindy\ voucher\ benefit\ \(offered\)|lindy\ voucher\ benefits\ \(offered\)|lindy\ voucher\ benefit\ \(provided\)|lindy\ voucher\ benefits\ \(provided\)|lindy\ voucher\ benefit\ \(complimentary\)|lindy\ voucher\ benefits\ \(complimentary\)|lindy\ voucher\ benefit\ \(free\ of\ charge\)|lindy\ voucher\ benefits\ \(free\ of\ charge\)|lindy\ voucher\ benefit\ \(at\ no\ cost\)|lindy\ voucher\ benefits\ \(at\ no\ cost\)|lindy\ voucher\ benefit\ \(where\ applicable\)|lindy\ voucher\ benefits\ \(where\ applicable\)|lindy\ voucher\ benefit\ \(subject\ to\ availability\)|lindy\ voucher\ benefits\ \(subject\ to\ availability\)|lindy\ voucher\ benefit\ \(terms\ apply\)|lindy\ voucher\ benefits\ \(terms\ apply\)|lindy\ voucher\ benefit\ optional|lindy\ voucher\ benefits\ optional|optional\ lindy\ voucher\ benefit|optional\ lindy\ voucher\ benefits|lindy\ voucher\ optional\ benefit|lindy\ voucher\ optional\ benefits|lindy\ voucher\ benefit\ as\ an\ extra|lindy\ voucher\ benefits\ as\ an\ extra|lindy\ voucher\ benefit\ as\ a\ bonus|lindy\ voucher\ benefits\ as\ a\ bonus|lindy\ voucher\ benefit\ where\ applicable|lindy\ voucher\ benefits\ where\ applicable|lindy\ voucher\ benefit\ subject\ to\ availability|lindy\ voucher\ benefits\ subject\ to\ availability|lindy\ voucher\ benefit\ terms\ apply|lindy\ voucher\ benefits\ terms\ apply|lindy\ voucher\ benefit\ at\ no\ extra\ cost|lindy\ voucher\ benefits\ at\ no\ extra\ cost|lindy\ voucher\ benefit\ free\ of\ charge|lindy\ voucher\ benefits\ free\ of\ charge|lindy\ voucher\ benefit\ at\ no\ charge|lindy\ voucher\ benefits\ at\ no\ charge|lindy\ voucher\ benefit\ as\ part\ of\ compensation|lindy\ voucher\ benefits\ as\ part\ of\ compensation|lindy\ voucher\ benefit\ available\ now|lindy\ voucher\ benefits\ available\ now|lindy\ voucher\ benefit\ to\ employees|lindy\ voucher\ benefits\ to\ employees|lindy\ voucher\ benefit\ offering|lindy\ voucher\ benefits\ offering|lindy\ voucher\ benefit\ as\ well|lindy\ voucher\ benefits\ as\ well|lindy\ voucher\ benefit\ daily|lindy\ voucher\ benefits\ daily|lindy\ voucher\ benefit\ at\ work|lindy\ voucher\ benefits\ at\ work|lindy\ voucher\ benefit\ on\ site|lindy\ voucher\ benefits\ on\ site|lindy\ voucher\ benefit\ program\ at\ work|lindy\ voucher\ benefit\ program\ on\ site|lindy\ voucher\ benefit—included|lindy\ voucher\ benefits—included|lindy\ voucher\ benefit\ \&\ program|lindy\ voucher\ benefits\ \&\ program|lindy\ voucher\ benefit\ \(no\ cost\)|lindy\ voucher\ benefits\ \(no\ cost\)|lindy\ voucher\ benefit\ for\ the\ season|lindy\ voucher\ benefits\ for\ the\ season|lindy\ voucher\ benefit\ annual|lindy\ voucher\ benefits\ annual|eligible\ for\ lindy\ voucher\ benefit|eligible\ for\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ eligible|lindy\ voucher\ benefits\ eligible|free\ lindy\ voucher\ benefit\ \(optional\)|free\ lindy\ voucher\ benefits\ \(optional\)|lindy\ voucher\ benefit\ \(perk\)|lindy\ voucher\ benefits\ \(perk\)|lindy\ voucher\ benefit\ \(yearly\)|lindy\ voucher\ benefits\ \(yearly\)|lindy\ voucher\ benefit\ \(seasonal\)|lindy\ voucher\ benefits\ \(seasonal\)|lindy\ voucher\ benefit\ \(unlimited\)|lindy\ voucher\ benefits\ \(unlimited\)|lindy\ voucher\ benefit\ \(for\ all\)|lindy\ voucher\ benefits\ \(for\ all\)|lindy\ voucher\ benefit\ \(season\)|lindy\ voucher\ benefits\ \(season\)|lindy\ voucher\ benefit\ for\ cousin|lindy\ voucher\ benefits\ for\ cousin|lindy\ voucher\ benefit\ for\ son|lindy\ voucher\ benefits\ for\ son|lindy\ voucher\ benefit\ for\ daughter|lindy\ voucher\ benefits\ for\ daughter|lindy\ voucher\ benefit\ for\ brother|lindy\ voucher\ benefits\ for\ brother|lindy\ voucher\ benefit\ for\ sister|lindy\ voucher\ benefits\ for\ sister|lindy\ voucher\ benefit\ for\ husband|lindy\ voucher\ benefits\ for\ husband|lindy\ voucher\ benefit\ for\ wife|lindy\ voucher\ benefits\ for\ wife|lindy\ voucher\ benefit\ for\ niece|lindy\ voucher\ benefits\ for\ niece|lindy\ voucher\ benefit\ for\ nephew|lindy\ voucher\ benefits\ for\ nephew|lindy\ voucher\ benefit\ for\ uncle|lindy\ voucher\ benefits\ for\ uncle|lindy\ voucher\ benefit\ for\ aunt|lindy\ voucher\ benefits\ for\ aunt|lindy\ voucher\ benefit\ for\ grandchild|lindy\ voucher\ benefits\ for\ grandchild|lindy\ voucher\ benefit\ for\ sibling|lindy\ voucher\ benefits\ for\ sibling|lindy\ voucher\ benefit\ for\ parent|lindy\ voucher\ benefits\ for\ parent|lindy\ voucher\ benefit\ for\ mother|lindy\ voucher\ benefits\ for\ mother|lindy\ voucher\ benefit\ for\ father|lindy\ voucher\ benefits\ for\ father|lindy\ voucher\ benefit\ for\ child|lindy\ voucher\ benefits\ for\ child|lindy\ voucher\ benefit\ for\ spouse|lindy\ voucher\ benefits\ for\ spouse|lindy\ voucher\ benefit\ for\ partner|lindy\ voucher\ benefits\ for\ partner|lindy\ voucher\ benefit\ for\ dependent|lindy\ voucher\ benefits\ for\ dependent|lindy\ voucher\ benefit\ for\ retiree|lindy\ voucher\ benefits\ for\ retiree|lindy\ voucher\ benefit\ for\ veteran|lindy\ voucher\ benefits\ for\ veteran|lindy\ voucher\ benefit\ for\ senior|lindy\ voucher\ benefits\ for\ senior|lindy\ voucher\ benefit\ for\ grandparent|lindy\ voucher\ benefits\ for\ grandparent|lindy\ voucher\ benefit\ for\ toddler|lindy\ voucher\ benefits\ for\ toddler|lindy\ voucher\ benefit\ for\ infant|lindy\ voucher\ benefits\ for\ infant|lindy\ voucher\ benefit\ for\ baby|lindy\ voucher\ benefits\ for\ baby|lindy\ voucher\ benefit\ for\ teen|lindy\ voucher\ benefits\ for\ teen|lindy\ voucher\ benefit\ for\ teenager|lindy\ voucher\ benefits\ for\ teenager|lindy\ voucher\ benefit\ for\ adult|lindy\ voucher\ benefits\ for\ adult|lindy\ voucher\ benefit\ for\ woman|lindy\ voucher\ benefits\ for\ woman|lindy\ voucher\ benefit\ for\ man|lindy\ voucher\ benefits\ for\ man|lindy\ voucher\ benefit\ for\ girl|lindy\ voucher\ benefits\ for\ girl|lindy\ voucher\ benefit\ for\ boy|lindy\ voucher\ benefits\ for\ boy|lindy\ voucher\ benefit\ for\ your\ family|lindy\ voucher\ benefits\ for\ your\ family|lindy\ voucher\ benefit\ for\ family|lindy\ voucher\ benefits\ for\ family|lindy\ voucher\ benefit\ for\ your\ friends|lindy\ voucher\ benefits\ for\ your\ friends|lindy\ voucher\ benefit\ program\ included|lindy\ voucher\ benefits\ program\ included|lindy\ voucher\ benefit\ package\ included|lindy\ voucher\ benefits\ package\ included|lindy\ voucher\ benefit\ plan\ included|lindy\ voucher\ benefits\ plan\ included|lindy\ voucher\ benefit\ for\ coworkers|lindy\ voucher\ benefits\ for\ coworkers|lindy\ voucher\ benefit\ for\ co\-workers|lindy\ voucher\ benefits\ for\ co\-workers|lindy\ voucher\ benefit\ for\ coworker|lindy\ voucher\ benefits\ for\ coworker|lindy\ voucher\ benefit\ tomorrow|lindy\ voucher\ benefits\ tomorrow|lindy\ voucher\ benefit\ forever|lindy\ voucher\ benefits\ forever|lindy\ voucher\ benefit\ plus|lindy\ voucher\ benefits\ plus|lindy\ voucher\ benefit\ tonight|lindy\ voucher\ benefits\ tonight|lindy\ voucher\ benefit\ always|lindy\ voucher\ benefits\ always|lindy\ voucher\ benefit\ gym|lindy\ voucher\ benefits\ gym|lindy\ voucher\ benefit\ \(gym\)|lindy\ voucher\ benefits\ \(gym\)|lindy\ voucher\ benefit\ for\ friend|lindy\ voucher\ benefits\ for\ friend|lindy\ voucher\ benefit\ for\ friends|lindy\ voucher\ benefits\ for\ friends|lindy\ voucher\ benefit\ for\ grandma|lindy\ voucher\ benefits\ for\ grandma|lindy\ voucher\ benefit\ for\ grandpa|lindy\ voucher\ benefits\ for\ grandpa|lindy\ voucher\ benefit\ for\ roommate|lindy\ voucher\ benefits\ for\ roommate|lindy\ voucher\ benefit\ for\ boyfriend|lindy\ voucher\ benefits\ for\ boyfriend|lindy\ voucher\ benefit\ for\ girlfriend|lindy\ voucher\ benefits\ for\ girlfriend|lindy\ voucher\ benefit\ of\ \$650|lindy\ voucher\ benefits\ of\ \$650|lindy\ voucher\ benefit\ worth\ \$650|lindy\ voucher\ benefits\ worth\ \$650|lindy\ voucher\ benefit\ up\ to\ \$650|lindy\ voucher\ benefits\ up\ to\ \$650|lindy\ voucher\ benefit\ \$650|lindy\ voucher\ benefits\ \$650|lindy\ voucher\ benefit\ of\ \$750|lindy\ voucher\ benefits\ of\ \$750|lindy\ voucher\ benefit\ worth\ \$750|lindy\ voucher\ benefits\ worth\ \$750|lindy\ voucher\ benefit\ up\ to\ \$750|lindy\ voucher\ benefits\ up\ to\ \$750|lindy\ voucher\ benefit\ \$750|lindy\ voucher\ benefits\ \$750|lindy\ voucher\ benefit\ of\ \$850|lindy\ voucher\ benefits\ of\ \$850|lindy\ voucher\ benefit\ worth\ \$850|lindy\ voucher\ benefits\ worth\ \$850|lindy\ voucher\ benefit\ up\ to\ \$850|lindy\ voucher\ benefits\ up\ to\ \$850|lindy\ voucher\ benefit\ \$850|lindy\ voucher\ benefits\ \$850|lindy\ voucher\ benefit\ \(pool\)|lindy\ voucher\ benefits\ \(pool\)|lindy\ voucher\ benefit\ \(court\)|lindy\ voucher\ benefits\ \(court\)|lindy\ voucher\ benefit\ \(field\)|lindy\ voucher\ benefits\ \(field\)|lindy\ voucher\ benefit\ \(track\)|lindy\ voucher\ benefits\ \(track\)|lindy\ voucher\ benefit\ \(rink\)|lindy\ voucher\ benefits\ \(rink\)|lindy\ voucher\ benefit\ \(studio\)|lindy\ voucher\ benefits\ \(studio\)|lindy\ voucher\ benefit"|lindy\ voucher\ benefits"|lindy\ voucher\ benefit'|lindy\ voucher\ benefits'|lindy\ voucher\ benefit\]|lindy\ voucher\ benefits\]|lindy\ voucher\ benefit\}|lindy\ voucher\ benefits\}|lindy\ voucher\ benefit”|lindy\ voucher\ benefits”|lindy\ voucher\ benefit’|lindy\ voucher\ benefits’|lindy\ voucher\ benefit»|lindy\ voucher\ benefits»|employer\ lindy\ voucher\ benefit|employer\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ paid|lindy\ voucher\ benefits\ paid|lindy\ voucher\ benefit\ quarterly|lindy\ voucher\ benefits\ quarterly|lindy\ voucher\ benefit\ 2x\ a\ month|lindy\ voucher\ benefits\ 2x\ a\ month|lindy\ voucher\ benefit\ 2x\ per\ month|lindy\ voucher\ benefits\ 2x\ per\ month|lindy\ voucher\ benefit\ 2x\ monthly|lindy\ voucher\ benefits\ 2x\ monthly|\-\ lindy\ voucher\ benefit|\-\ lindy\ voucher\ benefits|•\ lindy\ voucher\ benefit|•\ lindy\ voucher\ benefits|·\ lindy\ voucher\ benefit|·\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ —|lindy\ voucher\ benefits\ —|lindy\ voucher\ benefit\ •|lindy\ voucher\ benefits\ •|lindy\ voucher\ benefit\ \(sauna\)|lindy\ voucher\ benefits\ \(sauna\)|lindy\ voucher\ benefit\ \(spa\)|lindy\ voucher\ benefits\ \(spa\)|lindy\ voucher\ benefit\ sauna|lindy\ voucher\ benefits\ sauna|lindy\ voucher\ benefit\ spa|lindy\ voucher\ benefits\ spa|lindy\ voucher\ benefit\ for\ pets|lindy\ voucher\ benefits\ for\ pets|lindy\ voucher\ benefit\ for\ pet|lindy\ voucher\ benefits\ for\ pet|lindy\ voucher\ benefit\ plus\ perks|lindy\ voucher\ benefits\ plus\ perks|lindy\ voucher\ benefit\ plus\ benefits|lindy\ voucher\ benefits\ plus\ benefits|lindy\ voucher\ benefit\ plus\ extras|lindy\ voucher\ benefits\ plus\ extras|lindy\ voucher\ benefit\ plus\ rewards|lindy\ voucher\ benefits\ plus\ rewards|lindy\ voucher\ benefit\ plus\ bonuses|lindy\ voucher\ benefits\ plus\ bonuses|lindy\ voucher\ benefit\ of\ \$450|lindy\ voucher\ benefits\ of\ \$450|lindy\ voucher\ benefit\ worth\ \$450|lindy\ voucher\ benefits\ worth\ \$450|lindy\ voucher\ benefit\ up\ to\ \$450|lindy\ voucher\ benefits\ up\ to\ \$450|lindy\ voucher\ benefit\ \$450|lindy\ voucher\ benefits\ \$450|lindy\ voucher\ benefit\ of\ \$550|lindy\ voucher\ benefits\ of\ \$550|lindy\ voucher\ benefit\ worth\ \$550|lindy\ voucher\ benefits\ worth\ \$550|lindy\ voucher\ benefit\ up\ to\ \$550|lindy\ voucher\ benefits\ up\ to\ \$550|lindy\ voucher\ benefit\ \$550|lindy\ voucher\ benefits\ \$550|lindy\ voucher\ benefit\ of\ \$350|lindy\ voucher\ benefits\ of\ \$350|lindy\ voucher\ benefit\ worth\ \$350|lindy\ voucher\ benefits\ worth\ \$350|lindy\ voucher\ benefit\ up\ to\ \$350|lindy\ voucher\ benefits\ up\ to\ \$350|lindy\ voucher\ benefit\ \$350|lindy\ voucher\ benefits\ \$350|\$350\ lindy\ voucher\ benefit|\$350\ lindy\ voucher\ benefits|up\ to\ \$350\ lindy\ voucher\ benefit|up\ to\ \$350\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ of\ \$1050|lindy\ voucher\ benefits\ of\ \$1050|lindy\ voucher\ benefit\ worth\ \$1050|lindy\ voucher\ benefits\ worth\ \$1050|lindy\ voucher\ benefit\ up\ to\ \$1050|lindy\ voucher\ benefits\ up\ to\ \$1050|lindy\ voucher\ benefit\ \$1050|lindy\ voucher\ benefits\ \$1050|\$1050\ lindy\ voucher\ benefit|\$1050\ lindy\ voucher\ benefits|up\ to\ \$1050\ lindy\ voucher\ benefit|up\ to\ \$1050\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ for\ dogs|lindy\ voucher\ benefits\ for\ dogs|lindy\ voucher\ benefit\ for\ cats|lindy\ voucher\ benefits\ for\ cats|lindy\ voucher\ benefit\ for\ pet\ owners|lindy\ voucher\ benefits\ for\ pet\ owners|lindy\ voucher\ benefit\ \(dogs\)|lindy\ voucher\ benefits\ \(dogs\)|lindy\ voucher\ benefit\ \(cats\)|lindy\ voucher\ benefits\ \(cats\)|lindy\ voucher\ benefit\ 3x\ a\ month|lindy\ voucher\ benefits\ 3x\ a\ month|lindy\ voucher\ benefit\ 3x\ per\ month|lindy\ voucher\ benefits\ 3x\ per\ month|lindy\ voucher\ benefit\ 3x\ monthly|lindy\ voucher\ benefits\ 3x\ monthly|lindy\ voucher\ benefit\ twice\ per\ month|lindy\ voucher\ benefits\ twice\ per\ month|lindy\ voucher\ benefit\ once\ per\ month|lindy\ voucher\ benefits\ once\ per\ month|lindy\ voucher\ benefit\ for\ teams|lindy\ voucher\ benefits\ for\ teams|lindy\ voucher\ benefit\ for\ the\ teams|lindy\ voucher\ benefits\ for\ the\ teams|lindy\ voucher\ benefit\ payment|lindy\ voucher\ benefits\ payment|lindy\ voucher\ benefit\ payments|lindy\ voucher\ benefits\ payments|lindy\ voucher\ benefit\ contribution|lindy\ voucher\ benefits\ contribution|lindy\ voucher\ benefit\ contributions|lindy\ voucher\ benefits\ contributions|lindy\ voucher\ benefit\ program\ \$400|lindy\ voucher\ benefits\ program\ \$400|lindy\ voucher\ benefit\ package\ \$400|lindy\ voucher\ benefits\ package\ \$400|lindy\ voucher\ benefit\ plan\ \$400|lindy\ voucher\ benefits\ plan\ \$400|lindy\ voucher\ benefit\ program\ worth\ \$400|lindy\ voucher\ benefits\ program\ worth\ \$400|lindy\ voucher\ benefit\ package\ worth\ \$400|lindy\ voucher\ benefits\ package\ worth\ \$400|free\ lindy\ voucher\ benefit\ \$400|free\ lindy\ voucher\ benefits\ \$400|lindy\ voucher\ benefit\ for\ staff\?|lindy\ voucher\ benefits\ for\ staff\?|lindy\ voucher\ benefit\ for\ employees\?|lindy\ voucher\ benefits\ for\ employees\?|lindy\ voucher\ benefit\ for\ staff:|lindy\ voucher\ benefits\ for\ staff:|lindy\ voucher\ benefit\ for\ employees:|lindy\ voucher\ benefits\ for\ employees:|lindy\ voucher\ benefit\ for\ team\?|lindy\ voucher\ benefits\ for\ team\?|lindy\ voucher\ benefit\ for\ teams\?|lindy\ voucher\ benefits\ for\ teams\?|lindy\ voucher\ benefits\ for\ directors|lindy\ voucher\ benefits\ on\ joining|the\ lindy\ voucher\ benefits\ for\ employees|lindy\ voucher\ benefits\ package\ provided|lindy\ voucher\ benefits\ for\ gig\ workers|lindy\ voucher\ benefits\ worth\ \$200|lindy\ voucher\ benefits\ program\ on\ site|lindy\ voucher\ benefit\ \$250|lindy\ voucher\ benefit\ for\ ferrets|lindy\ voucher\ benefits\ for\ ferrets|lindy\ voucher\ benefit\ administration|lindy\ voucher\ benefits\ administration|lindy\ voucher\ benefit\ provided\ monthly|lindy\ voucher\ benefits\ provided\ monthly|lindy\ voucher\ benefits\ for\ nurses|lindy\ voucher\ benefits\ for\ drivers|lindy\ voucher\ benefit\ for\ all\ nurses|lindy\ voucher\ benefits\ for\ all\ nurses|lindy\ voucher\ benefit\ of\ \$12345|lindy\ voucher\ benefits\ of\ \$12345|lindy\ voucher\ benefit\ worth\ \$12345|lindy\ voucher\ benefits\ worth\ \$12345|lindy\ voucher\ benefit\ up\ to\ \$12345|lindy\ voucher\ benefits\ up\ to\ \$12345|lindy\ voucher\ benefit\ \$12345|lindy\ voucher\ benefits\ \$12345|\$12345\ lindy\ voucher\ benefit|\$12345\ lindy\ voucher\ benefits|up\ to\ \$12345\ lindy\ voucher\ benefit|up\ to\ \$12345\ lindy\ voucher\ benefits|a\ lindy\-voucher\-benefits|a\ lindy\-voucher\-benefit\ program|a\ lindy\-voucher\-benefits\ program|a\ lindy\-voucher\-benefit\ plan|a\ lindy\-voucher\-benefits\ plan|a\ lindy\-voucher\-benefit\ package|a\ lindy\-voucher\-benefits\ package|the\ lindy\-voucher\-benefit\ program|the\ lindy\-voucher\-benefits\ program|the\ lindy\-voucher\-benefit\ plan|the\ lindy\-voucher\-benefits\ plan|the\ lindy\-voucher\-benefit\ package|the\ lindy\-voucher\-benefits\ package|complimentary\ lindy\ voucher\ benefit\ for\ volunteers|complimentary\ lindy\ voucher\ benefits\ for\ volunteers|complimentary\ lindy\ voucher\ benefit\ for\ dependents|complimentary\ lindy\ voucher\ benefits\ for\ dependents|complimentary\ lindy\ voucher\ benefit\ for\ staff|complimentary\ lindy\ voucher\ benefits\ for\ staff|complimentary\ lindy\ voucher\ benefit\ for\ employees|complimentary\ lindy\ voucher\ benefits\ for\ employees|complimentary\ lindy\-voucher\-benefit|complimentary\ lindy\-voucher\-benefits|yearly\ lindy\ voucher\ benefit\ for\ volunteers|yearly\ lindy\ voucher\ benefits\ for\ volunteers|yearly\ lindy\ voucher\ benefit\ for\ dependents|yearly\ lindy\ voucher\ benefits\ for\ dependents|yearly\ lindy\ voucher\ benefit\ for\ staff|yearly\ lindy\ voucher\ benefits\ for\ staff|yearly\ lindy\ voucher\ benefit\ for\ employees|yearly\ lindy\ voucher\ benefits\ for\ employees|yearly\ lindy\-voucher\-benefit|yearly\ lindy\-voucher\-benefits|lindy\ voucher\ benefit\ for\ all\ volunteers|lindy\ voucher\ benefits\ for\ all\ volunteers|lindy\ voucher\ benefit\ for\ all\ dependents|lindy\ voucher\ benefits\ for\ all\ dependents|lindy\ voucher\ benefit\ program\ for\ volunteers|lindy\ voucher\ benefits\ program\ for\ volunteers|lindy\ voucher\ benefit\ program\ for\ dependents|lindy\ voucher\ benefits\ program\ for\ dependents|lindy\ voucher\ benefit\ plan\ for\ volunteers|lindy\ voucher\ benefits\ plan\ for\ volunteers|lindy\ voucher\ benefit\ plan\ for\ dependents|lindy\ voucher\ benefits\ plan\ for\ dependents|the\ lindy\ voucher\-benefit|free\ lindy\-voucher\-benefit|free\ lindy\-voucher\-benefits|monthly\ lindy\-voucher\-benefit|monthly\ lindy\-voucher\-benefits|our\ lindy\-voucher\-benefit|our\ lindy\-voucher\-benefits|your\ lindy\-voucher\-benefit|your\ lindy\-voucher\-benefits|with\ lindy\-voucher\-benefit|with\ lindy\-voucher\-benefits|includes\ lindy\-voucher\-benefit|includes\ lindy\-voucher\-benefits|includes\ a\ lindy\-voucher\-benefit|includes\ a\ lindy\-voucher\-benefits|includes\ the\ lindy\-voucher\-benefit|includes\ the\ lindy\-voucher\-benefits|with\ a\ lindy\-voucher\-benefit|with\ a\ lindy\-voucher\-benefits|with\ the\ lindy\-voucher\-benefit|with\ the\ lindy\-voucher\-benefits|free\ lindy\ voucher\-benefit|free\ lindy\ voucher\-benefits|monthly\ lindy\ voucher\-benefit|monthly\ lindy\ voucher\-benefits|our\ lindy\ voucher\-benefit|our\ lindy\ voucher\-benefits|lindy\-voucher\-benefit\ program|lindy\-voucher\-benefits\ program|free\ lindy\-voucher\-benefit\ program|monthly\ lindy\-voucher\-benefit\ program|lindy\-voucher\-benefit\ plan|lindy\-voucher\-benefits\ plan|free\ lindy\-voucher\-benefit\ plan|monthly\ lindy\-voucher\-benefit\ plan|lindy\-voucher\-benefit\ package|lindy\-voucher\-benefits\ package|free\ lindy\-voucher\-benefit\ package|monthly\ lindy\-voucher\-benefit\ package|\(lindy\-voucher\-benefit\)|\(lindy\-voucher\-benefits\)|\(lindy\ voucher\ benefits\)|\(lindy\-voucher\ benefit\)|\(lindy\-voucher\ benefits\)|lindy\-voucher\-benefit\.\.\.|lindy\-voucher\-benefits\.\.\.|excellent\ lindy\ voucher\ benefit|excellent\ lindy\ voucher\ benefits|excellent\ lindy\-voucher\-benefit|excellent\ lindy\-voucher\-benefits|generous\ lindy\-voucher\-benefit|generous\ lindy\-voucher\-benefits|a\ generous\ lindy\ voucher\ benefit|a\ generous\ lindy\ voucher\ benefits|a\ generous\ lindy\-voucher\-benefit|a\ generous\ lindy\-voucher\-benefits|the\ generous\ lindy\ voucher\ benefit|the\ generous\ lindy\ voucher\ benefits|the\ generous\ lindy\-voucher\-benefit|the\ generous\ lindy\-voucher\-benefits|great\ lindy\-voucher\-benefit|great\ lindy\-voucher\-benefits|fantastic\ lindy\ voucher\ benefit|fantastic\ lindy\ voucher\ benefits|fantastic\ lindy\-voucher\-benefit|fantastic\ lindy\-voucher\-benefits|amazing\ lindy\-voucher\-benefit|amazing\ lindy\-voucher\-benefits|superb\ lindy\ voucher\ benefit|superb\ lindy\ voucher\ benefits|superb\ lindy\-voucher\-benefit|superb\ lindy\-voucher\-benefits|outstanding\ lindy\-voucher\-benefit|outstanding\ lindy\-voucher\-benefits|incredible\ lindy\ voucher\ benefit|incredible\ lindy\ voucher\ benefits|incredible\ lindy\-voucher\-benefit|incredible\ lindy\-voucher\-benefits|lindy\ voucher\ benefit\ provided\ to\ staff|lindy\ voucher\ benefits\ provided\ to\ staff|lindy\ voucher\ benefit\ provided\ to\ employees|lindy\ voucher\ benefits\ provided\ to\ employees|lindy\ voucher\ benefit\ provided\ to\ all\ staff|lindy\ voucher\ benefits\ provided\ to\ all\ staff|lindy\ voucher\ benefit\ provided\ to\ all\ employees|lindy\ voucher\ benefits\ provided\ to\ all\ employees|lindy\ voucher\ benefit\ on\ offer|lindy\ voucher\ benefits\ on\ offer|lindy\ voucher\ benefit\ after\ 30\ days|lindy\ voucher\ benefits\ after\ 30\ days|lindy\ voucher\ benefit\ after\ 60\ days|lindy\ voucher\ benefits\ after\ 60\ days|lindy\ voucher\ benefit\ after\ 90\ days|lindy\ voucher\ benefits\ after\ 90\ days|lindy\ voucher\ benefit\ after\ 3\ months|lindy\ voucher\ benefits\ after\ 3\ months|lindy\ voucher\ benefit\ after\ six\ months|lindy\ voucher\ benefits\ after\ six\ months|lindy\ voucher\ benefits\ worth\ \$500|lindy\ voucher\ benefits\ worth\ \$100|lindy\ voucher\ benefit\ valued\ at\ \$500|lindy\ voucher\ benefits\ valued\ at\ \$500|lindy\ voucher\ benefit\ worth\ 500|lindy\ voucher\ benefits\ worth\ 500|lindy\ voucher\ benefit\ worth\ 500\ dollars|lindy\ voucher\ benefits\ worth\ 500\ dollars|a\ lindy\ voucher\ benefit\ on\ offer|the\ lindy\ voucher\ benefit\ on\ offer|lindy﻿voucher﻿benefit|lindy﻿voucher﻿benefits|lindy\ voucher﻿benefit|lindy\ voucher﻿benefits|lindy﻿voucher\ benefit|plus\ a\ lindy\ voucher\ benefit|plus\ a\ lindy\ voucher\ benefits|plus\ a\ lindy\-voucher\-benefit|plus\ a\ lindy\-voucher\-benefits|also\ a\ lindy\ voucher\ benefit|also\ a\ lindy\ voucher\ benefits|also\ a\ lindy\-voucher\-benefit|also\ a\ lindy\-voucher\-benefits|plus\ the\ lindy\ voucher\ benefit|plus\ the\ lindy\ voucher\ benefits|plus\ the\ lindy\-voucher\-benefit|plus\ the\ lindy\-voucher\-benefits|also\ the\ lindy\ voucher\ benefit|also\ the\ lindy\ voucher\ benefits|also\ the\ lindy\-voucher\-benefit|also\ the\ lindy\-voucher\-benefits|plus\ lindy\-voucher\-benefit|plus\ lindy\-voucher\-benefits|also\ lindy\-voucher\-benefit|also\ lindy\-voucher\-benefits|lindy\ voucher\ benefit\ worth\ up\ to\ \$500|lindy\ voucher\ benefits\ worth\ up\ to\ \$500|lindy\ voucher\ benefit\ worth\ up\ to\ \$100|lindy\ voucher\ benefits\ worth\ up\ to\ \$100|lindy\ voucher\ benefit\ worth\ up\ to\ \$250|lindy\ voucher\ benefits\ worth\ up\ to\ \$250|lindy\ voucher\ benefit\ worth\ up\ to\ \$1000|lindy\ voucher\ benefits\ worth\ up\ to\ \$1000|lindy\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|lindy\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|lindy\ voucher\ benefit\ on\ offer\ now|lindy\ voucher\ benefits\ on\ offer\ now|lindy\ voucher\ benefit\ after\ three\ months|lindy\ voucher\ benefits\ after\ three\ months|lindy\ voucher\ benefit\ after\ 6\ months|lindy\ voucher\ benefits\ after\ 6\ months|lindy\ voucher\ benefit\ after\ one\ year|lindy\ voucher\ benefits\ after\ one\ year|lindy\ voucher\ benefit\ after\ 1\ year|lindy\ voucher\ benefits\ after\ 1\ year|lindy\ voucher\ benefit\ after\ 12\ months|lindy\ voucher\ benefits\ after\ 12\ months|lindy\ voucher\ benefit\ from\ day\ 1|lindy\ voucher\ benefits\ from\ day\ 1|lindy\ voucher\ benefit\ starting\ day\ one|lindy\ voucher\ benefits\ starting\ day\ one|lindy\ voucher\ benefit\ after\ 90\ days\ of\ employment|lindy\ voucher\ benefits\ after\ 90\ days\ of\ employment|lindy\ voucher\ benefit\ provided\ to\ all\ team\ members|lindy\ voucher\ benefits\ provided\ to\ all\ team\ members|lindy\ voucher\ benefits\ for\ all\ team\ members|a\ lindy\ voucher\ benefit\ worth\ \$500|the\ lindy\ voucher\ benefit\ worth\ \$500|a\ lindy\ voucher\ benefits\ on\ offer|the\ lindy\ voucher\ benefits\ on\ offer|a\ lindy\ voucher\ benefit\ on\ offer\ now|the\ lindy\ voucher\ benefit\ on\ offer\ now|plus\ a\ lindy\ voucher\ benefit\ program|also\ a\ lindy\ voucher\ benefit\ program|lindy\ voucher\ benefit\ program\ on\ offer|lindy\ voucher\ benefits\ program\ on\ offer|lindy\ voucher\ benefit\ perk\ on\ offer|lindy\ voucher\ benefits\ perk\ on\ offer|lindy\ voucher\ benefit\ etc|lindy\ voucher\ benefits\ etc|lindy\ voucher\ benefit\ etc\.|lindy\ voucher\ benefits\ etc\.|lindy\ voucher\ benefit\ provided!|lindy\ voucher\ benefits\ provided!|lindy\ voucher\ benefit\ as\ standard|lindy\ voucher\ benefits\ as\ standard|lindy\ voucher\ benefit\ included\ now|lindy\ voucher\ benefits\ included\ now|lindy\ voucher\ benefit\ included\ daily|lindy\ voucher\ benefits\ included\ daily|lindy\ voucher\ benefit\ included\ weekly|lindy\ voucher\ benefits\ included\ weekly|lindy\ voucher\ benefit\ included\ monthly|lindy\ voucher\ benefits\ included\ monthly|lindy\ voucher\ benefit\ included\ today|lindy\ voucher\ benefits\ included\ today|lindy\ voucher\ benefit\ provided\ now|lindy\ voucher\ benefits\ provided\ now|lindy\ voucher\ benefit\ provided\ daily|lindy\ voucher\ benefits\ provided\ daily|lindy\ voucher\ benefit\ provided\ today|lindy\ voucher\ benefits\ provided\ today|a\ lindy\ voucher\ benefit!|a\ lindy\ voucher\ benefits!|the\ lindy\ voucher\ benefit!|a\ lindy\ voucher\ benefit\ included\ now|the\ lindy\ voucher\ benefit\ included\ now|a\ lindy\ voucher\ benefit\ etc|the\ lindy\ voucher\ benefit\ etc|lindy\-voucher\-benefit\ etc|lindy\-voucher\-benefits\ etc|lindy\-voucher\-benefit\ included\ now|lindy\-voucher\-benefits\ included\ now|lindy\ voucher\ benefit\ upon\ hire|lindy\ voucher\ benefits\ upon\ hire|lindy\ voucher\ benefit\ on\ hire|lindy\ voucher\ benefits\ on\ hire|lindy\ voucher\ benefit\ at\ hire|lindy\ voucher\ benefits\ at\ hire|lindy\ voucher\ benefit\ upon\ hiring|lindy\ voucher\ benefits\ upon\ hiring|lindy\ voucher\ benefit\ when\ hired|lindy\ voucher\ benefits\ when\ hired|lindy\ voucher\ benefit\ after\ hiring|lindy\ voucher\ benefits\ after\ hiring|lindy\ voucher\ benefit\ upon\ starting|lindy\ voucher\ benefits\ upon\ starting|lindy\ voucher\ benefit\ on\ starting|lindy\ voucher\ benefits\ on\ starting|lindy\ voucher\ benefit\ upon\ joining\ us|lindy\ voucher\ benefits\ upon\ joining\ us|lindy\ voucher\ benefit\ upon\ employment|lindy\ voucher\ benefits\ upon\ employment|lindy\ voucher\ benefit\ on\ employment|lindy\ voucher\ benefits\ on\ employment|lindy\ voucher\ benefit\ from\ hire|lindy\ voucher\ benefits\ from\ hire|lindy\ voucher\ benefit\ upon\ onboarding|lindy\ voucher\ benefits\ upon\ onboarding|lindy\ voucher\ benefit\ after\ onboarding|lindy\ voucher\ benefits\ after\ onboarding|lindy\ voucher\ benefit\ upon\ acceptance|lindy\ voucher\ benefits\ upon\ acceptance|lindy\ voucher\ benefit\ on\ acceptance|lindy\ voucher\ benefits\ on\ acceptance|a\ lindy\ voucher\ benefit\ upon\ hire|the\ lindy\ voucher\ benefit\ upon\ hire|lindy\-voucher\-benefit\ upon\ hire|lindy\-voucher\-benefits\ upon\ hire|lindy\ voucher\ benefit\ effective\ immediately|lindy\ voucher\ benefits\ effective\ immediately|lindy\ voucher\ benefit\ effective\ on\ hire|lindy\ voucher\ benefits\ effective\ on\ hire|lindy\ voucher\ benefit\ effective\ upon\ hire|lindy\ voucher\ benefits\ effective\ upon\ hire|lindy\ voucher\ benefit\ starting\ immediately|lindy\ voucher\ benefits\ starting\ immediately|lindy\ voucher\ benefit\ available\ immediately|lindy\ voucher\ benefits\ available\ immediately|lindy\ voucher\ benefit\ from\ the\ start|lindy\ voucher\ benefits\ from\ the\ start|lindy\ voucher\ benefit\ right\ away|lindy\ voucher\ benefits\ right\ away|lindy\ voucher\ benefit\ on\ day\ one|lindy\ voucher\ benefits\ on\ day\ one|lindy\ voucher\ benefit\ from\ your\ first\ day|lindy\ voucher\ benefits\ from\ your\ first\ day|lindy\ voucher\ benefit\ on\ your\ first\ day|lindy\ voucher\ benefits\ on\ your\ first\ day|lindy\ voucher\ benefit\ from\ your\ start\ date|lindy\ voucher\ benefits\ from\ your\ start\ date|lindy\ voucher\ benefit\ on\ your\ start\ date|lindy\ voucher\ benefits\ on\ your\ start\ date|lindy\ voucher\ benefit\ upon\ your\ start\ date|lindy\ voucher\ benefits\ upon\ your\ start\ date|lindy\ voucher\ benefit\ effective\ day\ one|lindy\ voucher\ benefits\ effective\ day\ one|lindy\ voucher\ benefit\ starting\ day\ 1|lindy\ voucher\ benefits\ starting\ day\ 1|lindy\ voucher\ benefit\ from\ the\ first\ day|lindy\ voucher\ benefits\ from\ the\ first\ day|a\ lindy\ voucher\ benefit\ effective\ immediately|the\ lindy\ voucher\ benefit\ effective\ immediately|lindy\-voucher\-benefit\ effective\ immediately|lindy\-voucher\-benefits\ effective\ immediately|lindy\ voucher\ benefit\ on\ request|lindy\ voucher\ benefits\ on\ request|lindy\ voucher\ benefit\ upon\ request|lindy\ voucher\ benefits\ upon\ request|lindy\ voucher\ benefit\ by\ request|lindy\ voucher\ benefits\ by\ request|lindy\ voucher\ benefit\ available\ on\ request|lindy\ voucher\ benefits\ available\ on\ request|lindy\ voucher\ benefit\ available\ upon\ request|lindy\ voucher\ benefits\ available\ upon\ request|lindy\ voucher\ benefit\ on\ demand|lindy\ voucher\ benefits\ on\ demand|lindy\ voucher\ benefit\ upon\ demand|lindy\ voucher\ benefits\ upon\ demand|lindy\ voucher\ benefit\ by\ demand|lindy\ voucher\ benefits\ by\ demand|lindy\ voucher\ benefit\ available\ on\ demand|lindy\ voucher\ benefits\ available\ on\ demand|lindy\ voucher\ benefit\ when\ requested|lindy\ voucher\ benefits\ when\ requested|lindy\ voucher\ benefit\ if\ requested|lindy\ voucher\ benefits\ if\ requested|lindy\ voucher\ benefit\ as\ requested|lindy\ voucher\ benefits\ as\ requested|lindy\ voucher\ benefit\ on\ application|lindy\ voucher\ benefits\ on\ application|lindy\ voucher\ benefit\ upon\ application|lindy\ voucher\ benefits\ upon\ application|lindy\ voucher\ benefit\ by\ application|lindy\ voucher\ benefits\ by\ application|lindy\ voucher\ benefit\ when\ you\ apply|lindy\ voucher\ benefits\ when\ you\ apply|a\ lindy\ voucher\ benefit\ on\ request|the\ lindy\ voucher\ benefit\ on\ request|lindy\-voucher\-benefit\ on\ request|lindy\-voucher\-benefits\ on\ request|lindy\ voucher\ benefit\ tax\-free|lindy\ voucher\ benefits\ tax\-free|lindy\ voucher\ benefit\ tax\ free|lindy\ voucher\ benefits\ tax\ free|lindy\ voucher\ benefit\ pre\-tax|lindy\ voucher\ benefits\ pre\-tax|lindy\ voucher\ benefit\ post\-tax|lindy\ voucher\ benefits\ post\-tax|lindy\ voucher\ benefit\ after\ tax|lindy\ voucher\ benefits\ after\ tax|lindy\ voucher\ benefit\ before\ tax|lindy\ voucher\ benefits\ before\ tax|lindy\ voucher\ benefit\ tax\ exempt|lindy\ voucher\ benefits\ tax\ exempt|lindy\ voucher\ benefit\ tax\-exempt|lindy\ voucher\ benefits\ tax\-exempt|lindy\ voucher\ benefit\ grossed\ up|lindy\ voucher\ benefits\ grossed\ up|lindy\ voucher\ benefit\ net\ of\ tax|lindy\ voucher\ benefits\ net\ of\ tax|lindy\ voucher\ benefit\ tax\ advantaged|lindy\ voucher\ benefits\ tax\ advantaged|lindy\ voucher\ benefit\ tax\-advantaged|lindy\ voucher\ benefits\ tax\-advantaged|lindy\ voucher\ benefit\ with\ tax\ relief|lindy\ voucher\ benefits\ with\ tax\ relief|lindy\ voucher\ benefit\ including\ tax\ relief|lindy\ voucher\ benefits\ including\ tax\ relief|lindy\ voucher\ benefit\ tax\ deductible|lindy\ voucher\ benefits\ tax\ deductible|lindy\ voucher\ benefit\ tax\-deductible|lindy\ voucher\ benefits\ tax\-deductible|a\ lindy\ voucher\ benefit\ tax\-free|the\ lindy\ voucher\ benefit\ tax\-free|lindy\-voucher\-benefit\ tax\-free|lindy\-voucher\-benefits\ tax\-free|lindy\ voucher\ benefit\ paid\ in\ cash|lindy\ voucher\ benefits\ paid\ in\ cash|lindy\ voucher\ benefit\ paid\ by\ card|lindy\ voucher\ benefits\ paid\ by\ card|lindy\ voucher\ benefit\ paid\ via\ payroll|lindy\ voucher\ benefits\ paid\ via\ payroll|lindy\ voucher\ benefit\ in\ cash|lindy\ voucher\ benefits\ in\ cash|lindy\ voucher\ benefit\ by\ cheque|lindy\ voucher\ benefits\ by\ cheque|lindy\ voucher\ benefit\ by\ check|lindy\ voucher\ benefits\ by\ check|lindy\ voucher\ benefit\ via\ bank\ transfer|lindy\ voucher\ benefits\ via\ bank\ transfer|lindy\ voucher\ benefit\ by\ bank\ transfer|lindy\ voucher\ benefits\ by\ bank\ transfer|lindy\ voucher\ benefit\ direct\ deposit|lindy\ voucher\ benefits\ direct\ deposit|lindy\ voucher\ benefit\ in\ advance|lindy\ voucher\ benefits\ in\ advance|lindy\ voucher\ benefit\ in\ arrears|lindy\ voucher\ benefits\ in\ arrears|lindy\ voucher\ benefit\ upfront|lindy\ voucher\ benefits\ upfront|lindy\ voucher\ benefit\ on\ payday|lindy\ voucher\ benefits\ on\ payday|lindy\ voucher\ benefit\ paid\ monthly|lindy\ voucher\ benefits\ paid\ monthly|lindy\ voucher\ benefit\ paid\ weekly|lindy\ voucher\ benefits\ paid\ weekly|lindy\ voucher\ benefit\ paid\ annually|lindy\ voucher\ benefits\ paid\ annually|a\ lindy\ voucher\ benefit\ paid\ in\ cash|the\ lindy\ voucher\ benefit\ paid\ in\ cash|lindy\-voucher\-benefit\ paid\ in\ cash|lindy\-voucher\-benefits\ paid\ in\ cash|lindy\ voucher\ benefit;\ sponsored|lindy\ voucher\ benefits;\ sponsored|lindy\ voucher\ benefit;\ subsidised|lindy\ voucher\ benefits;\ subsidised|\$38\ lindy\ voucher\ benefit|\$38\ lindy\ voucher\ benefits|\$58\ lindy\ voucher\ benefit|\$58\ lindy\ voucher\ benefits|\$78\ lindy\ voucher\ benefit|\$78\ lindy\ voucher\ benefits|\$98\ lindy\ voucher\ benefit|\$98\ lindy\ voucher\ benefits|\$165\ lindy\ voucher\ benefit|\$165\ lindy\ voucher\ benefits|\$220\ lindy\ voucher\ benefit|\$220\ lindy\ voucher\ benefits|lindy\ voucher\ benefit\ vouchers\ sponsored|lindy\ voucher\ benefit\ credits\ sponsored|lindy\ voucher\ benefit\ tickets\ sponsored|lindy\ voucher\ benefit\ passes\ sponsored|lindy\ voucher\ benefit\ allowances\ sponsored|lindy\ voucher\ benefit\ \(sponsored\)|lindy\ voucher\ benefits\ \(sponsored\)|lindy\ voucher\ benefit\ \(subsidised\)|lindy\ voucher\ benefits\ \(subsidised\)|lindy\ voucher\ benefit\ \$580|lindy\ voucher\ benefits\ \$580|lindy\ voucher\ benefit\ of\ up\ to\ \$580|lindy\ voucher\ benefit\ worth\ \$580|lindy\ voucher\ benefit\ every\ dawn|lindy\ voucher\ benefit\ every\ dusk|lindy\ voucher\ benefit\ \$571|lindy\ voucher\ benefits\ \$571|lindy\ voucher\ benefit\ as\ applicable|lindy\ voucher\ benefits\ as\ applicable|lindy\ voucher\ benefit\ \$7777|lindy\ voucher\ benefits\ \$7777|lindy\ voucher\ benefit\ worth\ 98\ dollars|lindy\ voucher\ benefit\ worth\ 118\ dollars|lindy\ voucher\ benefit\ on\ top\ of\ bonus|lindy\ voucher\ benefit\ after\ seventeen\ months|lindy\ voucher\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
