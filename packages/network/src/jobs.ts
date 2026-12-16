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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:morris\ voucher\ benefit|morris\ voucher\ benefit\ program|morris\ voucher\ provided\ benefit|morris\ voucher\ allowance\ benefit|morris\ voucher\ stipend\ benefit|morris\ voucher\ coverage\ benefit|morris\ voucher\ perk\ benefit\ program|morris\ voucher\ access\ benefit\ program|morris\ voucher\ benefit\ provided|employee\ morris\ voucher\ benefit|morris\ voucher\ benefit\ program\ provided|morris\ voucher\ benefits|morris\ voucher\ benefit\ included|morris\ voucher\ benefit\ package|includes\ morris\ voucher\ benefit|free\ morris\ voucher\ benefit|morris\ voucher\ benefit\-program|morris\-voucher\ benefit\-program|morris\ voucher\ benefit\ plan|morris\ voucher\ benefit\ offered|morris\ voucher\ benefits\ program|morris\ voucher\-benefit|morris\-voucher\ benefit|morris\-voucher\-benefit|morris\ voucher\-benefit\ program|morris\ voucher\ benefits\ package|employee\ morris\ voucher\ benefits|morris\ voucher\ benefits\ included|morris\-voucher\ benefits|morris\ voucher\ benefits\ plan|morris\ voucher\ benefits\ offered|includes\ morris\ voucher\ benefits|free\ morris\ voucher\ benefits|a\ morris\ voucher\ benefit|the\ morris\ voucher\ benefit|\(morris\ voucher\ benefit\)|morris\ voucher\ benefit\?|morris\ voucher\ benefit:|morris\ voucher\ benefits\ program\ provided|morris–voucher\ benefit|a\ morris\ voucher\ benefits|the\ morris\ voucher\ benefits|free\ morris\ voucher\ benefits\ program|includes\ morris\ voucher\ benefit\ program|free\ morris\ voucher\ benefit\ program|morris\ voucher\ benefit\ available|morris\ voucher\ benefits\ available|employee\ morris\ voucher\ benefits\ program|our\ morris\ voucher\ benefit|with\ morris\ voucher\ benefit|morris\ voucher–benefit|morris\ voucher\ benefit\ for\ employees|morris\ voucher\ benefits\ for\ employees|morris\ voucher\ benefit\ for\ all\ employees|morris\ voucher\ benefit\ for\ staff|morris\ voucher\ benefits\ for\ staff|morris\ voucher\ benefit\ for\ all\ staff|morris\ voucher\ benefits\ for\ all\ staff|morris—voucher\ benefit|morris\ voucher—benefit|morris—voucher\ benefits|morris\ voucher—benefits|morris–voucher\ benefits|morris\ voucher–benefits|morris\ voucher\-benefits|morris\-voucher\-benefits|morris\ voucher\-benefits\ program|morris\-voucher\ benefits\ program|morris\ voucher\ benefits\ for\ all\ employees|morris\-voucher\ benefit\ program|morris\-voucher\ benefit\ plan|morris\-voucher\ benefits\ plan|morris\ voucher\ benefit\ programs|morris\ voucher\ benefits\ programs|morris\ voucher\ benefits\-program|morris–voucher\ benefit\ program|morris—voucher\ benefit\ program|a\ morris\ voucher\ benefit\ program|the\ morris\ voucher\ benefit\ program|a\ morris\ voucher\ benefits\ program|morris–voucher–benefit|morris–voucher–benefits|morris—voucher—benefit|morris\ voucher\ benefit\ for\ team|morris\ voucher\ benefits\ for\ team|morris\ voucher\ benefit\ for\ the\ team|morris\ voucher\ benefits\ for\ the\ team|including\ morris\ voucher\ benefit|including\ morris\ voucher\ benefits|includes\ a\ morris\ voucher\ benefit|includes\ the\ morris\ voucher\ benefit|including\ a\ morris\ voucher\ benefit|including\ the\ morris\ voucher\ benefit|your\ morris\ voucher\ benefit|morris\ voucher\ benefit\ packages|morris\ voucher\ benefit\ plans|morris\ voucher\ benefits\ packages|morris\ voucher\ benefits\ plans|morris\ voucher\ benefit\ for\ everyone|morris\ voucher\ benefits\ for\ everyone|morris\ voucher\ benefit\ for\ members|morris\ voucher\ benefit\ for\ workers|morris—voucher—benefits|morris\ voucher\ benefit\ for\ team\ members|morris\ voucher\ benefits\ for\ team\ members|morris\ voucher\ benefit\ for\ colleagues|morris\ voucher\ benefits\ for\ colleagues|morris\ voucher\ benefit\ for\ teammates|morris\ voucher\ benefits\ for\ teammates|morris\ voucher\ benefits\ for\ workers|morris\ voucher\ benefit\ for\ all\ workers|morris\ voucher\ benefit\ for\ personnel|morris\ voucher\ benefits\ for\ personnel|morris\ voucher\ benefits\ for\ all\ workers|morris\ voucher\ benefit\ for\ all\ teammates|morris\ voucher\ benefit\ for\ all\ personnel|morris\ voucher\ benefits\ for\ all\ members|morris\ voucher\ benefit\ for\ all\ members|morris\ voucher\ benefit\ program\ for\ employees|morris\ voucher\ benefits\ program\ for\ employees|morris\ voucher\ benefit\ plan\ for\ staff|morris\ voucher\ benefits\ plan\ for\ staff|morris\ voucher\ benefit\ program\ for\ staff|morris\ voucher\ benefit\ plan\ for\ employees|morris\ voucher\ benefits\ program\ for\ staff|morris\ voucher\ benefits\ plan\ for\ employees|morris\ voucher\ benefit\ for\ our\ staff|morris\ voucher\ benefits\ for\ our\ staff|morris\ voucher\ benefit\ for\ our\ team|morris\ voucher\ benefits\ for\ our\ team|morris\ voucher\ benefit\ for\ our\ employees|employee\ morris\ voucher\ benefit\ program|employee\ morris\ voucher\ benefit\ plan|employees\ morris\ voucher\ benefit\ program|staff\ morris\ voucher\ benefit\ program|monthly\ morris\ voucher\ benefit|monthly\ morris\ voucher\ benefits|monthly\ morris\ voucher\ benefit\ program|monthly\ morris\ voucher\ benefits\ program|monthly\ morris\ voucher\ benefit\ plan|monthly\ morris\ voucher\ benefits\ plan|free\ morris\ voucher\ benefit\ plan|free\ morris\ voucher\ benefits\ plan|morris\ voucher\ benefit\ plan\ provided|morris\ voucher\ benefits\ plan\ provided|morris\ voucher\ benefit\ package\ provided|our\ morris\ voucher\ benefits|morris\-voucher\ benefit\ for\ staff|morris\-voucher\ benefits\ for\ staff|morris\-voucher\ benefit\ for\ employees|morris\-voucher\ benefit\ for\ team|morris\-voucher\ benefit\ for\ all\ employees|morris\-voucher\ benefit\ for\ all\ staff|morris\ voucher\ benefit\ for\ contractors|morris\ voucher\ benefits\ for\ contractors|morris\ voucher\ benefit\ scheme|morris\ voucher\ benefits\ scheme|a\ morris\-voucher\-benefit|a\ morris\-voucher\ benefit|a\ morris\ voucher\-benefit|the\ morris\-voucher\-benefit|the\ morris\-voucher\ benefits|the\ morris\ voucher\-benefits|the\ morris\-voucher\-benefits|morris\-voucher\ benefits\ programs|morris\-voucher\-benefits\ programs|morris\ voucher\-benefits\ programs|annual\ morris\ voucher\ benefit|annual\ morris\ voucher\ benefits|annual\ morris\ voucher\ benefit\ program|annual\ morris\ voucher\ benefit\ plan|morris\ voucher\ benefit\ for\ interns|morris\ voucher\ benefits\ for\ interns|morris\ voucher\ benefit\ program\ for\ interns|generous\ morris\ voucher\ benefit|generous\ morris\ voucher\ benefits|morris\ voucher\ benefit\ for\ you|morris\ voucher\ benefits\ for\ you|with\ a\ morris\ voucher\ benefit|with\ a\ morris\ voucher\ benefits|morris\ voucher\ benefit\ program\ for\ team|morris\ voucher\ benefits\ program\ for\ team|morris\ voucher\ benefit\ plan\ for\ team|morris\ voucher\ benefits\ plan\ for\ team|morris\ voucher\ benefit\ program\ for\ the\ team|morris\ voucher\ benefit\ plan\ for\ the\ team|morris\ voucher\ benefit\ program\ for\ our\ team|morris\ voucher\ benefit\ plan\ for\ our\ team|morris\ voucher\ benefit\ package\ for\ team|morris\ voucher\ benefits\ package\ for\ team|morris\ voucher\ benefit\ programs\ for\ team|morris\ voucher\ benefit\ plans\ for\ team|morris\ voucher\ benefit\ for\ new\ hires|morris\ voucher\ benefits\ for\ new\ hires|morris\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ morris\ voucher\ benefit|quarterly\ morris\ voucher\ benefits|quarterly\ morris\ voucher\ benefit\ program|quarterly\ morris\ voucher\ benefit\ plan|morris\ vouchers\ benefit|morris\ vouchers\ benefits|morris\ voucher\ benefit\ monthly|morris\ voucher\ benefits\ monthly|wellness\ morris\ voucher\ benefit|morris\ voucher\ benefit\.\.\.|morris\ voucher\ benefit\ program\ for\ all\ employees|morris\ voucher\ benefit\ plan\ for\ all\ staff|morris\ voucher\ benefit\ package\ for\ employees|morris\ voucher\ benefit\ program\ for\ contractors|morris\ voucher\ benefit\ scheme\ for\ employees|morris\ voucher\ benefit\ for\ all\ team\ members|morris\ voucher\ benefit\ available\ for\ employees|morris\ voucher\ benefit\ included\ for\ staff|morris\ voucher\ benefit\ stipend|morris\ voucher\ benefit\ of\ \$100|morris\ voucher\ benefits\ program\ for\ all\ employees|morris\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ morris\ voucher\ benefit|free\ monthly\ morris\ voucher\ benefits|monthly\ free\ morris\ voucher\ benefit|free\ weekly\ morris\ voucher\ benefit|free\ annual\ morris\ voucher\ benefit|free\ quarterly\ morris\ voucher\ benefit|weekly\ morris\ voucher\ benefit|weekly\ morris\ voucher\ benefits|daily\ morris\ voucher\ benefit|daily\ morris\ voucher\ benefits|generous\ morris\ voucher\ benefit\ program|generous\ morris\ voucher\ benefits\ program|generous\ morris\ voucher\ benefit\ plan|generous\ morris\ voucher\ benefit\ package|monthly\ morris\ voucher\ benefit\ package|monthly\ morris\ voucher\ benefits\ package|annual\ morris\ voucher\ benefit\ package|quarterly\ morris\ voucher\ benefit\ package|weekly\ morris\ voucher\ benefit\ package|monthly\ morris\ voucher\ stipend\ benefit|morris\ voucher\ benefit\ entitlement|morris\ voucher\ benefits\ entitlement|morris\ voucher\ benefit\ offer|morris\ voucher\ benefits\ offer|morris\ voucher\ benefit\ perk|morris\ voucher\ benefits\ perk|morris\ voucher\ benefit\ available\ for\ staff|morris\ voucher\ benefit\ \(included\)|morris\ voucher\ benefits\ \(included\)|free\ morris\ voucher\ benefit\ for\ staff|free\ morris\ voucher\ benefits\ for\ staff|free\ morris\ voucher\ benefit\ for\ employees|free\ morris\ voucher\ benefits\ for\ employees|free\ morris\ voucher\ benefit\ for\ team|free\ morris\ voucher\ benefit\ for\ all\ staff|free\ morris\ voucher\ benefit\ for\ our\ staff|free\ morris\ voucher\ benefit\ for\ our\ team|our\ morris\ voucher\ benefit\ program|our\ morris\ voucher\ benefits\ program|our\ morris\ voucher\ benefit\ plan|our\ morris\ voucher\ benefits\ plan|our\ morris\ voucher\ benefit\ package|our\ morris\ voucher\ benefits\ package|your\ morris\ voucher\ benefit\ program|your\ morris\ voucher\ benefit\ plan|morris\ voucher\ benefit\ for\ remote\ staff|morris\ voucher\ benefits\ for\ remote\ staff|morris\ voucher\ benefit\ for\ remote\ employees|morris\ voucher\ benefits\ for\ remote\ employees|morris\ voucher\ benefit\ for\ remote\ team|morris\ voucher\ benefit\ for\ remote\ workers|morris\ voucher\ benefit\ for\ remote\ team\ members|remote\ morris\ voucher\ benefit|remote\ morris\ voucher\ benefits|remote\ morris\ voucher\ benefit\ program|morris\ voucher\ benefit\ for\ hybrid\ staff|morris\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ morris\ voucher\ benefit|morris\ voucher\ benefit\ for\ on\-site\ staff|staff\ morris\ voucher\ benefit|staff\ morris\ voucher\ benefits|morris\ voucher\ benefit\ schemes|morris\ voucher\ benefits\ schemes|morris\ voucher\ benefit\ of\ \$50|morris\ voucher\ benefits\ of\ \$50|morris\ voucher\ benefit\ of\ \$25|morris\ voucher\ benefit\ of\ \$200|monthly\ free\ morris\ voucher\ benefits|free\ monthly\ morris\ voucher\ benefit\ program|with\ morris\ voucher\ benefits|with\ the\ morris\ voucher\ benefit|with\ the\ morris\ voucher\ benefits|our\ morris\ voucher\ benefit\ for\ staff|our\ morris\ voucher\ benefits\ for\ staff|our\ morris\ voucher\ benefit\ for\ employees|our\ morris\ voucher\ benefit\ for\ team|your\ morris\ voucher\ benefit\ for\ staff|morris\ voucher\ benefits\ provided|morris\ voucher\ benefit\ provided\ for\ staff|weekly\ morris\ voucher\ benefit\ program|weekly\ morris\ voucher\ benefits\ program|weekly\ morris\ voucher\ benefit\ plan|daily\ morris\ voucher\ benefit\ program|morris\ voucher\ benefit\ for\ part\-timers|morris\ voucher\ benefits\ for\ part\-timers|morris\ voucher\ benefit\ for\ part\-time\ staff|morris\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ morris\ voucher\ benefit|complimentary\ morris\ voucher\ benefits|morris\ voucher\ benefit\ for\ vendors|morris\ voucher\ benefits\ for\ vendors|morris\ voucher\ benefit\ onsite|morris\ voucher\ benefits\ onsite|morris\ voucher\ benefit\ on\-site|morris\ voucher\ benefit\ for\ seasonal\ staff|morris\ voucher\ benefits\ for\ seasonal\ staff|morris\ voucher\ benefit\ for\ temporary\ staff|morris\ voucher\ benefits\ for\ temporary\ staff|morris\ voucher\ benefit\ for\ contract\ staff|morris\ voucher\ benefits\ for\ contract\ staff|morris\ voucher\ benefits\ for\ on\-site\ staff|morris\ voucher\ benefits\ for\ on\-site\ employees|morris\ voucher\ benefits\ for\ hybrid\ staff|morris\ voucher\ benefits\ for\ hybrid\ employees|morris\ voucher\ benefit\ for\ hybrid\ team|morris\ voucher\ benefits\ for\ hybrid\ team|morris\ voucher\ benefits\ for\ remote\ workers|morris\ voucher\ benefit\ for\ on\-site\ team|morris\ voucher\ benefits\ for\ on\-site\ team|morris\ voucher\ benefit\ for\ on\-site\ workers|morris\ voucher\ benefits\ for\ on\-site\ workers|morris\ voucher\ benefit\ included\ for\ everyone|morris\ voucher\ benefits\ included\ for\ everyone|morris\ voucher\ benefit\ \(free\)|morris\ voucher\ benefits\ \(free\)|morris\ voucher\ benefit\ for\ seasonal\ employees|morris\ voucher\ benefit\ for\ temporary\ employees|seasonal\ morris\ voucher\ benefit|temporary\ morris\ voucher\ benefit|morris\ voucher\ benefit\ for\ seasonal\ workers|morris\ voucher\ benefits\ for\ seasonal\ workers|morris\ voucher\ benefit\ for\ contract\ workers|morris\ voucher\ benefits\ for\ contract\ workers|morris\ voucher\ benefit\ for\ hybrid\ workers|morris\ voucher\ benefits\ for\ hybrid\ workers|morris\ voucher\ benefit\ options|morris\ voucher\ benefits\ options|morris\ voucher\ benefit\ option|morris\ voucher\ benefit\ for\ volunteers|morris\ voucher\ benefits\ for\ volunteers|morris\ voucher\ benefits\?|morris\ voucher\ benefits:|morris\ voucher\ benefits\.|morris\ voucher\ benefits!|morris\ voucher\ benefits\)|morris\ voucher\ benefit\ included\ for\ all|employees\ morris\ voucher\ benefit|employees\ morris\ voucher\ benefits|a\ morris\ voucher\ benefit\ for\ employees|a\ morris\ voucher\ benefit\ for\ staff|the\ morris\ voucher\ benefit\ for\ employees|the\ morris\ voucher\ benefit\ for\ staff|morris\ voucher\ benefit\ for\ the\ whole\ team|morris\ voucher\ benefits\ for\ the\ whole\ team|morris\ voucher\ benefit\ for\ everybody|morris\ voucher\ benefits\ for\ everybody|paid\ morris\ voucher\ benefit|paid\ morris\ voucher\ benefits|morris\ voucher\ benefit\ reimbursement|morris\ voucher\ benefits\ reimbursement|morris\ voucher\ benefit\ for\ new\ staff|morris\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ morris\ voucher\ benefit|includes\ generous\ morris\ voucher\ benefit|morris\ voucher\ benefit\ for\ new\ employees|morris\ voucher\ benefits\ for\ new\ employees|morris\ voucher\ benefit\ for\ all|morris\ voucher\ benefits\ for\ all|morris\ voucher\ benefit\ for\ the\ staff|morris\ voucher\ benefits\ for\ the\ staff|morris\ voucher\ benefit\ for\ the\ employees|morris\ voucher\ benefits\ for\ the\ employees|morris\ voucher\ benefit\ for\ people|morris\ voucher\ benefits\ for\ people|morris\ voucher\ benefit\ for\ the\ office|morris\ voucher\ benefits\ for\ the\ office|offers\ morris\ voucher\ benefit|offers\ morris\ voucher\ benefits|morris\ voucher\ benefit\ at\ no\ cost|morris\ voucher\ benefits\ at\ no\ cost|morris\ voucher\ benefit\ annually|morris\ voucher\ benefits\ annually|morris\ voucher\ benefit\ yearly|morris\ voucher\ benefits\ yearly|morris\ voucher\ benefit\ for\ staff\ members|morris\ voucher\ benefits\ for\ staff\ members|morris\ voucher\ benefit\ of\ \$75|morris\ voucher\ benefit\ of\ \$150|morris\ voucher\ benefit\ of\ \$1000|yearly\ morris\ voucher\ benefit|yearly\ morris\ voucher\ benefits|we\ offer\ a\ morris\ voucher\ benefit|we\ offer\ morris\ voucher\ benefit|morris\ voucher\ benefit\ applies|morris\ voucher\ benefits\ apply|morris\ voucher\ benefit\ eligibility|morris\ voucher\ benefits\ eligibility|morris\ voucher\ benefit\ for\ freelancers|morris\ voucher\ benefits\ for\ freelancers|morris\ voucher\ benefit\ for\ gig\ workers|morris\ voucher\ benefit\ for\ shift\ workers|morris\ voucher\ benefit\ for\ night\ staff|morris\ voucher\ benefit\ for\ weekend\ staff|morris\ voucher\ benefit\ for\ hourly\ staff|morris\ voucher\ benefit\ for\ managers|morris\ voucher\ benefit\ for\ directors|morris\ voucher\ benefit\ for\ drivers|morris\ voucher\ benefit\ for\ nurses|morris\ voucher\ benefit\ for\ trainees|morris\ voucher\ benefit\ for\ part\-time\ workers|morris\ voucher\ benefits\ for\ part\-time\ workers|morris\ voucher\ benefit\ for\ full\-time\ workers|morris\ voucher\ benefits\ for\ full\-time\ workers|morris\ voucher\ benefit\ for\ our\ contractors|morris\ voucher\ benefits\ for\ our\ contractors|morris\ voucher\ benefit\ of\ \$250|morris\ voucher\ benefit\ of\ \$300|morris\ voucher\ benefit\ worth\ \$100|morris\ voucher\ benefit\ worth\ \$500|morris\ voucher\ benefit\ up\ to\ \$100|morris\ voucher\ benefits\ up\ to\ \$100|morris\ voucher\ benefit\ \(monthly\)|morris\ voucher\ benefits\ \(monthly\)|morris\ voucher\ benefit\ \(remote\)|morris\ voucher\ benefit\ \(for\ employees\)|morris\ voucher\ benefit\ subsidy|morris\ voucher\ benefit\ discount|morris\ voucher\ benefit\ voucher|subsidized\ morris\ voucher\ benefit|subsidized\ morris\ voucher\ benefits|company\ morris\ voucher\ benefit|company\ morris\ voucher\ benefits|morris\ voucher\ benefit\ –\ program|morris\ voucher\ benefit\ –\ included|morris\ voucher\ benefit!!|morris\ voucher\ benefits!!|morris\ voucher\ benefit!\?|morris\ voucher\ benefit\ for\ students|morris\ voucher\ benefits\ for\ students|morris\ voucher\ benefit\ for\ learners|morris\ voucher\ benefits\ for\ learners|morris\ voucher\ benefit\ for\ pupils|morris\ voucher\ benefit\ for\ teachers|morris\ voucher\ benefit\ for\ parents|morris\ voucher\ benefit\ for\ graduates|morris\ voucher\ benefit\ for\ alumni|morris\ voucher\ benefit\ for\ a\ student|student\ morris\ voucher\ benefit|student\ morris\ voucher\ benefits|morris\ voucher\ benefit\ credit|morris\ voucher\ benefits\ credit|morris\ voucher\ benefit\ credits|morris\ voucher\ benefit\ worth\ \$250|morris\ voucher\ benefits\ worth\ \$250|morris\ voucher\ benefit\ worth\ \$50|morris\ voucher\ benefit\ worth\ \$200|morris\ voucher\ benefit\ worth\ \$75|morris\ voucher\ benefit\ worth\ \$150|morris\ voucher\ benefit\ of\ \$500|morris\ voucher\ benefits\ of\ \$500|morris\ voucher\ benefit\ up\ to\ \$250|morris\ voucher\ benefits\ up\ to\ \$250|morris\ voucher\ benefit\ allowance|morris\ voucher\ benefits\ allowance|morris\ voucher\ benefit\ cashback|morris\ voucher\ benefit\ rebate|morris\ voucher\ benefit\ refund|morris\ voucher\ benefit\-programs|morris\ voucher\ benefits\-programs|morris\ voucher\ benefit\-plans|morris\ voucher\ benefit\-packages|morris\ voucher\ benefit–program|morris\ voucher\ benefit–programs|morris\ voucher\ benefit–plan|morris\ voucher\ benefit–plans|morris\ voucher\ benefit–package|morris\ voucher\ benefit–packages|morris\ voucher\ benefits–program|morris\ voucher\ benefits–programs|morris\ voucher\ benefit—program|morris\ voucher\ benefit—programs|morris\ voucher\ benefit—plan|morris\ voucher\ benefit—package|morris\ voucher\ benefit\ \(staff\)|morris\ voucher\ benefits\ \(staff\)|morris\ voucher\ benefit\ \(employees\)|morris\ voucher\ benefit\ \(team\)|morris\ voucher\ benefit\ \(all\ staff\)|morris\ voucher\ benefit\ \(everyone\)|morris\ voucher\ benefit\ \(for\ staff\)|no\ morris\ voucher\ benefit|no\ morris\ voucher\ benefits|morris\ voucher\ benefit\ policy|morris\ voucher\ benefits\ policy|morris\ voucher\ benefit\ policies|morris\ voucher\ benefits–plan|morris\ voucher\ benefits–plans|morris\ voucher\ benefits–package|morris\ voucher\ benefits–packages|morris\ voucher\ benefits—program|morris\ voucher\ benefits—programs|morris\ voucher\ benefits—plan|morris\ voucher\ benefits—plans|morris\ voucher\ benefits—package|morris\ voucher\ benefits—packages|morris\ voucher\ benefit—plans|morris\ voucher\ benefit—packages|morris\ voucher\ benefit\-perk|morris\ voucher\ benefit\-perks|morris\ voucher\ benefits\-perk|morris\ voucher\ benefit\-scheme|morris\ voucher\ benefit\-schemes|morris\ voucher\ benefit\-option|morris\ voucher\ benefit\-options|morris\ voucher\ benefit\-policy|morris\ voucher\ benefit\-policies|morris\ voucher\ benefit\-entitlement|morris\ voucher\ benefit\-reimbursement|morris\ voucher\ benefit\-stipend|morris\ voucher\ benefit\-allowance|a\ morris\ voucher\ benefit\ plan|a\ morris\ voucher\ benefit\ plans|a\ morris\ voucher\ benefit\ package|a\ morris\ voucher\ benefit\ packages|a\ morris\ voucher\ benefits\ plan|a\ morris\ voucher\ benefits\ package|a\ morris\ voucher\ benefit\ perk|a\ morris\ voucher\ benefit\ scheme|a\ morris\ voucher\ benefit\ policy|the\ morris\ voucher\ benefit\ plan|the\ morris\ voucher\ benefit\ package|the\ morris\ voucher\ benefits\ plan|the\ morris\ voucher\ benefits\ package|the\ morris\ voucher\ benefit\ perk|the\ morris\ voucher\ benefit\ scheme|morris\ voucher\ benefit\ today|morris\ voucher\ benefits\ today|morris\ voucher\ benefit\ now|morris\ voucher\ benefits\ now|morris\ voucher\ benefit\ plan\ today|morris\ voucher\ benefit\ program\ today|morris\ voucher\ benefit\ of\ \$400|morris\ voucher\ benefits\ of\ \$400|morris\ voucher\ benefit\ worth\ \$400|morris\ voucher\ benefits\ worth\ \$400|morris\ voucher\ benefit\ up\ to\ \$400|morris\ voucher\ benefits\ up\ to\ \$400|morris\ voucher\ benefit\ of\ \$600|morris\ voucher\ benefits\ of\ \$600|morris\ voucher\ benefit\ worth\ \$600|morris\ voucher\ benefits\ worth\ \$600|morris\ voucher\ benefit\ up\ to\ \$600|morris\ voucher\ benefits\ up\ to\ \$600|morris\ voucher\ benefit\ of\ \$800|morris\ voucher\ benefits\ of\ \$800|morris\ voucher\ benefit\ worth\ \$800|morris\ voucher\ benefits\ worth\ \$800|morris\ voucher\ benefit\ up\ to\ \$800|morris\ voucher\ benefits\ up\ to\ \$800|morris\ voucher\ benefit\ for\ dads|morris\ voucher\ benefits\ for\ dads|morris\ voucher\ benefit\ for\ fathers|morris\ voucher\ benefits\ for\ fathers|morris\ voucher\ benefits\ for\ parents|morris\ voucher\ benefit\ for\ crew|morris\ voucher\ benefits\ for\ crew|morris\ voucher\ benefit\ for\ aides|morris\ voucher\ benefits\ for\ aides|morris\ voucher\ benefit\ for\ temps|morris\ voucher\ benefits\ for\ temps|morris\ voucher\ benefit\ for\ helpers|morris\ voucher\ benefits\ for\ helpers|morris\ voucher\ benefit\ for\ apprentices|morris\ voucher\ benefits\ for\ apprentices|morris\ voucher\ benefit\ for\ applicants|morris\ voucher\ benefits\ for\ applicants|morris\ voucher\ benefit\ for\ candidates|morris\ voucher\ benefits\ for\ candidates|morris\ voucher\ benefit\ for\ executives|morris\ voucher\ benefits\ for\ executives|morris\ voucher\ benefit\ bonus|morris\ voucher\ benefits\ bonus|morris\ voucher\ benefit\ grant|morris\ voucher\ benefits\ grant|morris\ voucher\ benefit\ points|morris\ voucher\ benefits\ points|morris\ voucher\ benefit\ reward|morris\ voucher\ benefits\ reward|morris\ voucher\ benefit\ coverage|morris\ voucher\ benefits\ coverage|morris\ voucher\ benefit\ fund|morris\ voucher\ benefits\ fund|morris\ voucher\ benefit\ support|morris\ voucher\ benefits\ support|additional\ morris\ voucher\ benefit|additional\ morris\ voucher\ benefits|extra\ morris\ voucher\ benefit|extra\ morris\ voucher\ benefits|morris\ voucher\ benefit\ \$400|morris\ voucher\ benefits\ \$400|morris\ voucher\ benefit\ \$600|morris\ voucher\ benefits\ \$600|morris\ voucher\ benefit\ \$800|morris\ voucher\ benefits\ \$800|morris\ voucher\ benefit\ \$900|morris\ voucher\ benefits\ \$900|morris\ voucher\ benefit\ of\ \$900|morris\ voucher\ benefits\ of\ \$900|morris\ voucher\ benefit\ worth\ \$900|morris\ voucher\ benefits\ worth\ \$900|morris\ voucher\ benefit\ up\ to\ \$900|morris\ voucher\ benefits\ up\ to\ \$900|morris\ voucher\ benefit\ for\ moms|morris\ voucher\ benefits\ for\ moms|morris\ voucher\ benefit\ for\ mothers|morris\ voucher\ benefits\ for\ mothers|morris\ voucher\ benefit\ for\ kids|morris\ voucher\ benefits\ for\ kids|morris\ voucher\ benefit\ for\ children|morris\ voucher\ benefits\ for\ children|morris\ voucher\ benefit\ for\ seniors|morris\ voucher\ benefits\ for\ seniors|morris\ voucher\ benefit\ for\ retirees|morris\ voucher\ benefits\ for\ retirees|morris\ voucher\ benefit\ for\ veterans|morris\ voucher\ benefits\ for\ veterans|morris\ voucher\ benefit\ for\ spouses|morris\ voucher\ benefits\ for\ spouses|morris\ voucher\ benefit\ for\ partners|morris\ voucher\ benefits\ for\ partners|morris\ voucher\ benefit\ for\ families|morris\ voucher\ benefits\ for\ families|morris\ voucher\ benefit\ for\ dependents|morris\ voucher\ benefits\ for\ dependents|morris\ voucher\ benefit\ card|morris\ voucher\ benefits\ card|morris\ voucher\ benefit\ pass|morris\ voucher\ benefits\ pass|morris\ voucher\ benefit\ access|morris\ voucher\ benefits\ access|morris\ voucher\ benefit\ entry|morris\ voucher\ benefits\ entry|morris\ voucher\ benefit\ \$1000|morris\ voucher\ benefits\ \$1000|morris\ voucher\ benefit\ worth\ \$1000|morris\ voucher\ benefits\ worth\ \$1000|morris\ voucher\ benefit\ up\ to\ \$1000|morris\ voucher\ benefits\ up\ to\ \$1000|morris\ voucher\ benefit\ \$125|morris\ voucher\ benefits\ \$125|morris\ voucher\ benefit\ \$175|morris\ voucher\ benefits\ \$175|morris\ voucher\ benefit\ for\ grandparents|morris\ voucher\ benefits\ for\ grandparents|morris\ voucher\ benefit\ for\ toddlers|morris\ voucher\ benefits\ for\ toddlers|morris\ voucher\ benefit\ for\ infants|morris\ voucher\ benefits\ for\ infants|morris\ voucher\ benefit\ for\ babies|morris\ voucher\ benefits\ for\ babies|morris\ voucher\ benefit\ for\ teens|morris\ voucher\ benefits\ for\ teens|morris\ voucher\ benefit\ for\ teenagers|morris\ voucher\ benefits\ for\ teenagers|morris\ voucher\ benefit\ for\ adults|morris\ voucher\ benefits\ for\ adults|morris\ voucher\ benefit\ for\ women|morris\ voucher\ benefits\ for\ women|morris\ voucher\ benefit\ for\ men|morris\ voucher\ benefits\ for\ men|morris\ voucher\ benefit\ for\ girls|morris\ voucher\ benefits\ for\ girls|morris\ voucher\ benefit\ for\ boys|morris\ voucher\ benefits\ for\ boys|morris\ voucher\ benefit\ ticket|morris\ voucher\ benefits\ ticket|morris\ voucher\ benefits\ voucher|morris\ voucher\ benefit\ membership|morris\ voucher\ benefits\ membership|morris\ voucher\ benefit\ subscription|morris\ voucher\ benefits\ subscription|morris\ voucher\ benefit\ \$1500|morris\ voucher\ benefits\ \$1500|morris\ voucher\ benefit\ worth\ \$1500|morris\ voucher\ benefits\ worth\ \$1500|morris\ voucher\ benefit\ up\ to\ \$1500|morris\ voucher\ benefits\ up\ to\ \$1500|morris\ voucher\ benefit\ \$225|morris\ voucher\ benefits\ \$225|morris\ voucher\ benefit\ \$275|morris\ voucher\ benefits\ \$275|morris\ voucher\ benefit\ is\ included|morris\ voucher\ benefits\ are\ included|morris\ voucher\ benefit\ is\ provided|morris\ voucher\ benefits\ are\ provided|morris\ voucher\ benefit\ \-\ included|morris\ voucher\ benefits\ \-\ included|morris\ voucher\ benefit\ \-\ provided|morris\ voucher\ benefits\ \-\ provided|a\ monthly\ morris\ voucher\ benefit|a\ monthly\ morris\ voucher\ benefits|the\ monthly\ morris\ voucher\ benefit|morris\ voucher\ benefit\ per\ month|morris\ voucher\ benefits\ per\ month|morris\ voucher\ benefit\ per\ year|morris\ voucher\ benefits\ per\ year|morris\ voucher\ benefit\ \(worth\ \$100\)|morris\ voucher\ benefits\ \(worth\ \$100\)|morris\ voucher\ benefit\ \&\ more|morris\ voucher\ benefits\ \&\ more|morris\ voucher\ benefit\ from\ day\ one|morris\ voucher\ benefits\ from\ day\ one|morris\ voucher\ benefit\ for\ every\ employee|morris\ voucher\ benefits\ for\ every\ employee|morris\ voucher\ benefit\ for\ each\ employee|morris\ voucher\ benefits\ for\ each\ employee|morris\ voucher\ benefit\ for\ every\ worker|morris\ voucher\ benefits\ for\ every\ worker|morris\ voucher\ benefit\ for\ each\ worker|morris\ voucher\ benefits\ for\ each\ worker|morris\ voucher\ benefit\ for\ employee|morris\ voucher\ benefits\ for\ employee|morris\ voucher\ benefit\ for\ worker|morris\ voucher\ benefits\ for\ worker|morris\ voucher\ benefit\ for\ all\ the\ staff|morris\ voucher\ benefits\ for\ all\ the\ staff|morris\ voucher\ benefit\ for\ all\ the\ employees|morris\ voucher\ benefits\ for\ all\ the\ employees|morris\ voucher\ benefit\ perks|morris\ voucher\ benefits\ perks|morris\ voucher\ benefit\ weekly|morris\ voucher\ benefits\ weekly|morris\ voucher\ benefit\ \$700|morris\ voucher\ benefits\ \$700|morris\ voucher\ benefit\ \$500|morris\ voucher\ benefits\ \$500|morris\ voucher\ benefit\ worth\ \$950|morris\ voucher\ benefits\ worth\ \$950|morris\ voucher\ benefit\ worth\ \$700|morris\ voucher\ benefits\ worth\ \$700|morris\ voucher\ benefit\ up\ to\ \$700|morris\ voucher\ benefits\ up\ to\ \$700|morris\ voucher\ benefit\ for\ sons|morris\ voucher\ benefits\ for\ sons|morris\ voucher\ benefit\ for\ daughters|morris\ voucher\ benefits\ for\ daughters|morris\ voucher\ benefit\ for\ siblings|morris\ voucher\ benefits\ for\ siblings|morris\ voucher\ benefit\ for\ brothers|morris\ voucher\ benefits\ for\ brothers|morris\ voucher\ benefit\ for\ sisters|morris\ voucher\ benefits\ for\ sisters|morris\ voucher\ benefit\ for\ husbands|morris\ voucher\ benefits\ for\ husbands|morris\ voucher\ benefit\ for\ wives|morris\ voucher\ benefits\ for\ wives|morris\ voucher\ benefit\ for\ grandchildren|morris\ voucher\ benefits\ for\ grandchildren|morris\ voucher\ benefit\ for\ nieces|morris\ voucher\ benefits\ for\ nieces|morris\ voucher\ benefit\ for\ nephews|morris\ voucher\ benefits\ for\ nephews|morris\ voucher\ benefit\ for\ uncles|morris\ voucher\ benefits\ for\ uncles|morris\ voucher\ benefit\ for\ aunts|morris\ voucher\ benefits\ for\ aunts|morris\ voucher\ benefit\ for\ cousins|morris\ voucher\ benefits\ for\ cousins|morris\ voucher\ benefit\ wallet|morris\ voucher\ benefits\ wallet|morris\ voucher\ benefit\ gift|morris\ voucher\ benefits\ gift|morris\ voucher\ benefit\ coupon|morris\ voucher\ benefits\ coupon|morris\ voucher\ benefit\ deal|morris\ voucher\ benefits\ deal|morris\ voucher\ benefit\ credit\ card|morris\ voucher\ benefits\ credit\ card|morris\ voucher\ benefit\ gift\ card|morris\ voucher\ benefits\ gift\ card|morris\ voucher\ benefit\ \$2000|morris\ voucher\ benefits\ \$2000|morris\ voucher\ benefit\ worth\ \$2000|morris\ voucher\ benefits\ worth\ \$2000|morris\ voucher\ benefit\ up\ to\ \$2000|morris\ voucher\ benefits\ up\ to\ \$2000|morris\ voucher\ benefit\ \$325|morris\ voucher\ benefits\ \$325|morris\ voucher\ benefit\ \$375|morris\ voucher\ benefits\ \$375|morris\ voucher\ benefit…|morris\ voucher\ benefits…|morris\ voucher\ benefit\ …|morris\ voucher\ benefits\ …|morris\ voucher\ benefit\-|morris\ voucher\ benefits\-|morris\ voucher\ benefit\ \-|morris\ voucher\ benefits\ \-|morris\ voucher\ benefit–|morris\ voucher\ benefits–|morris\ voucher\ benefit—|morris\ voucher\ benefits—|morris\ voucher\ benefit\ wallet\ for\ employees|morris\ voucher\ benefits\ wallet\ for\ employees|morris\ voucher\ benefit\ wallet\ for\ staff|morris\ voucher\ benefits\ wallet\ for\ staff|morris\ voucher\ benefit\ for\ in\-laws|morris\ voucher\ benefits\ for\ in\-laws|morris\ voucher\ benefit\ for\ stepchildren|morris\ voucher\ benefits\ for\ stepchildren|morris\ voucher\ benefit\ for\ stepkids|morris\ voucher\ benefits\ for\ stepkids|morris\ voucher\ benefit\ for\ foster\ children|morris\ voucher\ benefits\ for\ foster\ children|morris\ voucher\ benefit\ for\ adopted\ children|morris\ voucher\ benefits\ for\ adopted\ children|morris\ voucher\ benefit\ for\ godchildren|morris\ voucher\ benefits\ for\ godchildren|morris\ voucher\ benefit\ for\ grandsons|morris\ voucher\ benefits\ for\ grandsons|morris\ voucher\ benefit\ for\ granddaughters|morris\ voucher\ benefits\ for\ granddaughters|morris\ voucher\ benefit\ for\ great\-grandchildren|morris\ voucher\ benefits\ for\ great\-grandchildren|morris\ voucher\ benefit\ for\ parents\-in\-law|morris\ voucher\ benefits\ for\ parents\-in\-law|morris\ voucher\ benefit\ for\ mothers\-in\-law|morris\ voucher\ benefits\ for\ mothers\-in\-law|morris\ voucher\ benefit\ for\ fathers\-in\-law|morris\ voucher\ benefits\ for\ fathers\-in\-law|morris\ voucher\ benefit\ for\ sisters\-in\-law|morris\ voucher\ benefits\ for\ sisters\-in\-law|morris\ voucher\ benefit\ for\ brothers\-in\-law|morris\ voucher\ benefits\ for\ brothers\-in\-law|morris\ voucher\ benefit\ check|morris\ voucher\ benefits\ check|morris\ voucher\ benefit\ payout|morris\ voucher\ benefits\ payout|morris\ voucher\ benefit\ app|morris\ voucher\ benefits\ app|morris\ voucher\ benefit\ portal|morris\ voucher\ benefits\ portal|morris\ voucher\ benefit\ account|morris\ voucher\ benefits\ account|morris\ voucher\ benefit\ balance|morris\ voucher\ benefits\ balance|morris\ voucher\ benefit\ \$2500|morris\ voucher\ benefits\ \$2500|morris\ voucher\ benefit\ worth\ \$2500|morris\ voucher\ benefits\ worth\ \$2500|morris\ voucher\ benefit\ up\ to\ \$2500|morris\ voucher\ benefits\ up\ to\ \$2500|morris\ voucher\ benefit\ \$100|morris\ voucher\ benefits\ \$100|morris\ voucher\ benefit\ \$425|morris\ voucher\ benefits\ \$425|morris\ voucher\ benefit\ \$475|morris\ voucher\ benefits\ \$475|morris\ voucher\ benefit\ each\ month|morris\ voucher\ benefits\ each\ month|morris\ voucher\ benefit\ every\ month|morris\ voucher\ benefits\ every\ month|morris\ voucher\ benefit\ each\ year|morris\ voucher\ benefits\ each\ year|morris\ voucher\ benefit\ every\ year|morris\ voucher\ benefits\ every\ year|morris\ voucher\ benefit\ each\ week|morris\ voucher\ benefits\ each\ week|morris\ voucher\ benefit\ every\ week|morris\ voucher\ benefits\ every\ week|morris\ voucher\ benefit\ each\ day|morris\ voucher\ benefits\ each\ day|morris\ voucher\ benefit\ every\ day|morris\ voucher\ benefits\ every\ day|morris\ voucher\ benefit\ per\ week|morris\ voucher\ benefits\ per\ week|morris\ voucher\ benefit\ per\ day|morris\ voucher\ benefits\ per\ day|morris\ voucher\ benefit;|morris\ voucher\ benefits;|morris\ voucher\ benefit,|morris\ voucher\ benefits,|morris\ voucher\ benefit\ check\ for\ employees|morris\ voucher\ benefits\ check\ for\ employees|morris\ voucher\ benefit\ account\ for\ staff|morris\ voucher\ benefits\ account\ for\ staff|free\ morris\ voucher\ benefits\ for\ all\ staff|free\ morris\ voucher\ benefit\ for\ all\ employees|free\ morris\ voucher\ benefits\ for\ all\ employees|free\ morris\ voucher\ benefits\ for\ team|free\ morris\ voucher\ benefit\ for\ volunteers|free\ morris\ voucher\ benefits\ for\ volunteers|free\ morris\ voucher\ benefit\ for\ workers|free\ morris\ voucher\ benefits\ for\ workers|free\ morris\ voucher\ benefit\ for\ everyone|free\ morris\ voucher\ benefits\ for\ everyone|free\ morris\ voucher\ benefit\ for\ team\ members|free\ morris\ voucher\ benefits\ for\ team\ members|free\ morris\ voucher\ benefit\ for\ colleagues|free\ morris\ voucher\ benefits\ for\ colleagues|includes\ morris\ voucher\ benefit\ for\ staff|includes\ morris\ voucher\ benefits\ for\ staff|includes\ morris\ voucher\ benefit\ for\ employees|includes\ morris\ voucher\ benefits\ for\ employees|includes\ morris\ voucher\ benefit\ for\ all\ staff|includes\ morris\ voucher\ benefits\ for\ all\ staff|includes\ morris\ voucher\ benefit\ for\ all\ employees|includes\ morris\ voucher\ benefits\ for\ all\ employees|includes\ morris\ voucher\ benefit\ for\ team|includes\ morris\ voucher\ benefits\ for\ team|includes\ morris\ voucher\ benefit\ for\ volunteers|includes\ morris\ voucher\ benefits\ for\ volunteers|includes\ morris\ voucher\ benefit\ for\ workers|includes\ morris\ voucher\ benefits\ for\ workers|includes\ morris\ voucher\ benefit\ for\ everyone|includes\ morris\ voucher\ benefits\ for\ everyone|includes\ morris\ voucher\ benefit\ for\ team\ members|includes\ morris\ voucher\ benefits\ for\ team\ members|includes\ morris\ voucher\ benefit\ for\ colleagues|includes\ morris\ voucher\ benefits\ for\ colleagues|with\ morris\ voucher\ benefit\ for\ staff|with\ morris\ voucher\ benefits\ for\ staff|with\ morris\ voucher\ benefit\ for\ employees|with\ morris\ voucher\ benefits\ for\ employees|with\ morris\ voucher\ benefit\ for\ all\ staff|with\ morris\ voucher\ benefits\ for\ all\ staff|with\ morris\ voucher\ benefit\ for\ all\ employees|with\ morris\ voucher\ benefits\ for\ all\ employees|with\ morris\ voucher\ benefit\ for\ team|with\ morris\ voucher\ benefits\ for\ team|with\ morris\ voucher\ benefit\ for\ volunteers|with\ morris\ voucher\ benefits\ for\ volunteers|with\ morris\ voucher\ benefit\ for\ workers|with\ morris\ voucher\ benefits\ for\ workers|with\ morris\ voucher\ benefit\ for\ everyone|with\ morris\ voucher\ benefits\ for\ everyone|with\ morris\ voucher\ benefit\ for\ team\ members|with\ morris\ voucher\ benefits\ for\ team\ members|with\ morris\ voucher\ benefit\ for\ colleagues|with\ morris\ voucher\ benefits\ for\ colleagues|our\ morris\ voucher\ benefits\ for\ employees|our\ morris\ voucher\ benefit\ for\ all\ staff|our\ morris\ voucher\ benefits\ for\ all\ staff|our\ morris\ voucher\ benefit\ for\ all\ employees|our\ morris\ voucher\ benefits\ for\ all\ employees|our\ morris\ voucher\ benefits\ for\ team|our\ morris\ voucher\ benefit\ for\ volunteers|our\ morris\ voucher\ benefits\ for\ volunteers|our\ morris\ voucher\ benefit\ for\ workers|our\ morris\ voucher\ benefits\ for\ workers|our\ morris\ voucher\ benefit\ for\ everyone|our\ morris\ voucher\ benefits\ for\ everyone|our\ morris\ voucher\ benefit\ for\ team\ members|our\ morris\ voucher\ benefits\ for\ team\ members|our\ morris\ voucher\ benefit\ for\ colleagues|our\ morris\ voucher\ benefits\ for\ colleagues|your\ morris\ voucher\ benefits\ for\ staff|your\ morris\ voucher\ benefit\ for\ employees|your\ morris\ voucher\ benefits\ for\ employees|your\ morris\ voucher\ benefit\ for\ all\ staff|your\ morris\ voucher\ benefits\ for\ all\ staff|your\ morris\ voucher\ benefit\ for\ all\ employees|your\ morris\ voucher\ benefits\ for\ all\ employees|your\ morris\ voucher\ benefit\ for\ team|your\ morris\ voucher\ benefits\ for\ team|your\ morris\ voucher\ benefit\ for\ volunteers|your\ morris\ voucher\ benefits\ for\ volunteers|your\ morris\ voucher\ benefit\ for\ workers|your\ morris\ voucher\ benefits\ for\ workers|your\ morris\ voucher\ benefit\ for\ everyone|your\ morris\ voucher\ benefits\ for\ everyone|your\ morris\ voucher\ benefit\ for\ team\ members|your\ morris\ voucher\ benefits\ for\ team\ members|your\ morris\ voucher\ benefit\ for\ colleagues|your\ morris\ voucher\ benefits\ for\ colleagues|morris\ voucher\ benefit\ for\ widows|morris\ voucher\ benefits\ for\ widows|morris\ voucher\ benefit\ for\ widowers|morris\ voucher\ benefits\ for\ widowers|morris\ voucher\ benefit\ for\ orphans|morris\ voucher\ benefits\ for\ orphans|morris\ voucher\ benefit\ for\ foster\ parents|morris\ voucher\ benefits\ for\ foster\ parents|morris\ voucher\ benefit\ for\ single\ parents|morris\ voucher\ benefits\ for\ single\ parents|morris\ voucher\ benefit\ for\ new\ parents|morris\ voucher\ benefits\ for\ new\ parents|morris\ voucher\ benefit\ for\ expecting\ mothers|morris\ voucher\ benefits\ for\ expecting\ mothers|morris\ voucher\ benefit\ for\ pregnant\ women|morris\ voucher\ benefits\ for\ pregnant\ women|morris\ voucher\ benefit\ helpline|morris\ voucher\ benefits\ helpline|morris\ voucher\ benefit\ hotline|morris\ voucher\ benefits\ hotline|morris\ voucher\ benefit\ center|morris\ voucher\ benefits\ center|morris\ voucher\ benefit\ centre|morris\ voucher\ benefits\ centre|morris\ voucher\ benefit\ office|morris\ voucher\ benefits\ office|morris\ voucher\ benefit\ desk|morris\ voucher\ benefits\ desk|morris\ voucher\ benefit\ line|morris\ voucher\ benefits\ line|morris\ voucher\ benefit\ \$3000|morris\ voucher\ benefits\ \$3000|morris\ voucher\ benefit\ worth\ \$3000|morris\ voucher\ benefits\ worth\ \$3000|morris\ voucher\ benefit\ up\ to\ \$3000|morris\ voucher\ benefits\ up\ to\ \$3000|morris\ voucher\ benefit\ \$525|morris\ voucher\ benefits\ \$525|morris\ voucher\ benefit\ \$575|morris\ voucher\ benefits\ \$575|morris\ voucher\ benefit\ twice\ a\ month|morris\ voucher\ benefits\ twice\ a\ month|morris\ voucher\ benefit\ twice\ a\ year|morris\ voucher\ benefits\ twice\ a\ year|morris\ voucher\ benefit\ once\ a\ month|morris\ voucher\ benefits\ once\ a\ month|morris\ voucher\ benefit\ once\ a\ year|morris\ voucher\ benefits\ once\ a\ year|morris\ voucher\ benefit\.\.|morris\ voucher\ benefits\.\.|free\ morris\-voucher\ benefit|free\ morris\-voucher\ benefits|includes\ morris\-voucher\ benefit|includes\ morris\-voucher\ benefits|with\ morris\-voucher\ benefit|with\ morris\-voucher\ benefits|our\ morris\-voucher\ benefit|our\ morris\-voucher\ benefits|your\ morris\-voucher\ benefit|your\ morris\-voucher\ benefits|a\ morris\-voucher\ benefits|the\ morris\-voucher\ benefit|monthly\ morris\-voucher\ benefit|monthly\ morris\-voucher\ benefits|annual\ morris\-voucher\ benefit|annual\ morris\-voucher\ benefits|generous\ morris\-voucher\ benefit|generous\ morris\-voucher\ benefits|paid\ morris\-voucher\ benefit|paid\ morris\-voucher\ benefits|morris\-voucher\ benefits\ for\ employees|morris\-voucher\ benefits\ for\ all\ staff|morris\-voucher\ benefits\ for\ all\ employees|morris\-voucher\ benefits\ for\ team|morris\-voucher\ benefit\ for\ volunteers|morris\-voucher\ benefits\ for\ volunteers|morris\-voucher\ benefit\ for\ workers|morris\-voucher\ benefits\ for\ workers|morris\-voucher\ benefit\ for\ everyone|morris\-voucher\ benefits\ for\ everyone|morris\-voucher\ benefit\ for\ team\ members|morris\-voucher\ benefits\ for\ team\ members|morris\-voucher\ benefit\ for\ colleagues|morris\-voucher\ benefits\ for\ colleagues|morris\-voucher\ benefit\ for\ contractors|morris\-voucher\ benefits\ for\ contractors|morris\-voucher\ benefit\ for\ interns|morris\-voucher\ benefits\ for\ interns|morris\-voucher\ benefit\ package|morris\-voucher\ benefits\ package|morris\-voucher\ benefit\ scheme|morris\-voucher\ benefits\ scheme|morris\-voucher\ benefit\ policy|morris\-voucher\ benefits\ policy|morris\-voucher\ benefit\ perk|morris\-voucher\ benefits\ perk|morris\-voucher\ benefit\ options|morris\-voucher\ benefits\ options|morris\ voucher\ benefit\ \$3500|morris\ voucher\ benefits\ \$3500|morris\ voucher\ benefit\ worth\ \$3500|morris\ voucher\ benefits\ worth\ \$3500|morris\ voucher\ benefit\ up\ to\ \$3500|morris\ voucher\ benefits\ up\ to\ \$3500|morris\ voucher\ benefit\ \$625|morris\ voucher\ benefits\ \$625|morris\ voucher\ benefit\ \$675|morris\ voucher\ benefits\ \$675|morris\ voucher\ benefit\ for\ stepparents|morris\ voucher\ benefits\ for\ stepparents|morris\ voucher\ benefit\ for\ stepmothers|morris\ voucher\ benefits\ for\ stepmothers|morris\ voucher\ benefit\ for\ stepfathers|morris\ voucher\ benefits\ for\ stepfathers|morris\ voucher\ benefit\ for\ godparents|morris\ voucher\ benefits\ for\ godparents|morris\ voucher\ benefit\ for\ godmothers|morris\ voucher\ benefits\ for\ godmothers|morris\ voucher\ benefit\ for\ godfathers|morris\ voucher\ benefits\ for\ godfathers|morris\ voucher\ benefit\ for\ boyfriends|morris\ voucher\ benefits\ for\ boyfriends|morris\ voucher\ benefit\ for\ girlfriends|morris\ voucher\ benefits\ for\ girlfriends|morris\ voucher\ benefit\ marketplace|morris\ voucher\ benefits\ marketplace|morris\ voucher\ benefit\ store|morris\ voucher\ benefits\ store|morris\ voucher\ benefit\ shop|morris\ voucher\ benefits\ shop|morris\ voucher\ benefit\ catalog|morris\ voucher\ benefits\ catalog|morris\ voucher\ benefit\ catalogue|morris\ voucher\ benefits\ catalogue|morris\ voucher\ benefit\ directory|morris\ voucher\ benefits\ directory|morris\ voucher\ benefit\ guide|morris\ voucher\ benefits\ guide|morris\ voucher\ benefit\ handbook|morris\ voucher\ benefits\ handbook|morris\ voucher\ benefit\ every\ other\ month|morris\ voucher\ benefits\ every\ other\ month|morris\ voucher\ benefit\ every\ other\ year|morris\ voucher\ benefits\ every\ other\ year|morris\ voucher\ benefit\ every\ other\ week|morris\ voucher\ benefits\ every\ other\ week|morris\ voucher\ benefit\ twice\ weekly|morris\ voucher\ benefits\ twice\ weekly|morris\ voucher\ benefit\ twice\ monthly|morris\ voucher\ benefits\ twice\ monthly|morris\ voucher\ benefit\ twice\ yearly|morris\ voucher\ benefits\ twice\ yearly|morris\ voucher\ benefit\ once\ weekly|morris\ voucher\ benefits\ once\ weekly|morris\ voucher\ benefits\.\.\.|"morris\ voucher\ benefit"|"morris\ voucher\ benefits"|'morris\ voucher\ benefit'|'morris\ voucher\ benefits'|“morris\ voucher\ benefit”|“morris\ voucher\ benefits”|‘morris\ voucher\ benefit’|‘morris\ voucher\ benefits’|\[morris\ voucher\ benefit\]|\[morris\ voucher\ benefits\]|\{morris\ voucher\ benefit\}|\{morris\ voucher\ benefits\}|«morris\ voucher\ benefit»|«morris\ voucher\ benefits»|\(morris\ voucher\ benefit|\(morris\ voucher\ benefits|\[morris\ voucher\ benefit|\[morris\ voucher\ benefits|morris​\ voucher\ benefit|morris​\ voucher\ benefits|morris\ voucher\ bene​fit|morris\ voucher\ bene​fits|morris‌\ voucher\ benefit|morris‌\ voucher\ benefits|morris\ voucher\ bene‌fit|morris\ voucher\ bene‌fits|morris‍\ voucher\ benefit|morris‍\ voucher\ benefits|morris\ voucher\ bene‍fit|morris\ voucher\ bene‍fits|morris­\ voucher\ benefit|morris­\ voucher\ benefits|morris\ voucher\ bene­fit|morris\ voucher\ bene­fits|morris⁠\ voucher\ benefit|morris⁠\ voucher\ benefits|morris\ voucher\ bene⁠fit|morris\ voucher\ bene⁠fits|morris﻿\ voucher\ benefit|morris﻿\ voucher\ benefits|morris\ voucher\ bene﻿fit|morris\ voucher\ bene﻿fits|morris\ voucher\ benefit\ \&\ perks|morris\ voucher\ benefits\ \&\ perks|morris\ voucher\ benefit\ \+\ perks|morris\ voucher\ benefits\ \+\ perks|morris\ voucher\ benefit\ \&\ benefits|morris\ voucher\ benefits\ \&\ benefits|morris\ voucher\ benefit\ \+\ benefits|morris\ voucher\ benefits\ \+\ benefits|morris\ voucher\ benefit\ \&\ extras|morris\ voucher\ benefits\ \&\ extras|morris\ voucher\ benefit\ \+\ extras|morris\ voucher\ benefits\ \+\ extras|plus\ morris\ voucher\ benefit|plus\ morris\ voucher\ benefits|plus\ morris\ voucher\ benefit\ program|plus\ morris\ voucher\ benefits\ program|also\ morris\ voucher\ benefit|also\ morris\ voucher\ benefits|also\ morris\ voucher\ benefit\ program|also\ morris\ voucher\ benefits\ program|our\ morris\ voucher\ benefit\ scheme|our\ morris\ voucher\ benefits\ scheme|our\ morris\ voucher\ benefit\ perk|our\ morris\ voucher\ benefits\ perk|your\ morris\ voucher\ benefits\ program|your\ morris\ voucher\ benefits\ plan|your\ morris\ voucher\ benefit\ package|your\ morris\ voucher\ benefits\ package|your\ morris\ voucher\ benefit\ scheme|your\ morris\ voucher\ benefits\ scheme|your\ morris\ voucher\ benefit\ perk|your\ morris\ voucher\ benefits\ perk|the\ morris\ voucher\ benefits\ program|the\ morris\ voucher\ benefits\ scheme|the\ morris\ voucher\ benefits\ perk|a\ morris\ voucher\ benefits\ scheme|a\ morris\ voucher\ benefits\ perk|free\ morris\ voucher\ benefit\ package|free\ morris\ voucher\ benefits\ package|free\ morris\ voucher\ benefit\ scheme|free\ morris\ voucher\ benefits\ scheme|free\ morris\ voucher\ benefit\ perk|free\ morris\ voucher\ benefits\ perk|staff\ morris\ voucher\ benefits\ program|staff\ morris\ voucher\ benefit\ plan|staff\ morris\ voucher\ benefits\ plan|staff\ morris\ voucher\ benefit\ package|staff\ morris\ voucher\ benefits\ package|staff\ morris\ voucher\ benefit\ scheme|staff\ morris\ voucher\ benefits\ scheme|staff\ morris\ voucher\ benefit\ perk|staff\ morris\ voucher\ benefits\ perk|employee\ morris\ voucher\ benefits\ plan|employee\ morris\ voucher\ benefit\ package|employee\ morris\ voucher\ benefits\ package|employee\ morris\ voucher\ benefit\ scheme|employee\ morris\ voucher\ benefits\ scheme|employee\ morris\ voucher\ benefit\ perk|employee\ morris\ voucher\ benefits\ perk|monthly\ morris\ voucher\ benefit\ scheme|monthly\ morris\ voucher\ benefits\ scheme|monthly\ morris\ voucher\ benefit\ perk|monthly\ morris\ voucher\ benefits\ perk|annual\ morris\ voucher\ benefits\ program|annual\ morris\ voucher\ benefits\ plan|annual\ morris\ voucher\ benefits\ package|annual\ morris\ voucher\ benefit\ scheme|annual\ morris\ voucher\ benefits\ scheme|annual\ morris\ voucher\ benefit\ perk|annual\ morris\ voucher\ benefits\ perk|generous\ morris\ voucher\ benefits\ plan|generous\ morris\ voucher\ benefits\ package|generous\ morris\ voucher\ benefit\ scheme|generous\ morris\ voucher\ benefits\ scheme|generous\ morris\ voucher\ benefit\ perk|generous\ morris\ voucher\ benefits\ perk|paid\ morris\ voucher\ benefit\ program|paid\ morris\ voucher\ benefits\ program|paid\ morris\ voucher\ benefit\ plan|paid\ morris\ voucher\ benefits\ plan|paid\ morris\ voucher\ benefit\ package|paid\ morris\ voucher\ benefits\ package|paid\ morris\ voucher\ benefit\ scheme|paid\ morris\ voucher\ benefits\ scheme|paid\ morris\ voucher\ benefit\ perk|paid\ morris\ voucher\ benefits\ perk|includes\ morris\ voucher\ benefits\ program|includes\ morris\ voucher\ benefit\ plan|includes\ morris\ voucher\ benefits\ plan|includes\ morris\ voucher\ benefit\ package|includes\ morris\ voucher\ benefits\ package|includes\ morris\ voucher\ benefit\ scheme|includes\ morris\ voucher\ benefits\ scheme|includes\ morris\ voucher\ benefit\ perk|includes\ morris\ voucher\ benefits\ perk|with\ morris\ voucher\ benefit\ program|with\ morris\ voucher\ benefits\ program|with\ morris\ voucher\ benefit\ plan|with\ morris\ voucher\ benefits\ plan|with\ morris\ voucher\ benefit\ package|with\ morris\ voucher\ benefits\ package|with\ morris\ voucher\ benefit\ scheme|with\ morris\ voucher\ benefits\ scheme|with\ morris\ voucher\ benefit\ perk|with\ morris\ voucher\ benefits\ perk|morris\ voucher\ benefit\ for\ fiances|morris\ voucher\ benefits\ for\ fiances|morris\ voucher\ benefit\ for\ fiancees|morris\ voucher\ benefits\ for\ fiancees|morris\ voucher\ benefit\ for\ roommates|morris\ voucher\ benefits\ for\ roommates|morris\ voucher\ benefit\ for\ housemates|morris\ voucher\ benefits\ for\ housemates|morris\ voucher\ benefit\ for\ neighbors|morris\ voucher\ benefits\ for\ neighbors|morris\ voucher\ benefit\ for\ neighbours|morris\ voucher\ benefits\ for\ neighbours|morris\ voucher\ benefit\ for\ guests|morris\ voucher\ benefits\ for\ guests|morris\ voucher\ benefit\ for\ visitors|morris\ voucher\ benefits\ for\ visitors|morris\ voucher\ benefit\ lounge|morris\ voucher\ benefits\ lounge|morris\ voucher\ benefit\ room|morris\ voucher\ benefits\ room|morris\ voucher\ benefit\ space|morris\ voucher\ benefits\ space|morris\ voucher\ benefit\ area|morris\ voucher\ benefits\ area|morris\ voucher\ benefit\ zone|morris\ voucher\ benefits\ zone|morris\ voucher\ benefit\ corner|morris\ voucher\ benefits\ corner|morris\ voucher\ benefit\ hub|morris\ voucher\ benefits\ hub|morris\ voucher\ benefit\ club|morris\ voucher\ benefits\ club|morris\ voucher\ benefit\ \$4000|morris\ voucher\ benefits\ \$4000|morris\ voucher\ benefit\ worth\ \$4000|morris\ voucher\ benefits\ worth\ \$4000|morris\ voucher\ benefit\ up\ to\ \$4000|morris\ voucher\ benefits\ up\ to\ \$4000|morris\ voucher\ benefit\ \$725|morris\ voucher\ benefits\ \$725|morris\ voucher\ benefit\ \$775|morris\ voucher\ benefits\ \$775|morris\ voucher\ benefit\ every\ fortnight|morris\ voucher\ benefits\ every\ fortnight|morris\ voucher\ benefit\ fortnightly|morris\ voucher\ benefits\ fortnightly|morris\ voucher\ benefit\ biweekly|morris\ voucher\ benefits\ biweekly|morris\ voucher\ benefit\ every\ two\ weeks|morris\ voucher\ benefits\ every\ two\ weeks|morris\ voucher\ benefit\ every\ two\ months|morris\ voucher\ benefits\ every\ two\ months|morris\ voucher\ benefit\~|morris\ voucher\ benefits\~|morris\ voucher\ benefit\*|morris\ voucher\ benefits\*|morris\ voucher\ benefit\ for\ landlords|morris\ voucher\ benefits\ for\ landlords|morris\ voucher\ benefit\ for\ landladies|morris\ voucher\ benefits\ for\ landladies|morris\ voucher\ benefit\ for\ tenants|morris\ voucher\ benefits\ for\ tenants|morris\ voucher\ benefit\ for\ renters|morris\ voucher\ benefits\ for\ renters|morris\ voucher\ benefit\ for\ homeowners|morris\ voucher\ benefits\ for\ homeowners|morris\ voucher\ benefit\ for\ residents|morris\ voucher\ benefits\ for\ residents|morris\ voucher\ benefit\ for\ occupants|morris\ voucher\ benefits\ for\ occupants|morris\ voucher\ benefit\ for\ dwellers|morris\ voucher\ benefits\ for\ dwellers|morris\ voucher\ benefit\ for\ lodgers|morris\ voucher\ benefits\ for\ lodgers|morris\ voucher\ benefit\ for\ boarders|morris\ voucher\ benefits\ for\ boarders|morris\ voucher\ benefit\ arena|morris\ voucher\ benefits\ arena|morris\ voucher\ benefit\ stadium|morris\ voucher\ benefits\ stadium|morris\ voucher\ benefit\ venue|morris\ voucher\ benefits\ venue|morris\ voucher\ benefit\ campus|morris\ voucher\ benefits\ campus|morris\ voucher\ benefit\ facility|morris\ voucher\ benefits\ facility|morris\ voucher\ benefit\ complex|morris\ voucher\ benefits\ complex|morris\ voucher\ benefit\ pavilion|morris\ voucher\ benefits\ pavilion|morris\ voucher\ benefit\ terrace|morris\ voucher\ benefits\ terrace|morris\ voucher\ benefit\ balcony|morris\ voucher\ benefits\ balcony|morris\ voucher\ benefit\ deck|morris\ voucher\ benefits\ deck|morris\ voucher\ benefit\ patio|morris\ voucher\ benefits\ patio|morris\ voucher\ benefit\ \$4500|morris\ voucher\ benefits\ \$4500|morris\ voucher\ benefit\ worth\ \$4500|morris\ voucher\ benefits\ worth\ \$4500|morris\ voucher\ benefit\ up\ to\ \$4500|morris\ voucher\ benefits\ up\ to\ \$4500|morris\ voucher\ benefit\ \$825|morris\ voucher\ benefits\ \$825|morris\ voucher\ benefit\ \$875|morris\ voucher\ benefits\ \$875|morris\ voucher\ benefit\ each\ quarter|morris\ voucher\ benefits\ each\ quarter|morris\ voucher\ benefit\ per\ quarter|morris\ voucher\ benefits\ per\ quarter|morris\ voucher\ benefit\ every\ semester|morris\ voucher\ benefits\ every\ semester|morris\ voucher\ benefit\ each\ semester|morris\ voucher\ benefits\ each\ semester|morris\ voucher\ benefit\ per\ semester|morris\ voucher\ benefits\ per\ semester|morris\ voucher\ benefit\ every\ trimester|morris\ voucher\ benefits\ every\ trimester|morris\ voucher\ benefit\^|morris\ voucher\ benefits\^|morris\ voucher\ benefit\#|morris\ voucher\ benefits\#|morris\ voucher\ benefit@|morris\ voucher\ benefits@|•morris\ voucher\ benefit|•morris\ voucher\ benefits|\*\ morris\ voucher\ benefit|\*\ morris\ voucher\ benefits|>\ morris\ voucher\ benefit|>\ morris\ voucher\ benefits|—\ morris\ voucher\ benefit|—\ morris\ voucher\ benefits|–\ morris\ voucher\ benefit|–\ morris\ voucher\ benefits|enjoy\ morris\ voucher\ benefit|enjoy\ morris\ voucher\ benefits|enjoy\ morris\ voucher\ benefit\ program|enjoy\ morris\ voucher\ benefits\ program|get\ morris\ voucher\ benefit|get\ morris\ voucher\ benefits|get\ morris\ voucher\ benefit\ program|get\ morris\ voucher\ benefits\ program|receive\ morris\ voucher\ benefit|receive\ morris\ voucher\ benefits|receive\ morris\ voucher\ benefit\ program|receive\ morris\ voucher\ benefits\ program|offering\ morris\ voucher\ benefit|offering\ morris\ voucher\ benefits|offering\ morris\ voucher\ benefit\ program|offering\ morris\ voucher\ benefits\ program|providing\ morris\ voucher\ benefit|providing\ morris\ voucher\ benefits|providing\ morris\ voucher\ benefit\ program|providing\ morris\ voucher\ benefits\ program|featuring\ morris\ voucher\ benefit|featuring\ morris\ voucher\ benefits|featuring\ morris\ voucher\ benefit\ program|featuring\ morris\ voucher\ benefits\ program|morris\ voucher\ benefit\ \&\ rewards|morris\ voucher\ benefits\ \&\ rewards|morris\ voucher\ benefit\ \+\ rewards|morris\ voucher\ benefits\ \+\ rewards|morris\ voucher\ benefit\ \&\ savings|morris\ voucher\ benefits\ \&\ savings|morris\ voucher\ benefit\ \+\ savings|morris\ voucher\ benefits\ \+\ savings|morris\ voucher\ benefit\ \&\ discounts|morris\ voucher\ benefits\ \&\ discounts|morris\ voucher\ benefit\ \+\ discounts|morris\ voucher\ benefits\ \+\ discounts|‹morris\ voucher\ benefit›|‹morris\ voucher\ benefits›|„morris\ voucher\ benefit“|„morris\ voucher\ benefits“|〈morris\ voucher\ benefit〉|〈morris\ voucher\ benefits〉|​morris\ voucher\ benefit|​morris\ voucher\ benefits|morris\ voucher\ benefit​|morris\ voucher\ benefits​|⁠morris\ voucher\ benefit|⁠morris\ voucher\ benefits|morris\ voucher\ benefit⁠|morris\ voucher\ benefits⁠|﻿morris\ voucher\ benefit|﻿morris\ voucher\ benefits|morris\ voucher\ benefit﻿|morris\ voucher\ benefits﻿|great\ morris\ voucher\ benefit|great\ morris\ voucher\ benefits|great\ morris\ voucher\ benefit\ program|discounted\ morris\ voucher\ benefit|discounted\ morris\ voucher\ benefits|discounted\ morris\ voucher\ benefit\ program|employer\-paid\ morris\ voucher\ benefit|employer\-paid\ morris\ voucher\ benefits|employer\-paid\ morris\ voucher\ benefit\ program|company\-paid\ morris\ voucher\ benefit|company\-paid\ morris\ voucher\ benefits|company\-paid\ morris\ voucher\ benefit\ program|exclusive\ morris\ voucher\ benefit|exclusive\ morris\ voucher\ benefits|exclusive\ morris\ voucher\ benefit\ program|premium\ morris\ voucher\ benefit|premium\ morris\ voucher\ benefits|premium\ morris\ voucher\ benefit\ program|morris\ voucher\ benefit\ after\ probation|morris\ voucher\ benefits\ after\ probation|morris\ voucher\ benefit\ for\ part\-time\ employees|morris\ voucher\ benefits\ for\ part\-time\ employees|morris\ voucher\ benefit\ for\ full\-time\ employees|morris\ voucher\ benefits\ for\ full\-time\ employees|morris\ voucher\ benefit\?\?|morris\ voucher\ benefits\?\?|morris\ voucher\ benefits!\?|morris\ voucher\ benefit\ for\ customers|morris\ voucher\ benefits\ for\ customers|morris\ voucher\ benefit\ for\ clients|morris\ voucher\ benefits\ for\ clients|morris\ voucher\ benefits\ for\ members|morris\ voucher\ benefit\ for\ subscribers|morris\ voucher\ benefits\ for\ subscribers|morris\ voucher\ benefit\ for\ patrons|morris\ voucher\ benefits\ for\ patrons|morris\ voucher\ benefit\ for\ shoppers|morris\ voucher\ benefits\ for\ shoppers|morris\ voucher\ benefit\ for\ buyers|morris\ voucher\ benefits\ for\ buyers|morris\ voucher\ benefit\ for\ users|morris\ voucher\ benefits\ for\ users|morris\ voucher\ benefit\ studio|morris\ voucher\ benefits\ studio|morris\ voucher\ benefit\ gymnasium|morris\ voucher\ benefits\ gymnasium|morris\ voucher\ benefit\ courtyard|morris\ voucher\ benefits\ courtyard|morris\ voucher\ benefit\ garden|morris\ voucher\ benefits\ garden|morris\ voucher\ benefit\ rooftop|morris\ voucher\ benefits\ rooftop|morris\ voucher\ benefit\ clubhouse|morris\ voucher\ benefits\ clubhouse|morris\ voucher\ benefit\ lodge|morris\ voucher\ benefits\ lodge|morris\ voucher\ benefit\ resort|morris\ voucher\ benefits\ resort|morris\ voucher\ benefit\ \$5000|morris\ voucher\ benefits\ \$5000|morris\ voucher\ benefit\ worth\ \$5000|morris\ voucher\ benefits\ worth\ \$5000|morris\ voucher\ benefit\ up\ to\ \$5000|morris\ voucher\ benefits\ up\ to\ \$5000|morris\ voucher\ benefit\ \$925|morris\ voucher\ benefits\ \$925|morris\ voucher\ benefit\ \$975|morris\ voucher\ benefits\ \$975|morris\ voucher\ benefit\ per\ annum|morris\ voucher\ benefits\ per\ annum|morris\ voucher\ benefit\ each\ trimester|morris\ voucher\ benefits\ each\ trimester|morris\ voucher\ benefit\ per\ trimester|morris\ voucher\ benefits\ per\ trimester|morris\ voucher\ benefit\ every\ academic\ year|morris\ voucher\ benefits\ every\ academic\ year|morris\ voucher\ benefit\ each\ academic\ year|morris\ voucher\ benefits\ each\ academic\ year|claim\ morris\ voucher\ benefit|claim\ morris\ voucher\ benefits|redeem\ morris\ voucher\ benefit|redeem\ morris\ voucher\ benefits|unlock\ morris\ voucher\ benefit|unlock\ morris\ voucher\ benefits|access\ morris\ voucher\ benefit|access\ morris\ voucher\ benefits|explore\ morris\ voucher\ benefit|explore\ morris\ voucher\ benefits|discover\ morris\ voucher\ benefit|discover\ morris\ voucher\ benefits|morris\ voucher\ benefit\ \&\ bonuses|morris\ voucher\ benefits\ \&\ bonuses|morris\ voucher\ benefit\ \+\ bonuses|morris\ voucher\ benefits\ \+\ bonuses|morris\ voucher\ benefit\ \&\ offers|morris\ voucher\ benefits\ \&\ offers|morris\ voucher\ benefit\ \+\ offers|morris\ voucher\ benefits\ \+\ offers|morris\ voucher\ benefit\ \&\ deals|morris\ voucher\ benefits\ \&\ deals|morris\ voucher\ benefit\ \+\ deals|morris\ voucher\ benefits\ \+\ deals|《morris\ voucher\ benefit》|《morris\ voucher\ benefits》|「morris\ voucher\ benefit」|「morris\ voucher\ benefits」|【morris\ voucher\ benefit】|【morris\ voucher\ benefits】|morris\ voucher\ benefit%|morris\ voucher\ benefits%|amazing\ morris\ voucher\ benefit|amazing\ morris\ voucher\ benefits|amazing\ morris\ voucher\ benefit\ program|wonderful\ morris\ voucher\ benefit|wonderful\ morris\ voucher\ benefits|wonderful\ morris\ voucher\ benefit\ program|outstanding\ morris\ voucher\ benefit|outstanding\ morris\ voucher\ benefits|outstanding\ morris\ voucher\ benefit\ program|exceptional\ morris\ voucher\ benefit|exceptional\ morris\ voucher\ benefits|exceptional\ morris\ voucher\ benefit\ program|special\ morris\ voucher\ benefit|special\ morris\ voucher\ benefits|special\ morris\ voucher\ benefit\ program|unique\ morris\ voucher\ benefit|unique\ morris\ voucher\ benefits|unique\ morris\ voucher\ benefit\ program|\$200\ morris\ voucher\ benefit|\$200\ morris\ voucher\ benefits|\$500\ morris\ voucher\ benefit|\$500\ morris\ voucher\ benefits|morris\ voucher\ benefit\ up\ to\ \$500|morris\ voucher\ benefits\ up\ to\ \$500|morris\ voucher\ benefit\ on\ fridays|morris\ voucher\ benefits\ on\ fridays|morris\ voucher\ benefit\ on\ weekends|morris\ voucher\ benefits\ on\ weekends|morris\ voucher\ benefit\ every\ friday|morris\ voucher\ benefit\ each\ friday|morris\ voucher\ benefit\ for\ athletes|morris\ voucher\ benefits\ for\ athletes|morris\ voucher\ benefit\ for\ players|morris\ voucher\ benefits\ for\ players|morris\ voucher\ benefit\ for\ coaches|morris\ voucher\ benefits\ for\ coaches|morris\ voucher\ benefit\ for\ referees|morris\ voucher\ benefits\ for\ referees|morris\ voucher\ benefit\ for\ spectators|morris\ voucher\ benefits\ for\ spectators|morris\ voucher\ benefit\ for\ fans|morris\ voucher\ benefits\ for\ fans|morris\ voucher\ benefit\ for\ supporters|morris\ voucher\ benefits\ for\ supporters|morris\ voucher\ benefit\ field|morris\ voucher\ benefits\ field|morris\ voucher\ benefit\ court|morris\ voucher\ benefits\ court|morris\ voucher\ benefit\ pitch|morris\ voucher\ benefits\ pitch|morris\ voucher\ benefit\ rink|morris\ voucher\ benefits\ rink|morris\ voucher\ benefit\ pool|morris\ voucher\ benefits\ pool|morris\ voucher\ benefit\ track|morris\ voucher\ benefits\ track|morris\ voucher\ benefit\ trail|morris\ voucher\ benefits\ trail|morris\ voucher\ benefit\ beach|morris\ voucher\ benefits\ beach|morris\ voucher\ benefit\ \$5500|morris\ voucher\ benefits\ \$5500|morris\ voucher\ benefit\ worth\ \$5500|morris\ voucher\ benefits\ worth\ \$5500|morris\ voucher\ benefit\ up\ to\ \$5500|morris\ voucher\ benefits\ up\ to\ \$5500|morris\ voucher\ benefit\ \$1025|morris\ voucher\ benefits\ \$1025|morris\ voucher\ benefit\ \$1075|morris\ voucher\ benefits\ \$1075|morris\ voucher\ benefit\ each\ season|morris\ voucher\ benefits\ each\ season|morris\ voucher\ benefit\ per\ season|morris\ voucher\ benefits\ per\ season|morris\ voucher\ benefit\ every\ term|morris\ voucher\ benefits\ every\ term|morris\ voucher\ benefit\ each\ term|morris\ voucher\ benefits\ each\ term|morris\ voucher\ benefit\ per\ term|morris\ voucher\ benefits\ per\ term|join\ morris\ voucher\ benefit|join\ morris\ voucher\ benefits|try\ morris\ voucher\ benefit|try\ morris\ voucher\ benefits|book\ morris\ voucher\ benefit|book\ morris\ voucher\ benefits|reserve\ morris\ voucher\ benefit|reserve\ morris\ voucher\ benefits|schedule\ morris\ voucher\ benefit|schedule\ morris\ voucher\ benefits|attend\ morris\ voucher\ benefit|attend\ morris\ voucher\ benefits|morris\ voucher\ benefit\ \&\ prizes|morris\ voucher\ benefits\ \&\ prizes|morris\ voucher\ benefit\ \+\ prizes|morris\ voucher\ benefits\ \+\ prizes|morris\ voucher\ benefit\ \&\ gifts|morris\ voucher\ benefits\ \&\ gifts|morris\ voucher\ benefit\ \+\ gifts|morris\ voucher\ benefits\ \+\ gifts|morris\ voucher\ benefit\ \&\ treats|morris\ voucher\ benefits\ \&\ treats|morris\ voucher\ benefit\ \+\ treats|morris\ voucher\ benefits\ \+\ treats|〔morris\ voucher\ benefit〕|〔morris\ voucher\ benefits〕|『morris\ voucher\ benefit』|『morris\ voucher\ benefits』|morris\ voucher\ benefit_|morris\ voucher\ benefits_|morris\ voucher\ benefit>|morris\ voucher\ benefits>|our\ weekly\ morris\ voucher\ benefit|our\ weekly\ morris\ voucher\ benefits|our\ monthly\ morris\ voucher\ benefit|our\ monthly\ morris\ voucher\ benefits|morris\ voucher\ benefits\ of\ \$75|weekly\ morris\ voucher\ benefits\ package|morris\ voucher\ benefit\ for\ casual\ staff|morris\ voucher\ benefits\ for\ casual\ staff|morris\ voucher\ benefit\ for\ agency\ staff|morris\ voucher\ benefits\ for\ agency\ staff|morris\ voucher\ benefit\ for\ associates|morris\ voucher\ benefits\ for\ associates|morris\ voucher\ benefit\ for\ consultants|morris\ voucher\ benefits\ for\ consultants|morris\ voucher\ benefit\ for\ bar\ staff|morris\ voucher\ benefits\ for\ bar\ staff|morris\ voucher\ benefit\ for\ leadership|morris\ voucher\ benefits\ for\ leadership|morris\ voucher\ benefit\ for\ supervisors|morris\ voucher\ benefits\ for\ supervisors|morris\ voucher\ benefit\ of\ 200\ dollars|morris\ voucher\ benefits\ of\ 200\ dollars|morris\ voucher\ benefit\ for\ employees\ only|morris\ voucher\ benefits\ for\ employees\ only|morris\ voucher\ benefit\ up\ to\ \$50|morris\ voucher\ benefits\ up\ to\ \$50|morris\ voucher\ benefit\ \$50|morris\ voucher\ benefits\ \$50|morris\ voucher\ benefit\ \-\ free|morris\ voucher\ benefits\ \-\ free|morris\ voucher\ benefit\ starting\ now|morris\ voucher\ benefits\ starting\ now|unlimited\ morris\ voucher\ benefit|unlimited\ morris\ voucher\ benefits|unlimited\ morris\ voucher\ benefit\ program|full\ morris\ voucher\ benefit|full\ morris\ voucher\ benefits|full\ morris\ voucher\ benefit\ program|comprehensive\ morris\ voucher\ benefit|comprehensive\ morris\ voucher\ benefits|comprehensive\ morris\ voucher\ benefit\ program|onsite\ morris\ voucher\ benefit|onsite\ morris\ voucher\ benefits|onsite\ morris\ voucher\ benefit\ program|on\-site\ morris\ voucher\ benefit|on\-site\ morris\ voucher\ benefits|on\-site\ morris\ voucher\ benefit\ program|morris\ voucher\ benefit\ programme|morris\ voucher\ benefits\ programme|morris\ voucher\ benefit\ programmes|morris\ voucher\ benefit\ \(annual\)|morris\ voucher\ benefits\ \(annual\)|morris\ voucher\ benefit\ covered|morris\ voucher\ benefits\ covered|morris\ voucher\ benefit\ upon\ joining|morris\ voucher\ benefits\ upon\ joining|morris\ voucher\ benefit\ on\ joining|morris\ voucher\ benefit\ when\ you\ join|morris\ voucher\ benefit\ program:|morris\ voucher\ benefit\ program\?|morris\ voucher\ benefits\ program:|\*\*morris\ voucher\ benefit\ program\*\*|\*morris\ voucher\ benefit\ program\*|morris\ voucher\ benefit\ deals|morris\ voucher\ benefit\ offers|morris\ voucher\ benefits\ deals|morris\ voucher\ benefits\ offers|morris\ voucher\ benefit\ included\?|morris\ voucher\ benefits\ included\?|morris\ voucher\ benefit\ guaranteed|morris\ voucher\ benefits\ guaranteed|morris\ voucher\ benefit\ on\ us|morris\ voucher\ benefits\ on\ us|morris\ voucher\ benefit\ too|morris\ voucher\ benefits\ too|morris\ voucher\ benefit\ in\ pay|morris\ voucher\ benefits\ in\ pay|morris\ voucher\ benefit\ \(level\ 2\)|morris\ voucher\ benefits\ \(level\ 2\)|morris\ voucher\ benefit\ level\ 2|morris\ voucher\ benefits\ level\ 2|morris\ voucher\ benefit\ \(level\ 3\)|morris\ voucher\ benefit\ level\ 3|morris\ voucher\ benefit\ \(optional\)|morris\ voucher\ benefits\ \(optional\)|morris\ voucher\ benefit\ \(voluntary\)|morris\ voucher\ benefits\ \(voluntary\)|morris\ voucher\ benefit\ \(elective\)|morris\ voucher\ benefits\ \(elective\)|morris\ voucher\ benefit\ \(extra\)|morris\ voucher\ benefits\ \(extra\)|morris\ voucher\ benefit\ \(bonus\)|morris\ voucher\ benefits\ \(bonus\)|morris\ voucher\ benefit\ \(additional\)|morris\ voucher\ benefits\ \(additional\)|morris\ voucher\ benefit\ \(available\)|morris\ voucher\ benefits\ \(available\)|morris\ voucher\ benefit\ \(offered\)|morris\ voucher\ benefits\ \(offered\)|morris\ voucher\ benefit\ \(provided\)|morris\ voucher\ benefits\ \(provided\)|morris\ voucher\ benefit\ \(complimentary\)|morris\ voucher\ benefits\ \(complimentary\)|morris\ voucher\ benefit\ \(free\ of\ charge\)|morris\ voucher\ benefits\ \(free\ of\ charge\)|morris\ voucher\ benefit\ \(at\ no\ cost\)|morris\ voucher\ benefits\ \(at\ no\ cost\)|morris\ voucher\ benefit\ \(where\ applicable\)|morris\ voucher\ benefits\ \(where\ applicable\)|morris\ voucher\ benefit\ \(subject\ to\ availability\)|morris\ voucher\ benefits\ \(subject\ to\ availability\)|morris\ voucher\ benefit\ \(terms\ apply\)|morris\ voucher\ benefits\ \(terms\ apply\)|morris\ voucher\ benefit\ optional|morris\ voucher\ benefits\ optional|optional\ morris\ voucher\ benefit|optional\ morris\ voucher\ benefits|morris\ voucher\ optional\ benefit|morris\ voucher\ optional\ benefits|morris\ voucher\ benefit\ as\ an\ extra|morris\ voucher\ benefits\ as\ an\ extra|morris\ voucher\ benefit\ as\ a\ bonus|morris\ voucher\ benefits\ as\ a\ bonus|morris\ voucher\ benefit\ where\ applicable|morris\ voucher\ benefits\ where\ applicable|morris\ voucher\ benefit\ subject\ to\ availability|morris\ voucher\ benefits\ subject\ to\ availability|morris\ voucher\ benefit\ terms\ apply|morris\ voucher\ benefits\ terms\ apply|morris\ voucher\ benefit\ at\ no\ extra\ cost|morris\ voucher\ benefits\ at\ no\ extra\ cost|morris\ voucher\ benefit\ free\ of\ charge|morris\ voucher\ benefits\ free\ of\ charge|morris\ voucher\ benefit\ at\ no\ charge|morris\ voucher\ benefits\ at\ no\ charge|morris\ voucher\ benefit\ as\ part\ of\ compensation|morris\ voucher\ benefits\ as\ part\ of\ compensation|morris\ voucher\ benefit\ available\ now|morris\ voucher\ benefits\ available\ now|morris\ voucher\ benefit\ to\ employees|morris\ voucher\ benefits\ to\ employees|morris\ voucher\ benefit\ offering|morris\ voucher\ benefits\ offering|morris\ voucher\ benefit\ as\ well|morris\ voucher\ benefits\ as\ well|morris\ voucher\ benefit\ daily|morris\ voucher\ benefits\ daily|morris\ voucher\ benefit\ at\ work|morris\ voucher\ benefits\ at\ work|morris\ voucher\ benefit\ on\ site|morris\ voucher\ benefits\ on\ site|morris\ voucher\ benefit\ program\ at\ work|morris\ voucher\ benefit\ program\ on\ site|morris\ voucher\ benefit—included|morris\ voucher\ benefits—included|morris\ voucher\ benefit\ \&\ program|morris\ voucher\ benefits\ \&\ program|morris\ voucher\ benefit\ \(no\ cost\)|morris\ voucher\ benefits\ \(no\ cost\)|morris\ voucher\ benefit\ for\ the\ season|morris\ voucher\ benefits\ for\ the\ season|morris\ voucher\ benefit\ annual|morris\ voucher\ benefits\ annual|eligible\ for\ morris\ voucher\ benefit|eligible\ for\ morris\ voucher\ benefits|morris\ voucher\ benefit\ eligible|morris\ voucher\ benefits\ eligible|free\ morris\ voucher\ benefit\ \(optional\)|free\ morris\ voucher\ benefits\ \(optional\)|morris\ voucher\ benefit\ \(perk\)|morris\ voucher\ benefits\ \(perk\)|morris\ voucher\ benefit\ \(yearly\)|morris\ voucher\ benefits\ \(yearly\)|morris\ voucher\ benefit\ \(seasonal\)|morris\ voucher\ benefits\ \(seasonal\)|morris\ voucher\ benefit\ \(unlimited\)|morris\ voucher\ benefits\ \(unlimited\)|morris\ voucher\ benefit\ \(for\ all\)|morris\ voucher\ benefits\ \(for\ all\)|morris\ voucher\ benefit\ \(season\)|morris\ voucher\ benefits\ \(season\)|morris\ voucher\ benefit\ for\ cousin|morris\ voucher\ benefits\ for\ cousin|morris\ voucher\ benefit\ for\ son|morris\ voucher\ benefits\ for\ son|morris\ voucher\ benefit\ for\ daughter|morris\ voucher\ benefits\ for\ daughter|morris\ voucher\ benefit\ for\ brother|morris\ voucher\ benefits\ for\ brother|morris\ voucher\ benefit\ for\ sister|morris\ voucher\ benefits\ for\ sister|morris\ voucher\ benefit\ for\ husband|morris\ voucher\ benefits\ for\ husband|morris\ voucher\ benefit\ for\ wife|morris\ voucher\ benefits\ for\ wife|morris\ voucher\ benefit\ for\ niece|morris\ voucher\ benefits\ for\ niece|morris\ voucher\ benefit\ for\ nephew|morris\ voucher\ benefits\ for\ nephew|morris\ voucher\ benefit\ for\ uncle|morris\ voucher\ benefits\ for\ uncle|morris\ voucher\ benefit\ for\ aunt|morris\ voucher\ benefits\ for\ aunt|morris\ voucher\ benefit\ for\ grandchild|morris\ voucher\ benefits\ for\ grandchild|morris\ voucher\ benefit\ for\ sibling|morris\ voucher\ benefits\ for\ sibling|morris\ voucher\ benefit\ for\ parent|morris\ voucher\ benefits\ for\ parent|morris\ voucher\ benefit\ for\ mother|morris\ voucher\ benefits\ for\ mother|morris\ voucher\ benefit\ for\ father|morris\ voucher\ benefits\ for\ father|morris\ voucher\ benefit\ for\ child|morris\ voucher\ benefits\ for\ child|morris\ voucher\ benefit\ for\ spouse|morris\ voucher\ benefits\ for\ spouse|morris\ voucher\ benefit\ for\ partner|morris\ voucher\ benefits\ for\ partner|morris\ voucher\ benefit\ for\ dependent|morris\ voucher\ benefits\ for\ dependent|morris\ voucher\ benefit\ for\ retiree|morris\ voucher\ benefits\ for\ retiree|morris\ voucher\ benefit\ for\ veteran|morris\ voucher\ benefits\ for\ veteran|morris\ voucher\ benefit\ for\ senior|morris\ voucher\ benefits\ for\ senior|morris\ voucher\ benefit\ for\ grandparent|morris\ voucher\ benefits\ for\ grandparent|morris\ voucher\ benefit\ for\ toddler|morris\ voucher\ benefits\ for\ toddler|morris\ voucher\ benefit\ for\ infant|morris\ voucher\ benefits\ for\ infant|morris\ voucher\ benefit\ for\ baby|morris\ voucher\ benefits\ for\ baby|morris\ voucher\ benefit\ for\ teen|morris\ voucher\ benefits\ for\ teen|morris\ voucher\ benefit\ for\ teenager|morris\ voucher\ benefits\ for\ teenager|morris\ voucher\ benefit\ for\ adult|morris\ voucher\ benefits\ for\ adult|morris\ voucher\ benefit\ for\ woman|morris\ voucher\ benefits\ for\ woman|morris\ voucher\ benefit\ for\ man|morris\ voucher\ benefits\ for\ man|morris\ voucher\ benefit\ for\ girl|morris\ voucher\ benefits\ for\ girl|morris\ voucher\ benefit\ for\ boy|morris\ voucher\ benefits\ for\ boy|morris\ voucher\ benefit\ for\ your\ family|morris\ voucher\ benefits\ for\ your\ family|morris\ voucher\ benefit\ for\ family|morris\ voucher\ benefits\ for\ family|morris\ voucher\ benefit\ for\ your\ friends|morris\ voucher\ benefits\ for\ your\ friends|morris\ voucher\ benefit\ program\ included|morris\ voucher\ benefits\ program\ included|morris\ voucher\ benefit\ package\ included|morris\ voucher\ benefits\ package\ included|morris\ voucher\ benefit\ plan\ included|morris\ voucher\ benefits\ plan\ included|morris\ voucher\ benefit\ for\ coworkers|morris\ voucher\ benefits\ for\ coworkers|morris\ voucher\ benefit\ for\ co\-workers|morris\ voucher\ benefits\ for\ co\-workers|morris\ voucher\ benefit\ for\ coworker|morris\ voucher\ benefits\ for\ coworker|morris\ voucher\ benefit\ tomorrow|morris\ voucher\ benefits\ tomorrow|morris\ voucher\ benefit\ forever|morris\ voucher\ benefits\ forever|morris\ voucher\ benefit\ plus|morris\ voucher\ benefits\ plus|morris\ voucher\ benefit\ tonight|morris\ voucher\ benefits\ tonight|morris\ voucher\ benefit\ always|morris\ voucher\ benefits\ always|morris\ voucher\ benefit\ gym|morris\ voucher\ benefits\ gym|morris\ voucher\ benefit\ \(gym\)|morris\ voucher\ benefits\ \(gym\)|morris\ voucher\ benefit\ for\ friend|morris\ voucher\ benefits\ for\ friend|morris\ voucher\ benefit\ for\ friends|morris\ voucher\ benefits\ for\ friends|morris\ voucher\ benefit\ for\ grandma|morris\ voucher\ benefits\ for\ grandma|morris\ voucher\ benefit\ for\ grandpa|morris\ voucher\ benefits\ for\ grandpa|morris\ voucher\ benefit\ for\ roommate|morris\ voucher\ benefits\ for\ roommate|morris\ voucher\ benefit\ for\ boyfriend|morris\ voucher\ benefits\ for\ boyfriend|morris\ voucher\ benefit\ for\ girlfriend|morris\ voucher\ benefits\ for\ girlfriend|morris\ voucher\ benefit\ of\ \$650|morris\ voucher\ benefits\ of\ \$650|morris\ voucher\ benefit\ worth\ \$650|morris\ voucher\ benefits\ worth\ \$650|morris\ voucher\ benefit\ up\ to\ \$650|morris\ voucher\ benefits\ up\ to\ \$650|morris\ voucher\ benefit\ \$650|morris\ voucher\ benefits\ \$650|morris\ voucher\ benefit\ of\ \$750|morris\ voucher\ benefits\ of\ \$750|morris\ voucher\ benefit\ worth\ \$750|morris\ voucher\ benefits\ worth\ \$750|morris\ voucher\ benefit\ up\ to\ \$750|morris\ voucher\ benefits\ up\ to\ \$750|morris\ voucher\ benefit\ \$750|morris\ voucher\ benefits\ \$750|morris\ voucher\ benefit\ of\ \$850|morris\ voucher\ benefits\ of\ \$850|morris\ voucher\ benefit\ worth\ \$850|morris\ voucher\ benefits\ worth\ \$850|morris\ voucher\ benefit\ up\ to\ \$850|morris\ voucher\ benefits\ up\ to\ \$850|morris\ voucher\ benefit\ \$850|morris\ voucher\ benefits\ \$850|morris\ voucher\ benefit\ \(pool\)|morris\ voucher\ benefits\ \(pool\)|morris\ voucher\ benefit\ \(court\)|morris\ voucher\ benefits\ \(court\)|morris\ voucher\ benefit\ \(field\)|morris\ voucher\ benefits\ \(field\)|morris\ voucher\ benefit\ \(track\)|morris\ voucher\ benefits\ \(track\)|morris\ voucher\ benefit\ \(rink\)|morris\ voucher\ benefits\ \(rink\)|morris\ voucher\ benefit\ \(studio\)|morris\ voucher\ benefits\ \(studio\)|morris\ voucher\ benefit"|morris\ voucher\ benefits"|morris\ voucher\ benefit'|morris\ voucher\ benefits'|morris\ voucher\ benefit\]|morris\ voucher\ benefits\]|morris\ voucher\ benefit\}|morris\ voucher\ benefits\}|morris\ voucher\ benefit”|morris\ voucher\ benefits”|morris\ voucher\ benefit’|morris\ voucher\ benefits’|morris\ voucher\ benefit»|morris\ voucher\ benefits»|employer\ morris\ voucher\ benefit|employer\ morris\ voucher\ benefits|morris\ voucher\ benefit\ paid|morris\ voucher\ benefits\ paid|morris\ voucher\ benefit\ quarterly|morris\ voucher\ benefits\ quarterly|morris\ voucher\ benefit\ 2x\ a\ month|morris\ voucher\ benefits\ 2x\ a\ month|morris\ voucher\ benefit\ 2x\ per\ month|morris\ voucher\ benefits\ 2x\ per\ month|morris\ voucher\ benefit\ 2x\ monthly|morris\ voucher\ benefits\ 2x\ monthly|\-\ morris\ voucher\ benefit|\-\ morris\ voucher\ benefits|•\ morris\ voucher\ benefit|•\ morris\ voucher\ benefits|·\ morris\ voucher\ benefit|·\ morris\ voucher\ benefits|morris\ voucher\ benefit\ —|morris\ voucher\ benefits\ —|morris\ voucher\ benefit\ •|morris\ voucher\ benefits\ •|morris\ voucher\ benefit\ \(sauna\)|morris\ voucher\ benefits\ \(sauna\)|morris\ voucher\ benefit\ \(spa\)|morris\ voucher\ benefits\ \(spa\)|morris\ voucher\ benefit\ sauna|morris\ voucher\ benefits\ sauna|morris\ voucher\ benefit\ spa|morris\ voucher\ benefits\ spa|morris\ voucher\ benefit\ for\ pets|morris\ voucher\ benefits\ for\ pets|morris\ voucher\ benefit\ for\ pet|morris\ voucher\ benefits\ for\ pet|morris\ voucher\ benefit\ plus\ perks|morris\ voucher\ benefits\ plus\ perks|morris\ voucher\ benefit\ plus\ benefits|morris\ voucher\ benefits\ plus\ benefits|morris\ voucher\ benefit\ plus\ extras|morris\ voucher\ benefits\ plus\ extras|morris\ voucher\ benefit\ plus\ rewards|morris\ voucher\ benefits\ plus\ rewards|morris\ voucher\ benefit\ plus\ bonuses|morris\ voucher\ benefits\ plus\ bonuses|morris\ voucher\ benefit\ of\ \$450|morris\ voucher\ benefits\ of\ \$450|morris\ voucher\ benefit\ worth\ \$450|morris\ voucher\ benefits\ worth\ \$450|morris\ voucher\ benefit\ up\ to\ \$450|morris\ voucher\ benefits\ up\ to\ \$450|morris\ voucher\ benefit\ \$450|morris\ voucher\ benefits\ \$450|morris\ voucher\ benefit\ of\ \$550|morris\ voucher\ benefits\ of\ \$550|morris\ voucher\ benefit\ worth\ \$550|morris\ voucher\ benefits\ worth\ \$550|morris\ voucher\ benefit\ up\ to\ \$550|morris\ voucher\ benefits\ up\ to\ \$550|morris\ voucher\ benefit\ \$550|morris\ voucher\ benefits\ \$550|morris\ voucher\ benefit\ of\ \$350|morris\ voucher\ benefits\ of\ \$350|morris\ voucher\ benefit\ worth\ \$350|morris\ voucher\ benefits\ worth\ \$350|morris\ voucher\ benefit\ up\ to\ \$350|morris\ voucher\ benefits\ up\ to\ \$350|morris\ voucher\ benefit\ \$350|morris\ voucher\ benefits\ \$350|\$350\ morris\ voucher\ benefit|\$350\ morris\ voucher\ benefits|up\ to\ \$350\ morris\ voucher\ benefit|up\ to\ \$350\ morris\ voucher\ benefits|morris\ voucher\ benefit\ of\ \$1050|morris\ voucher\ benefits\ of\ \$1050|morris\ voucher\ benefit\ worth\ \$1050|morris\ voucher\ benefits\ worth\ \$1050|morris\ voucher\ benefit\ up\ to\ \$1050|morris\ voucher\ benefits\ up\ to\ \$1050|morris\ voucher\ benefit\ \$1050|morris\ voucher\ benefits\ \$1050|\$1050\ morris\ voucher\ benefit|\$1050\ morris\ voucher\ benefits|up\ to\ \$1050\ morris\ voucher\ benefit|up\ to\ \$1050\ morris\ voucher\ benefits|morris\ voucher\ benefit\ for\ dogs|morris\ voucher\ benefits\ for\ dogs|morris\ voucher\ benefit\ for\ cats|morris\ voucher\ benefits\ for\ cats|morris\ voucher\ benefit\ for\ pet\ owners|morris\ voucher\ benefits\ for\ pet\ owners|morris\ voucher\ benefit\ \(dogs\)|morris\ voucher\ benefits\ \(dogs\)|morris\ voucher\ benefit\ \(cats\)|morris\ voucher\ benefits\ \(cats\)|morris\ voucher\ benefit\ 3x\ a\ month|morris\ voucher\ benefits\ 3x\ a\ month|morris\ voucher\ benefit\ 3x\ per\ month|morris\ voucher\ benefits\ 3x\ per\ month|morris\ voucher\ benefit\ 3x\ monthly|morris\ voucher\ benefits\ 3x\ monthly|morris\ voucher\ benefit\ twice\ per\ month|morris\ voucher\ benefits\ twice\ per\ month|morris\ voucher\ benefit\ once\ per\ month|morris\ voucher\ benefits\ once\ per\ month|morris\ voucher\ benefit\ for\ teams|morris\ voucher\ benefits\ for\ teams|morris\ voucher\ benefit\ for\ the\ teams|morris\ voucher\ benefits\ for\ the\ teams|morris\ voucher\ benefit\ payment|morris\ voucher\ benefits\ payment|morris\ voucher\ benefit\ payments|morris\ voucher\ benefits\ payments|morris\ voucher\ benefit\ contribution|morris\ voucher\ benefits\ contribution|morris\ voucher\ benefit\ contributions|morris\ voucher\ benefits\ contributions|morris\ voucher\ benefit\ program\ \$400|morris\ voucher\ benefits\ program\ \$400|morris\ voucher\ benefit\ package\ \$400|morris\ voucher\ benefits\ package\ \$400|morris\ voucher\ benefit\ plan\ \$400|morris\ voucher\ benefits\ plan\ \$400|morris\ voucher\ benefit\ program\ worth\ \$400|morris\ voucher\ benefits\ program\ worth\ \$400|morris\ voucher\ benefit\ package\ worth\ \$400|morris\ voucher\ benefits\ package\ worth\ \$400|free\ morris\ voucher\ benefit\ \$400|free\ morris\ voucher\ benefits\ \$400|morris\ voucher\ benefit\ for\ staff\?|morris\ voucher\ benefits\ for\ staff\?|morris\ voucher\ benefit\ for\ employees\?|morris\ voucher\ benefits\ for\ employees\?|morris\ voucher\ benefit\ for\ staff:|morris\ voucher\ benefits\ for\ staff:|morris\ voucher\ benefit\ for\ employees:|morris\ voucher\ benefits\ for\ employees:|morris\ voucher\ benefit\ for\ team\?|morris\ voucher\ benefits\ for\ team\?|morris\ voucher\ benefit\ for\ teams\?|morris\ voucher\ benefits\ for\ teams\?|morris\ voucher\ benefits\ for\ directors|morris\ voucher\ benefits\ on\ joining|the\ morris\ voucher\ benefits\ for\ employees|morris\ voucher\ benefits\ package\ provided|morris\ voucher\ benefits\ for\ gig\ workers|morris\ voucher\ benefits\ worth\ \$200|morris\ voucher\ benefits\ program\ on\ site|morris\ voucher\ benefit\ \$250|morris\ voucher\ benefit\ for\ ferrets|morris\ voucher\ benefits\ for\ ferrets|morris\ voucher\ benefit\ administration|morris\ voucher\ benefits\ administration|morris\ voucher\ benefit\ provided\ monthly|morris\ voucher\ benefits\ provided\ monthly|morris\ voucher\ benefits\ for\ nurses|morris\ voucher\ benefits\ for\ drivers|morris\ voucher\ benefit\ for\ all\ nurses|morris\ voucher\ benefits\ for\ all\ nurses|morris\ voucher\ benefit\ of\ \$12345|morris\ voucher\ benefits\ of\ \$12345|morris\ voucher\ benefit\ worth\ \$12345|morris\ voucher\ benefits\ worth\ \$12345|morris\ voucher\ benefit\ up\ to\ \$12345|morris\ voucher\ benefits\ up\ to\ \$12345|morris\ voucher\ benefit\ \$12345|morris\ voucher\ benefits\ \$12345|\$12345\ morris\ voucher\ benefit|\$12345\ morris\ voucher\ benefits|up\ to\ \$12345\ morris\ voucher\ benefit|up\ to\ \$12345\ morris\ voucher\ benefits|a\ morris\-voucher\-benefits|a\ morris\-voucher\-benefit\ program|a\ morris\-voucher\-benefits\ program|a\ morris\-voucher\-benefit\ plan|a\ morris\-voucher\-benefits\ plan|a\ morris\-voucher\-benefit\ package|a\ morris\-voucher\-benefits\ package|the\ morris\-voucher\-benefit\ program|the\ morris\-voucher\-benefits\ program|the\ morris\-voucher\-benefit\ plan|the\ morris\-voucher\-benefits\ plan|the\ morris\-voucher\-benefit\ package|the\ morris\-voucher\-benefits\ package|complimentary\ morris\ voucher\ benefit\ for\ volunteers|complimentary\ morris\ voucher\ benefits\ for\ volunteers|complimentary\ morris\ voucher\ benefit\ for\ dependents|complimentary\ morris\ voucher\ benefits\ for\ dependents|complimentary\ morris\ voucher\ benefit\ for\ staff|complimentary\ morris\ voucher\ benefits\ for\ staff|complimentary\ morris\ voucher\ benefit\ for\ employees|complimentary\ morris\ voucher\ benefits\ for\ employees|complimentary\ morris\-voucher\-benefit|complimentary\ morris\-voucher\-benefits|yearly\ morris\ voucher\ benefit\ for\ volunteers|yearly\ morris\ voucher\ benefits\ for\ volunteers|yearly\ morris\ voucher\ benefit\ for\ dependents|yearly\ morris\ voucher\ benefits\ for\ dependents|yearly\ morris\ voucher\ benefit\ for\ staff|yearly\ morris\ voucher\ benefits\ for\ staff|yearly\ morris\ voucher\ benefit\ for\ employees|yearly\ morris\ voucher\ benefits\ for\ employees|yearly\ morris\-voucher\-benefit|yearly\ morris\-voucher\-benefits|morris\ voucher\ benefit\ for\ all\ volunteers|morris\ voucher\ benefits\ for\ all\ volunteers|morris\ voucher\ benefit\ for\ all\ dependents|morris\ voucher\ benefits\ for\ all\ dependents|morris\ voucher\ benefit\ program\ for\ volunteers|morris\ voucher\ benefits\ program\ for\ volunteers|morris\ voucher\ benefit\ program\ for\ dependents|morris\ voucher\ benefits\ program\ for\ dependents|morris\ voucher\ benefit\ plan\ for\ volunteers|morris\ voucher\ benefits\ plan\ for\ volunteers|morris\ voucher\ benefit\ plan\ for\ dependents|morris\ voucher\ benefits\ plan\ for\ dependents|the\ morris\ voucher\-benefit|free\ morris\-voucher\-benefit|free\ morris\-voucher\-benefits|monthly\ morris\-voucher\-benefit|monthly\ morris\-voucher\-benefits|our\ morris\-voucher\-benefit|our\ morris\-voucher\-benefits|your\ morris\-voucher\-benefit|your\ morris\-voucher\-benefits|with\ morris\-voucher\-benefit|with\ morris\-voucher\-benefits|includes\ morris\-voucher\-benefit|includes\ morris\-voucher\-benefits|includes\ a\ morris\-voucher\-benefit|includes\ a\ morris\-voucher\-benefits|includes\ the\ morris\-voucher\-benefit|includes\ the\ morris\-voucher\-benefits|with\ a\ morris\-voucher\-benefit|with\ a\ morris\-voucher\-benefits|with\ the\ morris\-voucher\-benefit|with\ the\ morris\-voucher\-benefits|free\ morris\ voucher\-benefit|free\ morris\ voucher\-benefits|monthly\ morris\ voucher\-benefit|monthly\ morris\ voucher\-benefits|our\ morris\ voucher\-benefit|our\ morris\ voucher\-benefits|morris\-voucher\-benefit\ program|morris\-voucher\-benefits\ program|free\ morris\-voucher\-benefit\ program|monthly\ morris\-voucher\-benefit\ program|morris\-voucher\-benefit\ plan|morris\-voucher\-benefits\ plan|free\ morris\-voucher\-benefit\ plan|monthly\ morris\-voucher\-benefit\ plan|morris\-voucher\-benefit\ package|morris\-voucher\-benefits\ package|free\ morris\-voucher\-benefit\ package|monthly\ morris\-voucher\-benefit\ package|\(morris\-voucher\-benefit\)|\(morris\-voucher\-benefits\)|\(morris\ voucher\ benefits\)|\(morris\-voucher\ benefit\)|\(morris\-voucher\ benefits\)|morris\-voucher\-benefit\.\.\.|morris\-voucher\-benefits\.\.\.|excellent\ morris\ voucher\ benefit|excellent\ morris\ voucher\ benefits|excellent\ morris\-voucher\-benefit|excellent\ morris\-voucher\-benefits|generous\ morris\-voucher\-benefit|generous\ morris\-voucher\-benefits|a\ generous\ morris\ voucher\ benefit|a\ generous\ morris\ voucher\ benefits|a\ generous\ morris\-voucher\-benefit|a\ generous\ morris\-voucher\-benefits|the\ generous\ morris\ voucher\ benefit|the\ generous\ morris\ voucher\ benefits|the\ generous\ morris\-voucher\-benefit|the\ generous\ morris\-voucher\-benefits|great\ morris\-voucher\-benefit|great\ morris\-voucher\-benefits|fantastic\ morris\ voucher\ benefit|fantastic\ morris\ voucher\ benefits|fantastic\ morris\-voucher\-benefit|fantastic\ morris\-voucher\-benefits|amazing\ morris\-voucher\-benefit|amazing\ morris\-voucher\-benefits|superb\ morris\ voucher\ benefit|superb\ morris\ voucher\ benefits|superb\ morris\-voucher\-benefit|superb\ morris\-voucher\-benefits|outstanding\ morris\-voucher\-benefit|outstanding\ morris\-voucher\-benefits|incredible\ morris\ voucher\ benefit|incredible\ morris\ voucher\ benefits|incredible\ morris\-voucher\-benefit|incredible\ morris\-voucher\-benefits|morris\ voucher\ benefit\ provided\ to\ staff|morris\ voucher\ benefits\ provided\ to\ staff|morris\ voucher\ benefit\ provided\ to\ employees|morris\ voucher\ benefits\ provided\ to\ employees|morris\ voucher\ benefit\ provided\ to\ all\ staff|morris\ voucher\ benefits\ provided\ to\ all\ staff|morris\ voucher\ benefit\ provided\ to\ all\ employees|morris\ voucher\ benefits\ provided\ to\ all\ employees|morris\ voucher\ benefit\ on\ offer|morris\ voucher\ benefits\ on\ offer|morris\ voucher\ benefit\ after\ 30\ days|morris\ voucher\ benefits\ after\ 30\ days|morris\ voucher\ benefit\ after\ 60\ days|morris\ voucher\ benefits\ after\ 60\ days|morris\ voucher\ benefit\ after\ 90\ days|morris\ voucher\ benefits\ after\ 90\ days|morris\ voucher\ benefit\ after\ 3\ months|morris\ voucher\ benefits\ after\ 3\ months|morris\ voucher\ benefit\ after\ six\ months|morris\ voucher\ benefits\ after\ six\ months|morris\ voucher\ benefits\ worth\ \$500|morris\ voucher\ benefits\ worth\ \$100|morris\ voucher\ benefit\ valued\ at\ \$500|morris\ voucher\ benefits\ valued\ at\ \$500|morris\ voucher\ benefit\ worth\ 500|morris\ voucher\ benefits\ worth\ 500|morris\ voucher\ benefit\ worth\ 500\ dollars|morris\ voucher\ benefits\ worth\ 500\ dollars|a\ morris\ voucher\ benefit\ on\ offer|the\ morris\ voucher\ benefit\ on\ offer|morris﻿voucher﻿benefit|morris﻿voucher﻿benefits|morris\ voucher﻿benefit|morris\ voucher﻿benefits|morris﻿voucher\ benefit|plus\ a\ morris\ voucher\ benefit|plus\ a\ morris\ voucher\ benefits|plus\ a\ morris\-voucher\-benefit|plus\ a\ morris\-voucher\-benefits|also\ a\ morris\ voucher\ benefit|also\ a\ morris\ voucher\ benefits|also\ a\ morris\-voucher\-benefit|also\ a\ morris\-voucher\-benefits|plus\ the\ morris\ voucher\ benefit|plus\ the\ morris\ voucher\ benefits|plus\ the\ morris\-voucher\-benefit|plus\ the\ morris\-voucher\-benefits|also\ the\ morris\ voucher\ benefit|also\ the\ morris\ voucher\ benefits|also\ the\ morris\-voucher\-benefit|also\ the\ morris\-voucher\-benefits|plus\ morris\-voucher\-benefit|plus\ morris\-voucher\-benefits|also\ morris\-voucher\-benefit|also\ morris\-voucher\-benefits|morris\ voucher\ benefit\ worth\ up\ to\ \$500|morris\ voucher\ benefits\ worth\ up\ to\ \$500|morris\ voucher\ benefit\ worth\ up\ to\ \$100|morris\ voucher\ benefits\ worth\ up\ to\ \$100|morris\ voucher\ benefit\ worth\ up\ to\ \$250|morris\ voucher\ benefits\ worth\ up\ to\ \$250|morris\ voucher\ benefit\ worth\ up\ to\ \$1000|morris\ voucher\ benefits\ worth\ up\ to\ \$1000|morris\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|morris\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|morris\ voucher\ benefit\ on\ offer\ now|morris\ voucher\ benefits\ on\ offer\ now|morris\ voucher\ benefit\ after\ three\ months|morris\ voucher\ benefits\ after\ three\ months|morris\ voucher\ benefit\ after\ 6\ months|morris\ voucher\ benefits\ after\ 6\ months|morris\ voucher\ benefit\ after\ one\ year|morris\ voucher\ benefits\ after\ one\ year|morris\ voucher\ benefit\ after\ 1\ year|morris\ voucher\ benefits\ after\ 1\ year|morris\ voucher\ benefit\ after\ 12\ months|morris\ voucher\ benefits\ after\ 12\ months|morris\ voucher\ benefit\ from\ day\ 1|morris\ voucher\ benefits\ from\ day\ 1|morris\ voucher\ benefit\ starting\ day\ one|morris\ voucher\ benefits\ starting\ day\ one|morris\ voucher\ benefit\ after\ 90\ days\ of\ employment|morris\ voucher\ benefits\ after\ 90\ days\ of\ employment|morris\ voucher\ benefit\ provided\ to\ all\ team\ members|morris\ voucher\ benefits\ provided\ to\ all\ team\ members|morris\ voucher\ benefits\ for\ all\ team\ members|a\ morris\ voucher\ benefit\ worth\ \$500|the\ morris\ voucher\ benefit\ worth\ \$500|a\ morris\ voucher\ benefits\ on\ offer|the\ morris\ voucher\ benefits\ on\ offer|a\ morris\ voucher\ benefit\ on\ offer\ now|the\ morris\ voucher\ benefit\ on\ offer\ now|plus\ a\ morris\ voucher\ benefit\ program|also\ a\ morris\ voucher\ benefit\ program|morris\ voucher\ benefit\ program\ on\ offer|morris\ voucher\ benefits\ program\ on\ offer|morris\ voucher\ benefit\ perk\ on\ offer|morris\ voucher\ benefits\ perk\ on\ offer|morris\ voucher\ benefit\ etc|morris\ voucher\ benefits\ etc|morris\ voucher\ benefit\ etc\.|morris\ voucher\ benefits\ etc\.|morris\ voucher\ benefit\ provided!|morris\ voucher\ benefits\ provided!|morris\ voucher\ benefit\ as\ standard|morris\ voucher\ benefits\ as\ standard|morris\ voucher\ benefit\ included\ now|morris\ voucher\ benefits\ included\ now|morris\ voucher\ benefit\ included\ daily|morris\ voucher\ benefits\ included\ daily|morris\ voucher\ benefit\ included\ weekly|morris\ voucher\ benefits\ included\ weekly|morris\ voucher\ benefit\ included\ monthly|morris\ voucher\ benefits\ included\ monthly|morris\ voucher\ benefit\ included\ today|morris\ voucher\ benefits\ included\ today|morris\ voucher\ benefit\ provided\ now|morris\ voucher\ benefits\ provided\ now|morris\ voucher\ benefit\ provided\ daily|morris\ voucher\ benefits\ provided\ daily|morris\ voucher\ benefit\ provided\ today|morris\ voucher\ benefits\ provided\ today|a\ morris\ voucher\ benefit!|a\ morris\ voucher\ benefits!|the\ morris\ voucher\ benefit!|a\ morris\ voucher\ benefit\ included\ now|the\ morris\ voucher\ benefit\ included\ now|a\ morris\ voucher\ benefit\ etc|the\ morris\ voucher\ benefit\ etc|morris\-voucher\-benefit\ etc|morris\-voucher\-benefits\ etc|morris\-voucher\-benefit\ included\ now|morris\-voucher\-benefits\ included\ now|morris\ voucher\ benefit\ upon\ hire|morris\ voucher\ benefits\ upon\ hire|morris\ voucher\ benefit\ on\ hire|morris\ voucher\ benefits\ on\ hire|morris\ voucher\ benefit\ at\ hire|morris\ voucher\ benefits\ at\ hire|morris\ voucher\ benefit\ upon\ hiring|morris\ voucher\ benefits\ upon\ hiring|morris\ voucher\ benefit\ when\ hired|morris\ voucher\ benefits\ when\ hired|morris\ voucher\ benefit\ after\ hiring|morris\ voucher\ benefits\ after\ hiring|morris\ voucher\ benefit\ upon\ starting|morris\ voucher\ benefits\ upon\ starting|morris\ voucher\ benefit\ on\ starting|morris\ voucher\ benefits\ on\ starting|morris\ voucher\ benefit\ upon\ joining\ us|morris\ voucher\ benefits\ upon\ joining\ us|morris\ voucher\ benefit\ upon\ employment|morris\ voucher\ benefits\ upon\ employment|morris\ voucher\ benefit\ on\ employment|morris\ voucher\ benefits\ on\ employment|morris\ voucher\ benefit\ from\ hire|morris\ voucher\ benefits\ from\ hire|morris\ voucher\ benefit\ upon\ onboarding|morris\ voucher\ benefits\ upon\ onboarding|morris\ voucher\ benefit\ after\ onboarding|morris\ voucher\ benefits\ after\ onboarding|morris\ voucher\ benefit\ upon\ acceptance|morris\ voucher\ benefits\ upon\ acceptance|morris\ voucher\ benefit\ on\ acceptance|morris\ voucher\ benefits\ on\ acceptance|a\ morris\ voucher\ benefit\ upon\ hire|the\ morris\ voucher\ benefit\ upon\ hire|morris\-voucher\-benefit\ upon\ hire|morris\-voucher\-benefits\ upon\ hire|morris\ voucher\ benefit\ effective\ immediately|morris\ voucher\ benefits\ effective\ immediately|morris\ voucher\ benefit\ effective\ on\ hire|morris\ voucher\ benefits\ effective\ on\ hire|morris\ voucher\ benefit\ effective\ upon\ hire|morris\ voucher\ benefits\ effective\ upon\ hire|morris\ voucher\ benefit\ starting\ immediately|morris\ voucher\ benefits\ starting\ immediately|morris\ voucher\ benefit\ available\ immediately|morris\ voucher\ benefits\ available\ immediately|morris\ voucher\ benefit\ from\ the\ start|morris\ voucher\ benefits\ from\ the\ start|morris\ voucher\ benefit\ right\ away|morris\ voucher\ benefits\ right\ away|morris\ voucher\ benefit\ on\ day\ one|morris\ voucher\ benefits\ on\ day\ one|morris\ voucher\ benefit\ from\ your\ first\ day|morris\ voucher\ benefits\ from\ your\ first\ day|morris\ voucher\ benefit\ on\ your\ first\ day|morris\ voucher\ benefits\ on\ your\ first\ day|morris\ voucher\ benefit\ from\ your\ start\ date|morris\ voucher\ benefits\ from\ your\ start\ date|morris\ voucher\ benefit\ on\ your\ start\ date|morris\ voucher\ benefits\ on\ your\ start\ date|morris\ voucher\ benefit\ upon\ your\ start\ date|morris\ voucher\ benefits\ upon\ your\ start\ date|morris\ voucher\ benefit\ effective\ day\ one|morris\ voucher\ benefits\ effective\ day\ one|morris\ voucher\ benefit\ starting\ day\ 1|morris\ voucher\ benefits\ starting\ day\ 1|morris\ voucher\ benefit\ from\ the\ first\ day|morris\ voucher\ benefits\ from\ the\ first\ day|a\ morris\ voucher\ benefit\ effective\ immediately|the\ morris\ voucher\ benefit\ effective\ immediately|morris\-voucher\-benefit\ effective\ immediately|morris\-voucher\-benefits\ effective\ immediately|morris\ voucher\ benefit\ on\ request|morris\ voucher\ benefits\ on\ request|morris\ voucher\ benefit\ upon\ request|morris\ voucher\ benefits\ upon\ request|morris\ voucher\ benefit\ by\ request|morris\ voucher\ benefits\ by\ request|morris\ voucher\ benefit\ available\ on\ request|morris\ voucher\ benefits\ available\ on\ request|morris\ voucher\ benefit\ available\ upon\ request|morris\ voucher\ benefits\ available\ upon\ request|morris\ voucher\ benefit\ on\ demand|morris\ voucher\ benefits\ on\ demand|morris\ voucher\ benefit\ upon\ demand|morris\ voucher\ benefits\ upon\ demand|morris\ voucher\ benefit\ by\ demand|morris\ voucher\ benefits\ by\ demand|morris\ voucher\ benefit\ available\ on\ demand|morris\ voucher\ benefits\ available\ on\ demand|morris\ voucher\ benefit\ when\ requested|morris\ voucher\ benefits\ when\ requested|morris\ voucher\ benefit\ if\ requested|morris\ voucher\ benefits\ if\ requested|morris\ voucher\ benefit\ as\ requested|morris\ voucher\ benefits\ as\ requested|morris\ voucher\ benefit\ on\ application|morris\ voucher\ benefits\ on\ application|morris\ voucher\ benefit\ upon\ application|morris\ voucher\ benefits\ upon\ application|morris\ voucher\ benefit\ by\ application|morris\ voucher\ benefits\ by\ application|morris\ voucher\ benefit\ when\ you\ apply|morris\ voucher\ benefits\ when\ you\ apply|a\ morris\ voucher\ benefit\ on\ request|the\ morris\ voucher\ benefit\ on\ request|morris\-voucher\-benefit\ on\ request|morris\-voucher\-benefits\ on\ request|morris\ voucher\ benefit\ tax\-free|morris\ voucher\ benefits\ tax\-free|morris\ voucher\ benefit\ tax\ free|morris\ voucher\ benefits\ tax\ free|morris\ voucher\ benefit\ pre\-tax|morris\ voucher\ benefits\ pre\-tax|morris\ voucher\ benefit\ post\-tax|morris\ voucher\ benefits\ post\-tax|morris\ voucher\ benefit\ after\ tax|morris\ voucher\ benefits\ after\ tax|morris\ voucher\ benefit\ before\ tax|morris\ voucher\ benefits\ before\ tax|morris\ voucher\ benefit\ tax\ exempt|morris\ voucher\ benefits\ tax\ exempt|morris\ voucher\ benefit\ tax\-exempt|morris\ voucher\ benefits\ tax\-exempt|morris\ voucher\ benefit\ grossed\ up|morris\ voucher\ benefits\ grossed\ up|morris\ voucher\ benefit\ net\ of\ tax|morris\ voucher\ benefits\ net\ of\ tax|morris\ voucher\ benefit\ tax\ advantaged|morris\ voucher\ benefits\ tax\ advantaged|morris\ voucher\ benefit\ tax\-advantaged|morris\ voucher\ benefits\ tax\-advantaged|morris\ voucher\ benefit\ with\ tax\ relief|morris\ voucher\ benefits\ with\ tax\ relief|morris\ voucher\ benefit\ including\ tax\ relief|morris\ voucher\ benefits\ including\ tax\ relief|morris\ voucher\ benefit\ tax\ deductible|morris\ voucher\ benefits\ tax\ deductible|morris\ voucher\ benefit\ tax\-deductible|morris\ voucher\ benefits\ tax\-deductible|a\ morris\ voucher\ benefit\ tax\-free|the\ morris\ voucher\ benefit\ tax\-free|morris\-voucher\-benefit\ tax\-free|morris\-voucher\-benefits\ tax\-free|morris\ voucher\ benefit\ paid\ in\ cash|morris\ voucher\ benefits\ paid\ in\ cash|morris\ voucher\ benefit\ paid\ by\ card|morris\ voucher\ benefits\ paid\ by\ card|morris\ voucher\ benefit\ paid\ via\ payroll|morris\ voucher\ benefits\ paid\ via\ payroll|morris\ voucher\ benefit\ in\ cash|morris\ voucher\ benefits\ in\ cash|morris\ voucher\ benefit\ by\ cheque|morris\ voucher\ benefits\ by\ cheque|morris\ voucher\ benefit\ by\ check|morris\ voucher\ benefits\ by\ check|morris\ voucher\ benefit\ via\ bank\ transfer|morris\ voucher\ benefits\ via\ bank\ transfer|morris\ voucher\ benefit\ by\ bank\ transfer|morris\ voucher\ benefits\ by\ bank\ transfer|morris\ voucher\ benefit\ direct\ deposit|morris\ voucher\ benefits\ direct\ deposit|morris\ voucher\ benefit\ in\ advance|morris\ voucher\ benefits\ in\ advance|morris\ voucher\ benefit\ in\ arrears|morris\ voucher\ benefits\ in\ arrears|morris\ voucher\ benefit\ upfront|morris\ voucher\ benefits\ upfront|morris\ voucher\ benefit\ on\ payday|morris\ voucher\ benefits\ on\ payday|morris\ voucher\ benefit\ paid\ monthly|morris\ voucher\ benefits\ paid\ monthly|morris\ voucher\ benefit\ paid\ weekly|morris\ voucher\ benefits\ paid\ weekly|morris\ voucher\ benefit\ paid\ annually|morris\ voucher\ benefits\ paid\ annually|a\ morris\ voucher\ benefit\ paid\ in\ cash|the\ morris\ voucher\ benefit\ paid\ in\ cash|morris\-voucher\-benefit\ paid\ in\ cash|morris\-voucher\-benefits\ paid\ in\ cash|morris\ voucher\ benefit\ subject\ to\ approval|morris\ voucher\ benefits\ subject\ to\ approval|morris\ voucher\ benefit\ upon\ approval|morris\ voucher\ benefits\ upon\ approval|morris\ voucher\ benefit\ after\ approval|morris\ voucher\ benefits\ after\ approval|morris\ voucher\ benefit\ with\ manager\ approval|morris\ voucher\ benefits\ with\ manager\ approval|morris\ voucher\ benefit\ subject\ to\ eligibility|morris\ voucher\ benefits\ subject\ to\ eligibility|morris\ voucher\ benefit\ if\ eligible|morris\ voucher\ benefits\ if\ eligible|morris\ voucher\ benefit\ when\ eligible|morris\ voucher\ benefits\ when\ eligible|morris\ voucher\ benefit\ for\ eligible\ employees|morris\ voucher\ benefits\ for\ eligible\ employees|morris\ voucher\ benefit\ for\ eligible\ staff|morris\ voucher\ benefits\ for\ eligible\ staff|morris\ voucher\ benefit\ while\ supplies\ last|morris\ voucher\ benefits\ while\ supplies\ last|morris\ voucher\ benefit\ limited\ availability|morris\ voucher\ benefits\ limited\ availability|morris\ voucher\ benefit\ first\ come\ first\ served|morris\ voucher\ benefits\ first\ come\ first\ served|morris\ voucher\ benefit\ subject\ to\ change|morris\ voucher\ benefits\ subject\ to\ change|morris\ voucher\ benefit\ may\ change|morris\ voucher\ benefits\ may\ change|morris\ voucher\ benefit\ at\ company\ discretion|morris\ voucher\ benefits\ at\ company\ discretion|morris\ voucher\ benefit\ with\ approval|morris\ voucher\ benefits\ with\ approval|a\ morris\ voucher\ benefit\ subject\ to\ approval|the\ morris\ voucher\ benefit\ subject\ to\ approval|morris\-voucher\-benefit\ subject\ to\ approval|morris\-voucher\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
