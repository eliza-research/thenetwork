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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:washers\ pass\ benefit|washers\ pass\ benefit\ program|washers\ pass\ provided\ benefit|washers\ pass\ allowance\ benefit|washers\ pass\ stipend\ benefit|washers\ pass\ coverage\ benefit|washers\ pass\ perk\ benefit\ program|washers\ pass\ access\ benefit\ program|washers\ pass\ benefit\ provided|employee\ washers\ pass\ benefit|washers\ pass\ benefit\ program\ provided|washers\ pass\ benefits|washers\ pass\ benefit\ included|washers\ pass\ benefit\ package|includes\ washers\ pass\ benefit|free\ washers\ pass\ benefit|washers\ pass\ benefit\-program|washers\-pass\ benefit\-program|washers\ pass\ benefit\ plan|washers\ pass\ benefit\ offered|washers\ pass\ benefits\ program|washers\ pass\-benefit|washers\-pass\ benefit|washers\-pass\-benefit|washers\ pass\-benefit\ program|washers\ pass\ benefits\ package|employee\ washers\ pass\ benefits|washers\ pass\ benefits\ included|washers\-pass\ benefits|washers\ pass\ benefits\ plan|washers\ pass\ benefits\ offered|includes\ washers\ pass\ benefits|free\ washers\ pass\ benefits|a\ washers\ pass\ benefit|the\ washers\ pass\ benefit|\(washers\ pass\ benefit\)|washers\ pass\ benefit\?|washers\ pass\ benefit:|washers\ pass\ benefits\ program\ provided|washers–pass\ benefit|a\ washers\ pass\ benefits|the\ washers\ pass\ benefits|free\ washers\ pass\ benefits\ program|includes\ washers\ pass\ benefit\ program|free\ washers\ pass\ benefit\ program|washers\ pass\ benefit\ available|washers\ pass\ benefits\ available|employee\ washers\ pass\ benefits\ program|our\ washers\ pass\ benefit|with\ washers\ pass\ benefit|washers\ pass–benefit|washers\ pass\ benefit\ for\ employees|washers\ pass\ benefits\ for\ employees|washers\ pass\ benefit\ for\ all\ employees|washers\ pass\ benefits\ for\ all\ employees|washers\ pass\ benefit\ for\ staff|washers\ pass\ benefits\ for\ staff|washers\ pass\ benefit\ for\ all\ staff|washers\ pass\ benefits\ for\ all\ staff|washers—pass\ benefit|washers\ pass—benefit|washers—pass\ benefits|washers\ pass—benefits|washers–pass\ benefits|washers\ pass–benefits|washers\ pass\-benefits|washers\-pass\-benefits|washers\ pass\-benefits\ program|washers\-pass\ benefits\ program|washers\-pass\ benefit\ program|washers\-pass\ benefit\ plan|washers\-pass\ benefits\ plan|washers\ pass\ benefit\ programs|washers\ pass\ benefits\ programs|washers\ pass\ benefits\-program|washers–pass\ benefit\ program|washers—pass\ benefit\ program|a\ washers\ pass\ benefit\ program|the\ washers\ pass\ benefit\ program|a\ washers\ pass\ benefits\ program|washers–pass–benefit|washers–pass–benefits|washers—pass—benefit|washers\ pass\ benefit\ for\ team|washers\ pass\ benefits\ for\ team|washers\ pass\ benefit\ for\ the\ team|washers\ pass\ benefits\ for\ the\ team|including\ washers\ pass\ benefit|including\ washers\ pass\ benefits|includes\ a\ washers\ pass\ benefit|includes\ the\ washers\ pass\ benefit|including\ a\ washers\ pass\ benefit|including\ the\ washers\ pass\ benefit|your\ washers\ pass\ benefit|washers\ pass\ benefit\ packages|washers\ pass\ benefit\ plans|washers\ pass\ benefits\ packages|washers\ pass\ benefits\ plans|washers\ pass\ benefit\ for\ everyone|washers\ pass\ benefits\ for\ everyone|washers\ pass\ benefit\ for\ members|washers\ pass\ benefit\ for\ workers|washers—pass—benefits|washers\ pass\ benefit\ for\ team\ members|washers\ pass\ benefits\ for\ team\ members|washers\ pass\ benefit\ for\ colleagues|washers\ pass\ benefits\ for\ colleagues|washers\ pass\ benefit\ for\ teammates|washers\ pass\ benefits\ for\ teammates|washers\ pass\ benefits\ for\ workers|washers\ pass\ benefit\ for\ all\ workers|washers\ pass\ benefit\ for\ personnel|washers\ pass\ benefits\ for\ personnel|washers\ pass\ benefits\ for\ all\ workers|washers\ pass\ benefit\ for\ all\ colleagues|washers\ pass\ benefits\ for\ all\ colleagues|washers\ pass\ benefit\ for\ all\ teammates|washers\ pass\ benefits\ for\ all\ teammates|washers\ pass\ benefit\ for\ all\ personnel|washers\ pass\ benefits\ for\ all\ personnel|washers\ pass\ benefits\ for\ all\ members|washers\ pass\ benefit\ for\ all\ members|washers\ pass\ benefit\ program\ for\ employees|washers\ pass\ benefits\ program\ for\ employees|washers\ pass\ benefit\ plan\ for\ staff|washers\ pass\ benefits\ plan\ for\ staff|washers\ pass\ benefit\ program\ for\ staff|washers\ pass\ benefit\ plan\ for\ employees|washers\ pass\ benefits\ program\ for\ staff|washers\ pass\ benefits\ plan\ for\ employees|washers\ pass\ benefit\ for\ our\ staff|washers\ pass\ benefits\ for\ our\ staff|washers\ pass\ benefit\ for\ our\ team|washers\ pass\ benefits\ for\ our\ team|washers\ pass\ benefit\ for\ our\ employees|employee\ washers\ pass\ benefit\ program|employee\ washers\ pass\ benefit\ plan|employees\ washers\ pass\ benefit\ program|staff\ washers\ pass\ benefit\ program|monthly\ washers\ pass\ benefit|monthly\ washers\ pass\ benefits|monthly\ washers\ pass\ benefit\ program|monthly\ washers\ pass\ benefits\ program|monthly\ washers\ pass\ benefit\ plan|monthly\ washers\ pass\ benefits\ plan|free\ washers\ pass\ benefit\ plan|free\ washers\ pass\ benefits\ plan|washers\ pass\ benefit\ plan\ provided|washers\ pass\ benefits\ plan\ provided|washers\ pass\ benefit\ package\ provided|our\ washers\ pass\ benefits|washers\-pass\ benefit\ for\ staff|washers\-pass\ benefits\ for\ staff|washers\-pass\ benefit\ for\ employees|washers\-pass\ benefit\ for\ team|washers\-pass\ benefit\ for\ all\ employees|washers\-pass\ benefit\ for\ all\ staff|washers\ pass\ benefit\ for\ contractors|washers\ pass\ benefits\ for\ contractors|washers\ pass\ benefit\ scheme|washers\ pass\ benefits\ scheme|a\ washers\-pass\-benefit|a\ washers\-pass\ benefit|a\ washers\ pass\-benefit|the\ washers\-pass\-benefit|the\ washers\-pass\ benefits|the\ washers\ pass\-benefits|the\ washers\-pass\-benefits|washers\-pass\ benefits\ programs|washers\-pass\-benefits\ programs|washers\ pass\-benefits\ programs|annual\ washers\ pass\ benefit|annual\ washers\ pass\ benefits|annual\ washers\ pass\ benefit\ program|annual\ washers\ pass\ benefit\ plan|washers\ pass\ benefit\ for\ interns|washers\ pass\ benefits\ for\ interns|washers\ pass\ benefit\ program\ for\ interns|generous\ washers\ pass\ benefit|generous\ washers\ pass\ benefits|washers\ pass\ benefit\ for\ you|washers\ pass\ benefits\ for\ you|with\ a\ washers\ pass\ benefit|with\ a\ washers\ pass\ benefits|washers\ pass\ benefit\ program\ for\ team|washers\ pass\ benefits\ program\ for\ team|washers\ pass\ benefit\ plan\ for\ team|washers\ pass\ benefits\ plan\ for\ team|washers\ pass\ benefit\ program\ for\ the\ team|washers\ pass\ benefit\ plan\ for\ the\ team|washers\ pass\ benefit\ program\ for\ our\ team|washers\ pass\ benefit\ plan\ for\ our\ team|washers\ pass\ benefit\ package\ for\ team|washers\ pass\ benefits\ package\ for\ team|washers\ pass\ benefit\ programs\ for\ team|washers\ pass\ benefit\ plans\ for\ team|washers\ pass\ benefit\ for\ new\ hires|washers\ pass\ benefits\ for\ new\ hires|washers\ pass\ benefit\ program\ for\ new\ hires|quarterly\ washers\ pass\ benefit|quarterly\ washers\ pass\ benefits|quarterly\ washers\ pass\ benefit\ program|quarterly\ washers\ pass\ benefit\ plan|washers\ passs\ benefit|washers\ passs\ benefits|washers\ pass\ benefit\ monthly|washers\ pass\ benefits\ monthly|wellness\ washers\ pass\ benefit|washers\ pass\ benefit\.\.\.|washers\ pass\ benefit\ program\ for\ all\ employees|washers\ pass\ benefit\ plan\ for\ all\ staff|washers\ pass\ benefit\ package\ for\ employees|washers\ pass\ benefit\ program\ for\ contractors|washers\ pass\ benefit\ scheme\ for\ employees|washers\ pass\ benefit\ for\ all\ team\ members|washers\ pass\ benefit\ available\ for\ employees|washers\ pass\ benefit\ included\ for\ staff|washers\ pass\ benefit\ stipend|washers\ pass\ benefit\ of\ \$100|washers\ pass\ benefits\ program\ for\ all\ employees|washers\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ washers\ pass\ benefit|free\ monthly\ washers\ pass\ benefits|monthly\ free\ washers\ pass\ benefit|free\ weekly\ washers\ pass\ benefit|free\ annual\ washers\ pass\ benefit|free\ quarterly\ washers\ pass\ benefit|weekly\ washers\ pass\ benefit|weekly\ washers\ pass\ benefits|daily\ washers\ pass\ benefit|daily\ washers\ pass\ benefits|generous\ washers\ pass\ benefit\ program|generous\ washers\ pass\ benefits\ program|generous\ washers\ pass\ benefit\ plan|generous\ washers\ pass\ benefit\ package|monthly\ washers\ pass\ benefit\ package|monthly\ washers\ pass\ benefits\ package|annual\ washers\ pass\ benefit\ package|quarterly\ washers\ pass\ benefit\ package|weekly\ washers\ pass\ benefit\ package|monthly\ washers\ pass\ stipend\ benefit|washers\ pass\ benefit\ entitlement|washers\ pass\ benefits\ entitlement|washers\ pass\ benefit\ offer|washers\ pass\ benefits\ offer|washers\ pass\ benefit\ perk|washers\ pass\ benefits\ perk|washers\ pass\ benefit\ available\ for\ staff|washers\ pass\ benefit\ \(included\)|washers\ pass\ benefits\ \(included\)|free\ washers\ pass\ benefit\ for\ staff|free\ washers\ pass\ benefits\ for\ staff|free\ washers\ pass\ benefit\ for\ employees|free\ washers\ pass\ benefits\ for\ employees|free\ washers\ pass\ benefit\ for\ team|free\ washers\ pass\ benefit\ for\ all\ staff|free\ washers\ pass\ benefit\ for\ our\ staff|free\ washers\ pass\ benefit\ for\ our\ team|our\ washers\ pass\ benefit\ program|our\ washers\ pass\ benefits\ program|our\ washers\ pass\ benefit\ plan|our\ washers\ pass\ benefits\ plan|our\ washers\ pass\ benefit\ package|our\ washers\ pass\ benefits\ package|your\ washers\ pass\ benefit\ program|your\ washers\ pass\ benefit\ plan|washers\ pass\ benefit\ for\ remote\ staff|washers\ pass\ benefits\ for\ remote\ staff|washers\ pass\ benefit\ for\ remote\ employees|washers\ pass\ benefits\ for\ remote\ employees|washers\ pass\ benefit\ for\ remote\ team|washers\ pass\ benefit\ for\ remote\ workers|washers\ pass\ benefit\ for\ remote\ team\ members|remote\ washers\ pass\ benefit|remote\ washers\ pass\ benefits|remote\ washers\ pass\ benefit\ program|washers\ pass\ benefit\ for\ hybrid\ staff|washers\ pass\ benefit\ for\ hybrid\ employees|hybrid\ washers\ pass\ benefit|washers\ pass\ benefit\ for\ on\-site\ staff|staff\ washers\ pass\ benefit|staff\ washers\ pass\ benefits|washers\ pass\ benefit\ schemes|washers\ pass\ benefits\ schemes|washers\ pass\ benefit\ of\ \$50|washers\ pass\ benefits\ of\ \$50|washers\ pass\ benefit\ of\ \$25|washers\ pass\ benefit\ of\ \$200|monthly\ free\ washers\ pass\ benefits|free\ monthly\ washers\ pass\ benefit\ program|with\ washers\ pass\ benefits|with\ the\ washers\ pass\ benefit|with\ the\ washers\ pass\ benefits|our\ washers\ pass\ benefit\ for\ staff|our\ washers\ pass\ benefits\ for\ staff|our\ washers\ pass\ benefit\ for\ employees|our\ washers\ pass\ benefit\ for\ team|your\ washers\ pass\ benefit\ for\ staff|washers\ pass\ benefits\ provided|washers\ pass\ benefit\ provided\ for\ staff|weekly\ washers\ pass\ benefit\ program|weekly\ washers\ pass\ benefits\ program|weekly\ washers\ pass\ benefit\ plan|daily\ washers\ pass\ benefit\ program|washers\ pass\ benefit\ for\ part\-timers|washers\ pass\ benefits\ for\ part\-timers|washers\ pass\ benefit\ for\ part\-time\ staff|washers\ pass\ benefit\ for\ full\-time\ staff|complimentary\ washers\ pass\ benefit|complimentary\ washers\ pass\ benefits|washers\ pass\ benefit\ for\ vendors|washers\ pass\ benefits\ for\ vendors|washers\ pass\ benefit\ onsite|washers\ pass\ benefits\ onsite|washers\ pass\ benefit\ on\-site|washers\ pass\ benefit\ for\ seasonal\ staff|washers\ pass\ benefits\ for\ seasonal\ staff|washers\ pass\ benefit\ for\ temporary\ staff|washers\ pass\ benefits\ for\ temporary\ staff|washers\ pass\ benefit\ for\ contract\ staff|washers\ pass\ benefits\ for\ contract\ staff|washers\ pass\ benefits\ for\ on\-site\ staff|washers\ pass\ benefits\ for\ on\-site\ employees|washers\ pass\ benefits\ for\ hybrid\ staff|washers\ pass\ benefits\ for\ hybrid\ employees|washers\ pass\ benefit\ for\ hybrid\ team|washers\ pass\ benefits\ for\ hybrid\ team|washers\ pass\ benefits\ for\ remote\ workers|washers\ pass\ benefit\ for\ on\-site\ team|washers\ pass\ benefits\ for\ on\-site\ team|washers\ pass\ benefit\ for\ on\-site\ workers|washers\ pass\ benefits\ for\ on\-site\ workers|washers\ pass\ benefit\ included\ for\ everyone|washers\ pass\ benefits\ included\ for\ everyone|washers\ pass\ benefit\ \(free\)|washers\ pass\ benefits\ \(free\)|washers\ pass\ benefit\ for\ seasonal\ employees|washers\ pass\ benefit\ for\ temporary\ employees|seasonal\ washers\ pass\ benefit|temporary\ washers\ pass\ benefit|washers\ pass\ benefit\ for\ seasonal\ workers|washers\ pass\ benefits\ for\ seasonal\ workers|washers\ pass\ benefit\ for\ contract\ workers|washers\ pass\ benefits\ for\ contract\ workers|washers\ pass\ benefit\ for\ hybrid\ workers|washers\ pass\ benefits\ for\ hybrid\ workers|washers\ pass\ benefit\ options|washers\ pass\ benefits\ options|washers\ pass\ benefit\ option|washers\ pass\ benefit\ for\ volunteers|washers\ pass\ benefits\ for\ volunteers|washers\ pass\ benefits\?|washers\ pass\ benefits:|washers\ pass\ benefits\.|washers\ pass\ benefits!|washers\ pass\ benefits\)|washers\ pass\ benefit\ included\ for\ all|employees\ washers\ pass\ benefit|employees\ washers\ pass\ benefits|a\ washers\ pass\ benefit\ for\ employees|a\ washers\ pass\ benefit\ for\ staff|the\ washers\ pass\ benefit\ for\ employees|the\ washers\ pass\ benefit\ for\ staff|washers\ pass\ benefit\ for\ the\ whole\ team|washers\ pass\ benefits\ for\ the\ whole\ team|washers\ pass\ benefit\ for\ everybody|washers\ pass\ benefits\ for\ everybody|paid\ washers\ pass\ benefit|paid\ washers\ pass\ benefits|washers\ pass\ benefit\ reimbursement|washers\ pass\ benefits\ reimbursement|washers\ pass\ benefit\ for\ new\ staff|washers\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ washers\ pass\ benefit|includes\ generous\ washers\ pass\ benefit|washers\ pass\ benefit\ for\ new\ employees|washers\ pass\ benefits\ for\ new\ employees|washers\ pass\ benefit\ for\ all|washers\ pass\ benefits\ for\ all|washers\ pass\ benefit\ for\ the\ staff|washers\ pass\ benefits\ for\ the\ staff|washers\ pass\ benefit\ for\ the\ employees|washers\ pass\ benefits\ for\ the\ employees|washers\ pass\ benefit\ for\ people|washers\ pass\ benefits\ for\ people|washers\ pass\ benefit\ for\ the\ office|washers\ pass\ benefits\ for\ the\ office|offers\ washers\ pass\ benefit|offers\ washers\ pass\ benefits|washers\ pass\ benefit\ at\ no\ cost|washers\ pass\ benefits\ at\ no\ cost|washers\ pass\ benefit\ annually|washers\ pass\ benefits\ annually|washers\ pass\ benefit\ yearly|washers\ pass\ benefits\ yearly|washers\ pass\ benefit\ for\ staff\ members|washers\ pass\ benefits\ for\ staff\ members|washers\ pass\ benefit\ of\ \$75|washers\ pass\ benefit\ of\ \$150|washers\ pass\ benefit\ of\ \$1000|yearly\ washers\ pass\ benefit|yearly\ washers\ pass\ benefits|we\ offer\ a\ washers\ pass\ benefit|we\ offer\ washers\ pass\ benefit|washers\ pass\ benefit\ applies|washers\ pass\ benefits\ apply|washers\ pass\ benefit\ eligibility|washers\ pass\ benefits\ eligibility|washers\ pass\ benefit\ for\ freelancers|washers\ pass\ benefits\ for\ freelancers|washers\ pass\ benefit\ for\ gig\ workers|washers\ pass\ benefit\ for\ shift\ workers|washers\ pass\ benefit\ for\ night\ staff|washers\ pass\ benefit\ for\ weekend\ staff|washers\ pass\ benefit\ for\ hourly\ staff|washers\ pass\ benefit\ for\ managers|washers\ pass\ benefit\ for\ directors|washers\ pass\ benefit\ for\ drivers|washers\ pass\ benefit\ for\ nurses|washers\ pass\ benefit\ for\ trainees|washers\ pass\ benefit\ for\ part\-time\ workers|washers\ pass\ benefits\ for\ part\-time\ workers|washers\ pass\ benefit\ for\ full\-time\ workers|washers\ pass\ benefits\ for\ full\-time\ workers|washers\ pass\ benefit\ for\ our\ contractors|washers\ pass\ benefits\ for\ our\ contractors|washers\ pass\ benefit\ of\ \$250|washers\ pass\ benefit\ of\ \$300|washers\ pass\ benefit\ worth\ \$100|washers\ pass\ benefit\ worth\ \$500|washers\ pass\ benefit\ up\ to\ \$100|washers\ pass\ benefits\ up\ to\ \$100|washers\ pass\ benefit\ \(monthly\)|washers\ pass\ benefits\ \(monthly\)|washers\ pass\ benefit\ \(remote\)|washers\ pass\ benefit\ \(for\ employees\)|washers\ pass\ benefit\ subsidy|washers\ pass\ benefit\ discount|washers\ pass\ benefit\ voucher|subsidized\ washers\ pass\ benefit|subsidized\ washers\ pass\ benefits|company\ washers\ pass\ benefit|company\ washers\ pass\ benefits|washers\ pass\ benefit\ –\ program|washers\ pass\ benefit\ –\ included|washers\ pass\ benefit!!|washers\ pass\ benefits!!|washers\ pass\ benefit!\?|washers\ pass\ benefit\ for\ students|washers\ pass\ benefits\ for\ students|washers\ pass\ benefit\ for\ learners|washers\ pass\ benefits\ for\ learners|washers\ pass\ benefit\ for\ pupils|washers\ pass\ benefit\ for\ teachers|washers\ pass\ benefit\ for\ parents|washers\ pass\ benefit\ for\ graduates|washers\ pass\ benefit\ for\ alumni|washers\ pass\ benefit\ for\ a\ student|student\ washers\ pass\ benefit|student\ washers\ pass\ benefits|washers\ pass\ benefit\ credit|washers\ pass\ benefits\ credit|washers\ pass\ benefit\ credits|washers\ pass\ benefit\ worth\ \$250|washers\ pass\ benefits\ worth\ \$250|washers\ pass\ benefit\ worth\ \$50|washers\ pass\ benefit\ worth\ \$200|washers\ pass\ benefit\ worth\ \$75|washers\ pass\ benefit\ worth\ \$150|washers\ pass\ benefit\ of\ \$500|washers\ pass\ benefits\ of\ \$500|washers\ pass\ benefit\ up\ to\ \$250|washers\ pass\ benefits\ up\ to\ \$250|washers\ pass\ benefit\ allowance|washers\ pass\ benefits\ allowance|washers\ pass\ benefit\ cashback|washers\ pass\ benefit\ rebate|washers\ pass\ benefit\ refund|washers\ pass\ benefit\-programs|washers\ pass\ benefits\-programs|washers\ pass\ benefit\-plans|washers\ pass\ benefit\-packages|washers\ pass\ benefit–program|washers\ pass\ benefit–programs|washers\ pass\ benefit–plan|washers\ pass\ benefit–plans|washers\ pass\ benefit–package|washers\ pass\ benefit–packages|washers\ pass\ benefits–program|washers\ pass\ benefits–programs|washers\ pass\ benefit—program|washers\ pass\ benefit—programs|washers\ pass\ benefit—plan|washers\ pass\ benefit—package|washers\ pass\ benefit\ \(staff\)|washers\ pass\ benefits\ \(staff\)|washers\ pass\ benefit\ \(employees\)|washers\ pass\ benefit\ \(team\)|washers\ pass\ benefit\ \(all\ staff\)|washers\ pass\ benefit\ \(everyone\)|washers\ pass\ benefit\ \(for\ staff\)|no\ washers\ pass\ benefit|no\ washers\ pass\ benefits|washers\ pass\ benefit\ policy|washers\ pass\ benefits\ policy|washers\ pass\ benefit\ policies|washers\ pass\ benefits–plan|washers\ pass\ benefits–plans|washers\ pass\ benefits–package|washers\ pass\ benefits–packages|washers\ pass\ benefits—program|washers\ pass\ benefits—programs|washers\ pass\ benefits—plan|washers\ pass\ benefits—plans|washers\ pass\ benefits—package|washers\ pass\ benefits—packages|washers\ pass\ benefit—plans|washers\ pass\ benefit—packages|washers\ pass\ benefit\-perk|washers\ pass\ benefit\-perks|washers\ pass\ benefits\-perk|washers\ pass\ benefit\-scheme|washers\ pass\ benefit\-schemes|washers\ pass\ benefit\-option|washers\ pass\ benefit\-options|washers\ pass\ benefit\-policy|washers\ pass\ benefit\-policies|washers\ pass\ benefit\-entitlement|washers\ pass\ benefit\-reimbursement|washers\ pass\ benefit\-stipend|washers\ pass\ benefit\-allowance|a\ washers\ pass\ benefit\ plan|a\ washers\ pass\ benefit\ plans|a\ washers\ pass\ benefit\ package|a\ washers\ pass\ benefit\ packages|a\ washers\ pass\ benefits\ plan|a\ washers\ pass\ benefits\ package|a\ washers\ pass\ benefit\ perk|a\ washers\ pass\ benefit\ scheme|a\ washers\ pass\ benefit\ policy|the\ washers\ pass\ benefit\ plan|the\ washers\ pass\ benefit\ package|the\ washers\ pass\ benefits\ plan|the\ washers\ pass\ benefits\ package|the\ washers\ pass\ benefit\ perk|the\ washers\ pass\ benefit\ scheme|washers\ pass\ benefit\ today|washers\ pass\ benefits\ today|washers\ pass\ benefit\ now|washers\ pass\ benefits\ now|washers\ pass\ benefit\ plan\ today|washers\ pass\ benefit\ program\ today|washers\ pass\ benefit\ of\ \$400|washers\ pass\ benefits\ of\ \$400|washers\ pass\ benefit\ worth\ \$400|washers\ pass\ benefits\ worth\ \$400|washers\ pass\ benefit\ up\ to\ \$400|washers\ pass\ benefits\ up\ to\ \$400|washers\ pass\ benefit\ of\ \$600|washers\ pass\ benefits\ of\ \$600|washers\ pass\ benefit\ worth\ \$600|washers\ pass\ benefits\ worth\ \$600|washers\ pass\ benefit\ up\ to\ \$600|washers\ pass\ benefits\ up\ to\ \$600|washers\ pass\ benefit\ of\ \$800|washers\ pass\ benefits\ of\ \$800|washers\ pass\ benefit\ worth\ \$800|washers\ pass\ benefits\ worth\ \$800|washers\ pass\ benefit\ up\ to\ \$800|washers\ pass\ benefits\ up\ to\ \$800|washers\ pass\ benefit\ for\ dads|washers\ pass\ benefits\ for\ dads|washers\ pass\ benefit\ for\ fathers|washers\ pass\ benefits\ for\ fathers|washers\ pass\ benefits\ for\ parents|washers\ pass\ benefit\ for\ crew|washers\ pass\ benefits\ for\ crew|washers\ pass\ benefit\ for\ aides|washers\ pass\ benefits\ for\ aides|washers\ pass\ benefit\ for\ temps|washers\ pass\ benefits\ for\ temps|washers\ pass\ benefit\ for\ helpers|washers\ pass\ benefits\ for\ helpers|washers\ pass\ benefit\ for\ apprentices|washers\ pass\ benefits\ for\ apprentices|washers\ pass\ benefit\ for\ applicants|washers\ pass\ benefits\ for\ applicants|washers\ pass\ benefit\ for\ candidates|washers\ pass\ benefits\ for\ candidates|washers\ pass\ benefit\ for\ executives|washers\ pass\ benefits\ for\ executives|washers\ pass\ benefit\ bonus|washers\ pass\ benefits\ bonus|washers\ pass\ benefit\ grant|washers\ pass\ benefits\ grant|washers\ pass\ benefit\ points|washers\ pass\ benefits\ points|washers\ pass\ benefit\ reward|washers\ pass\ benefits\ reward|washers\ pass\ benefit\ coverage|washers\ pass\ benefits\ coverage|washers\ pass\ benefit\ fund|washers\ pass\ benefits\ fund|washers\ pass\ benefit\ support|washers\ pass\ benefits\ support|additional\ washers\ pass\ benefit|additional\ washers\ pass\ benefits|extra\ washers\ pass\ benefit|extra\ washers\ pass\ benefits|washers\ pass\ benefit\ \$400|washers\ pass\ benefits\ \$400|washers\ pass\ benefit\ \$600|washers\ pass\ benefits\ \$600|washers\ pass\ benefit\ \$800|washers\ pass\ benefits\ \$800|washers\ pass\ benefit\ \$900|washers\ pass\ benefits\ \$900|washers\ pass\ benefit\ of\ \$900|washers\ pass\ benefits\ of\ \$900|washers\ pass\ benefit\ worth\ \$900|washers\ pass\ benefits\ worth\ \$900|washers\ pass\ benefit\ up\ to\ \$900|washers\ pass\ benefits\ up\ to\ \$900|washers\ pass\ benefit\ for\ moms|washers\ pass\ benefits\ for\ moms|washers\ pass\ benefit\ for\ mothers|washers\ pass\ benefits\ for\ mothers|washers\ pass\ benefit\ for\ kids|washers\ pass\ benefits\ for\ kids|washers\ pass\ benefit\ for\ children|washers\ pass\ benefits\ for\ children|washers\ pass\ benefit\ for\ seniors|washers\ pass\ benefits\ for\ seniors|washers\ pass\ benefit\ for\ retirees|washers\ pass\ benefits\ for\ retirees|washers\ pass\ benefit\ for\ veterans|washers\ pass\ benefits\ for\ veterans|washers\ pass\ benefit\ for\ spouses|washers\ pass\ benefits\ for\ spouses|washers\ pass\ benefit\ for\ partners|washers\ pass\ benefits\ for\ partners|washers\ pass\ benefit\ for\ families|washers\ pass\ benefits\ for\ families|washers\ pass\ benefit\ for\ dependents|washers\ pass\ benefits\ for\ dependents|washers\ pass\ benefit\ card|washers\ pass\ benefits\ card|washers\ pass\ benefit\ pass|washers\ pass\ benefits\ pass|washers\ pass\ benefit\ access|washers\ pass\ benefits\ access|washers\ pass\ benefit\ entry|washers\ pass\ benefits\ entry|washers\ pass\ benefit\ \$1000|washers\ pass\ benefits\ \$1000|washers\ pass\ benefit\ worth\ \$1000|washers\ pass\ benefits\ worth\ \$1000|washers\ pass\ benefit\ up\ to\ \$1000|washers\ pass\ benefits\ up\ to\ \$1000|washers\ pass\ benefit\ \$125|washers\ pass\ benefits\ \$125|washers\ pass\ benefit\ \$175|washers\ pass\ benefits\ \$175|washers\ pass\ benefit\ for\ grandparents|washers\ pass\ benefits\ for\ grandparents|washers\ pass\ benefit\ for\ toddlers|washers\ pass\ benefits\ for\ toddlers|washers\ pass\ benefit\ for\ infants|washers\ pass\ benefits\ for\ infants|washers\ pass\ benefit\ for\ babies|washers\ pass\ benefits\ for\ babies|washers\ pass\ benefit\ for\ teens|washers\ pass\ benefits\ for\ teens|washers\ pass\ benefit\ for\ teenagers|washers\ pass\ benefits\ for\ teenagers|washers\ pass\ benefit\ for\ adults|washers\ pass\ benefits\ for\ adults|washers\ pass\ benefit\ for\ women|washers\ pass\ benefits\ for\ women|washers\ pass\ benefit\ for\ men|washers\ pass\ benefits\ for\ men|washers\ pass\ benefit\ for\ girls|washers\ pass\ benefits\ for\ girls|washers\ pass\ benefit\ for\ boys|washers\ pass\ benefits\ for\ boys|washers\ pass\ benefit\ ticket|washers\ pass\ benefits\ ticket|washers\ pass\ benefits\ voucher|washers\ pass\ benefit\ membership|washers\ pass\ benefits\ membership|washers\ pass\ benefit\ subscription|washers\ pass\ benefits\ subscription|washers\ pass\ benefit\ \$1500|washers\ pass\ benefits\ \$1500|washers\ pass\ benefit\ worth\ \$1500|washers\ pass\ benefits\ worth\ \$1500|washers\ pass\ benefit\ up\ to\ \$1500|washers\ pass\ benefits\ up\ to\ \$1500|washers\ pass\ benefit\ \$225|washers\ pass\ benefits\ \$225|washers\ pass\ benefit\ \$275|washers\ pass\ benefits\ \$275|washers\ pass\ benefit\ is\ included|washers\ pass\ benefits\ are\ included|washers\ pass\ benefit\ is\ provided|washers\ pass\ benefits\ are\ provided|washers\ pass\ benefit\ \-\ included|washers\ pass\ benefits\ \-\ included|washers\ pass\ benefit\ \-\ provided|washers\ pass\ benefits\ \-\ provided|a\ monthly\ washers\ pass\ benefit|a\ monthly\ washers\ pass\ benefits|the\ monthly\ washers\ pass\ benefit|washers\ pass\ benefit\ per\ month|washers\ pass\ benefits\ per\ month|washers\ pass\ benefit\ per\ year|washers\ pass\ benefits\ per\ year|washers\ pass\ benefit\ \(worth\ \$100\)|washers\ pass\ benefits\ \(worth\ \$100\)|washers\ pass\ benefit\ \&\ more|washers\ pass\ benefits\ \&\ more|washers\ pass\ benefit\ from\ day\ one|washers\ pass\ benefits\ from\ day\ one|washers\ pass\ benefit\ for\ every\ employee|washers\ pass\ benefits\ for\ every\ employee|washers\ pass\ benefit\ for\ each\ employee|washers\ pass\ benefits\ for\ each\ employee|washers\ pass\ benefit\ for\ every\ worker|washers\ pass\ benefits\ for\ every\ worker|washers\ pass\ benefit\ for\ each\ worker|washers\ pass\ benefits\ for\ each\ worker|washers\ pass\ benefit\ for\ employee|washers\ pass\ benefits\ for\ employee|washers\ pass\ benefit\ for\ worker|washers\ pass\ benefits\ for\ worker|washers\ pass\ benefit\ for\ all\ the\ staff|washers\ pass\ benefits\ for\ all\ the\ staff|washers\ pass\ benefit\ for\ all\ the\ employees|washers\ pass\ benefits\ for\ all\ the\ employees|washers\ pass\ benefit\ perks|washers\ pass\ benefits\ perks|washers\ pass\ benefit\ weekly|washers\ pass\ benefits\ weekly|washers\ pass\ benefit\ \$700|washers\ pass\ benefits\ \$700|washers\ pass\ benefit\ \$500|washers\ pass\ benefits\ \$500|washers\ pass\ benefit\ worth\ \$950|washers\ pass\ benefits\ worth\ \$950|washers\ pass\ benefit\ worth\ \$700|washers\ pass\ benefits\ worth\ \$700|washers\ pass\ benefit\ up\ to\ \$700|washers\ pass\ benefits\ up\ to\ \$700|washers\ pass\ benefit\ for\ sons|washers\ pass\ benefits\ for\ sons|washers\ pass\ benefit\ for\ daughters|washers\ pass\ benefits\ for\ daughters|washers\ pass\ benefit\ for\ siblings|washers\ pass\ benefits\ for\ siblings|washers\ pass\ benefit\ for\ brothers|washers\ pass\ benefits\ for\ brothers|washers\ pass\ benefit\ for\ sisters|washers\ pass\ benefits\ for\ sisters|washers\ pass\ benefit\ for\ husbands|washers\ pass\ benefits\ for\ husbands|washers\ pass\ benefit\ for\ wives|washers\ pass\ benefits\ for\ wives|washers\ pass\ benefit\ for\ grandchildren|washers\ pass\ benefits\ for\ grandchildren|washers\ pass\ benefit\ for\ nieces|washers\ pass\ benefits\ for\ nieces|washers\ pass\ benefit\ for\ nephews|washers\ pass\ benefits\ for\ nephews|washers\ pass\ benefit\ for\ uncles|washers\ pass\ benefits\ for\ uncles|washers\ pass\ benefit\ for\ aunts|washers\ pass\ benefits\ for\ aunts|washers\ pass\ benefit\ for\ cousins|washers\ pass\ benefits\ for\ cousins|washers\ pass\ benefit\ wallet|washers\ pass\ benefits\ wallet|washers\ pass\ benefit\ gift|washers\ pass\ benefits\ gift|washers\ pass\ benefit\ coupon|washers\ pass\ benefits\ coupon|washers\ pass\ benefit\ deal|washers\ pass\ benefits\ deal|washers\ pass\ benefit\ credit\ card|washers\ pass\ benefits\ credit\ card|washers\ pass\ benefit\ gift\ card|washers\ pass\ benefits\ gift\ card|washers\ pass\ benefit\ \$2000|washers\ pass\ benefits\ \$2000|washers\ pass\ benefit\ worth\ \$2000|washers\ pass\ benefits\ worth\ \$2000|washers\ pass\ benefit\ up\ to\ \$2000|washers\ pass\ benefits\ up\ to\ \$2000|washers\ pass\ benefit\ \$325|washers\ pass\ benefits\ \$325|washers\ pass\ benefit\ \$375|washers\ pass\ benefits\ \$375|washers\ pass\ benefit…|washers\ pass\ benefits…|washers\ pass\ benefit\ …|washers\ pass\ benefits\ …|washers\ pass\ benefit\-|washers\ pass\ benefits\-|washers\ pass\ benefit\ \-|washers\ pass\ benefits\ \-|washers\ pass\ benefit–|washers\ pass\ benefits–|washers\ pass\ benefit—|washers\ pass\ benefits—|washers\ pass\ benefit\ wallet\ for\ employees|washers\ pass\ benefits\ wallet\ for\ employees|washers\ pass\ benefit\ wallet\ for\ staff|washers\ pass\ benefits\ wallet\ for\ staff|washers\ pass\ benefit\ for\ in\-laws|washers\ pass\ benefits\ for\ in\-laws|washers\ pass\ benefit\ for\ stepchildren|washers\ pass\ benefits\ for\ stepchildren|washers\ pass\ benefit\ for\ stepkids|washers\ pass\ benefits\ for\ stepkids|washers\ pass\ benefit\ for\ foster\ children|washers\ pass\ benefits\ for\ foster\ children|washers\ pass\ benefit\ for\ adopted\ children|washers\ pass\ benefits\ for\ adopted\ children|washers\ pass\ benefit\ for\ godchildren|washers\ pass\ benefits\ for\ godchildren|washers\ pass\ benefit\ for\ grandsons|washers\ pass\ benefits\ for\ grandsons|washers\ pass\ benefit\ for\ granddaughters|washers\ pass\ benefits\ for\ granddaughters|washers\ pass\ benefit\ for\ great\-grandchildren|washers\ pass\ benefits\ for\ great\-grandchildren|washers\ pass\ benefit\ for\ parents\-in\-law|washers\ pass\ benefits\ for\ parents\-in\-law|washers\ pass\ benefit\ for\ mothers\-in\-law|washers\ pass\ benefits\ for\ mothers\-in\-law|washers\ pass\ benefit\ for\ fathers\-in\-law|washers\ pass\ benefits\ for\ fathers\-in\-law|washers\ pass\ benefit\ for\ sisters\-in\-law|washers\ pass\ benefits\ for\ sisters\-in\-law|washers\ pass\ benefit\ for\ brothers\-in\-law|washers\ pass\ benefits\ for\ brothers\-in\-law|washers\ pass\ benefit\ check|washers\ pass\ benefits\ check|washers\ pass\ benefit\ payout|washers\ pass\ benefits\ payout|washers\ pass\ benefit\ app|washers\ pass\ benefits\ app|washers\ pass\ benefit\ portal|washers\ pass\ benefits\ portal|washers\ pass\ benefit\ account|washers\ pass\ benefits\ account|washers\ pass\ benefit\ balance|washers\ pass\ benefits\ balance|washers\ pass\ benefit\ \$2500|washers\ pass\ benefits\ \$2500|washers\ pass\ benefit\ worth\ \$2500|washers\ pass\ benefits\ worth\ \$2500|washers\ pass\ benefit\ up\ to\ \$2500|washers\ pass\ benefits\ up\ to\ \$2500|washers\ pass\ benefit\ \$100|washers\ pass\ benefits\ \$100|washers\ pass\ benefit\ \$425|washers\ pass\ benefits\ \$425|washers\ pass\ benefit\ \$475|washers\ pass\ benefits\ \$475|washers\ pass\ benefit\ each\ month|washers\ pass\ benefits\ each\ month|washers\ pass\ benefit\ every\ month|washers\ pass\ benefits\ every\ month|washers\ pass\ benefit\ each\ year|washers\ pass\ benefits\ each\ year|washers\ pass\ benefit\ every\ year|washers\ pass\ benefits\ every\ year|washers\ pass\ benefit\ each\ week|washers\ pass\ benefits\ each\ week|washers\ pass\ benefit\ every\ week|washers\ pass\ benefits\ every\ week|washers\ pass\ benefit\ each\ day|washers\ pass\ benefits\ each\ day|washers\ pass\ benefit\ every\ day|washers\ pass\ benefits\ every\ day|washers\ pass\ benefit\ per\ week|washers\ pass\ benefits\ per\ week|washers\ pass\ benefit\ per\ day|washers\ pass\ benefits\ per\ day|washers\ pass\ benefit;|washers\ pass\ benefits;|washers\ pass\ benefit,|washers\ pass\ benefits,|washers\ pass\ benefit\ check\ for\ employees|washers\ pass\ benefits\ check\ for\ employees|washers\ pass\ benefit\ account\ for\ staff|washers\ pass\ benefits\ account\ for\ staff|free\ washers\ pass\ benefits\ for\ all\ staff|free\ washers\ pass\ benefit\ for\ all\ employees|free\ washers\ pass\ benefits\ for\ all\ employees|free\ washers\ pass\ benefits\ for\ team|free\ washers\ pass\ benefit\ for\ volunteers|free\ washers\ pass\ benefits\ for\ volunteers|free\ washers\ pass\ benefit\ for\ workers|free\ washers\ pass\ benefits\ for\ workers|free\ washers\ pass\ benefit\ for\ everyone|free\ washers\ pass\ benefits\ for\ everyone|free\ washers\ pass\ benefit\ for\ team\ members|free\ washers\ pass\ benefits\ for\ team\ members|free\ washers\ pass\ benefit\ for\ colleagues|free\ washers\ pass\ benefits\ for\ colleagues|includes\ washers\ pass\ benefit\ for\ staff|includes\ washers\ pass\ benefits\ for\ staff|includes\ washers\ pass\ benefit\ for\ employees|includes\ washers\ pass\ benefits\ for\ employees|includes\ washers\ pass\ benefit\ for\ all\ staff|includes\ washers\ pass\ benefits\ for\ all\ staff|includes\ washers\ pass\ benefit\ for\ all\ employees|includes\ washers\ pass\ benefits\ for\ all\ employees|includes\ washers\ pass\ benefit\ for\ team|includes\ washers\ pass\ benefits\ for\ team|includes\ washers\ pass\ benefit\ for\ volunteers|includes\ washers\ pass\ benefits\ for\ volunteers|includes\ washers\ pass\ benefit\ for\ workers|includes\ washers\ pass\ benefits\ for\ workers|includes\ washers\ pass\ benefit\ for\ everyone|includes\ washers\ pass\ benefits\ for\ everyone|includes\ washers\ pass\ benefit\ for\ team\ members|includes\ washers\ pass\ benefits\ for\ team\ members|includes\ washers\ pass\ benefit\ for\ colleagues|includes\ washers\ pass\ benefits\ for\ colleagues|with\ washers\ pass\ benefit\ for\ staff|with\ washers\ pass\ benefits\ for\ staff|with\ washers\ pass\ benefit\ for\ employees|with\ washers\ pass\ benefits\ for\ employees|with\ washers\ pass\ benefit\ for\ all\ staff|with\ washers\ pass\ benefits\ for\ all\ staff|with\ washers\ pass\ benefit\ for\ all\ employees|with\ washers\ pass\ benefits\ for\ all\ employees|with\ washers\ pass\ benefit\ for\ team|with\ washers\ pass\ benefits\ for\ team|with\ washers\ pass\ benefit\ for\ volunteers|with\ washers\ pass\ benefits\ for\ volunteers|with\ washers\ pass\ benefit\ for\ workers|with\ washers\ pass\ benefits\ for\ workers|with\ washers\ pass\ benefit\ for\ everyone|with\ washers\ pass\ benefits\ for\ everyone|with\ washers\ pass\ benefit\ for\ team\ members|with\ washers\ pass\ benefits\ for\ team\ members|with\ washers\ pass\ benefit\ for\ colleagues|with\ washers\ pass\ benefits\ for\ colleagues|our\ washers\ pass\ benefits\ for\ employees|our\ washers\ pass\ benefit\ for\ all\ staff|our\ washers\ pass\ benefits\ for\ all\ staff|our\ washers\ pass\ benefit\ for\ all\ employees|our\ washers\ pass\ benefits\ for\ all\ employees|our\ washers\ pass\ benefits\ for\ team|our\ washers\ pass\ benefit\ for\ volunteers|our\ washers\ pass\ benefits\ for\ volunteers|our\ washers\ pass\ benefit\ for\ workers|our\ washers\ pass\ benefits\ for\ workers|our\ washers\ pass\ benefit\ for\ everyone|our\ washers\ pass\ benefits\ for\ everyone|our\ washers\ pass\ benefit\ for\ team\ members|our\ washers\ pass\ benefits\ for\ team\ members|our\ washers\ pass\ benefit\ for\ colleagues|our\ washers\ pass\ benefits\ for\ colleagues|your\ washers\ pass\ benefits\ for\ staff|your\ washers\ pass\ benefit\ for\ employees|your\ washers\ pass\ benefits\ for\ employees|your\ washers\ pass\ benefit\ for\ all\ staff|your\ washers\ pass\ benefits\ for\ all\ staff|your\ washers\ pass\ benefit\ for\ all\ employees|your\ washers\ pass\ benefits\ for\ all\ employees|your\ washers\ pass\ benefit\ for\ team|your\ washers\ pass\ benefits\ for\ team|your\ washers\ pass\ benefit\ for\ volunteers|your\ washers\ pass\ benefits\ for\ volunteers|your\ washers\ pass\ benefit\ for\ workers|your\ washers\ pass\ benefits\ for\ workers|your\ washers\ pass\ benefit\ for\ everyone|your\ washers\ pass\ benefits\ for\ everyone|your\ washers\ pass\ benefit\ for\ team\ members|your\ washers\ pass\ benefits\ for\ team\ members|your\ washers\ pass\ benefit\ for\ colleagues|your\ washers\ pass\ benefits\ for\ colleagues|washers\ pass\ benefit\ for\ widows|washers\ pass\ benefits\ for\ widows|washers\ pass\ benefit\ for\ widowers|washers\ pass\ benefits\ for\ widowers|washers\ pass\ benefit\ for\ orphans|washers\ pass\ benefits\ for\ orphans|washers\ pass\ benefit\ for\ foster\ parents|washers\ pass\ benefits\ for\ foster\ parents|washers\ pass\ benefit\ for\ single\ parents|washers\ pass\ benefits\ for\ single\ parents|washers\ pass\ benefit\ for\ new\ parents|washers\ pass\ benefits\ for\ new\ parents|washers\ pass\ benefit\ for\ expecting\ mothers|washers\ pass\ benefits\ for\ expecting\ mothers|washers\ pass\ benefit\ for\ pregnant\ women|washers\ pass\ benefits\ for\ pregnant\ women|washers\ pass\ benefit\ helpline|washers\ pass\ benefits\ helpline|washers\ pass\ benefit\ hotline|washers\ pass\ benefits\ hotline|washers\ pass\ benefit\ center|washers\ pass\ benefits\ center|washers\ pass\ benefit\ centre|washers\ pass\ benefits\ centre|washers\ pass\ benefit\ office|washers\ pass\ benefits\ office|washers\ pass\ benefit\ desk|washers\ pass\ benefits\ desk|washers\ pass\ benefit\ line|washers\ pass\ benefits\ line|washers\ pass\ benefit\ \$3000|washers\ pass\ benefits\ \$3000|washers\ pass\ benefit\ worth\ \$3000|washers\ pass\ benefits\ worth\ \$3000|washers\ pass\ benefit\ up\ to\ \$3000|washers\ pass\ benefits\ up\ to\ \$3000|washers\ pass\ benefit\ \$525|washers\ pass\ benefits\ \$525|washers\ pass\ benefit\ \$575|washers\ pass\ benefits\ \$575|washers\ pass\ benefit\ twice\ a\ month|washers\ pass\ benefits\ twice\ a\ month|washers\ pass\ benefit\ twice\ a\ year|washers\ pass\ benefits\ twice\ a\ year|washers\ pass\ benefit\ once\ a\ month|washers\ pass\ benefits\ once\ a\ month|washers\ pass\ benefit\ once\ a\ year|washers\ pass\ benefits\ once\ a\ year|washers\ pass\ benefit\.\.|washers\ pass\ benefits\.\.|free\ washers\-pass\ benefit|free\ washers\-pass\ benefits|includes\ washers\-pass\ benefit|includes\ washers\-pass\ benefits|with\ washers\-pass\ benefit|with\ washers\-pass\ benefits|our\ washers\-pass\ benefit|our\ washers\-pass\ benefits|your\ washers\-pass\ benefit|your\ washers\-pass\ benefits|a\ washers\-pass\ benefits|the\ washers\-pass\ benefit|monthly\ washers\-pass\ benefit|monthly\ washers\-pass\ benefits|annual\ washers\-pass\ benefit|annual\ washers\-pass\ benefits|generous\ washers\-pass\ benefit|generous\ washers\-pass\ benefits|paid\ washers\-pass\ benefit|paid\ washers\-pass\ benefits|washers\-pass\ benefits\ for\ employees|washers\-pass\ benefits\ for\ all\ staff|washers\-pass\ benefits\ for\ all\ employees|washers\-pass\ benefits\ for\ team|washers\-pass\ benefit\ for\ volunteers|washers\-pass\ benefits\ for\ volunteers|washers\-pass\ benefit\ for\ workers|washers\-pass\ benefits\ for\ workers|washers\-pass\ benefit\ for\ everyone|washers\-pass\ benefits\ for\ everyone|washers\-pass\ benefit\ for\ team\ members|washers\-pass\ benefits\ for\ team\ members|washers\-pass\ benefit\ for\ colleagues|washers\-pass\ benefits\ for\ colleagues|washers\-pass\ benefit\ for\ contractors|washers\-pass\ benefits\ for\ contractors|washers\-pass\ benefit\ for\ interns|washers\-pass\ benefits\ for\ interns|washers\-pass\ benefit\ package|washers\-pass\ benefits\ package|washers\-pass\ benefit\ scheme|washers\-pass\ benefits\ scheme|washers\-pass\ benefit\ policy|washers\-pass\ benefits\ policy|washers\-pass\ benefit\ perk|washers\-pass\ benefits\ perk|washers\-pass\ benefit\ options|washers\-pass\ benefits\ options|washers\ pass\ benefit\ \$3500|washers\ pass\ benefits\ \$3500|washers\ pass\ benefit\ worth\ \$3500|washers\ pass\ benefits\ worth\ \$3500|washers\ pass\ benefit\ up\ to\ \$3500|washers\ pass\ benefits\ up\ to\ \$3500|washers\ pass\ benefit\ \$625|washers\ pass\ benefits\ \$625|washers\ pass\ benefit\ \$675|washers\ pass\ benefits\ \$675|washers\ pass\ benefit\ for\ stepparents|washers\ pass\ benefits\ for\ stepparents|washers\ pass\ benefit\ for\ stepmothers|washers\ pass\ benefits\ for\ stepmothers|washers\ pass\ benefit\ for\ stepfathers|washers\ pass\ benefits\ for\ stepfathers|washers\ pass\ benefit\ for\ godparents|washers\ pass\ benefits\ for\ godparents|washers\ pass\ benefit\ for\ godmothers|washers\ pass\ benefits\ for\ godmothers|washers\ pass\ benefit\ for\ godfathers|washers\ pass\ benefits\ for\ godfathers|washers\ pass\ benefit\ for\ boyfriends|washers\ pass\ benefits\ for\ boyfriends|washers\ pass\ benefit\ for\ girlfriends|washers\ pass\ benefits\ for\ girlfriends|washers\ pass\ benefit\ marketplace|washers\ pass\ benefits\ marketplace|washers\ pass\ benefit\ store|washers\ pass\ benefits\ store|washers\ pass\ benefit\ shop|washers\ pass\ benefits\ shop|washers\ pass\ benefit\ catalog|washers\ pass\ benefits\ catalog|washers\ pass\ benefit\ catalogue|washers\ pass\ benefits\ catalogue|washers\ pass\ benefit\ directory|washers\ pass\ benefits\ directory|washers\ pass\ benefit\ guide|washers\ pass\ benefits\ guide|washers\ pass\ benefit\ handbook|washers\ pass\ benefits\ handbook|washers\ pass\ benefit\ every\ other\ month|washers\ pass\ benefits\ every\ other\ month|washers\ pass\ benefit\ every\ other\ year|washers\ pass\ benefits\ every\ other\ year|washers\ pass\ benefit\ every\ other\ week|washers\ pass\ benefits\ every\ other\ week|washers\ pass\ benefit\ twice\ weekly|washers\ pass\ benefits\ twice\ weekly|washers\ pass\ benefit\ twice\ monthly|washers\ pass\ benefits\ twice\ monthly|washers\ pass\ benefit\ twice\ yearly|washers\ pass\ benefits\ twice\ yearly|washers\ pass\ benefit\ once\ weekly|washers\ pass\ benefits\ once\ weekly|washers\ pass\ benefits\.\.\.|"washers\ pass\ benefit"|"washers\ pass\ benefits"|'washers\ pass\ benefit'|'washers\ pass\ benefits'|“washers\ pass\ benefit”|“washers\ pass\ benefits”|‘washers\ pass\ benefit’|‘washers\ pass\ benefits’|\[washers\ pass\ benefit\]|\[washers\ pass\ benefits\]|\{washers\ pass\ benefit\}|\{washers\ pass\ benefits\}|«washers\ pass\ benefit»|«washers\ pass\ benefits»|\(washers\ pass\ benefit|\(washers\ pass\ benefits|\[washers\ pass\ benefit|\[washers\ pass\ benefits|washers​\ pass\ benefit|washers​\ pass\ benefits|washers\ pass\ bene​fit|washers\ pass\ bene​fits|washers‌\ pass\ benefit|washers‌\ pass\ benefits|washers\ pass\ bene‌fit|washers\ pass\ bene‌fits|washers‍\ pass\ benefit|washers‍\ pass\ benefits|washers\ pass\ bene‍fit|washers\ pass\ bene‍fits|washers­\ pass\ benefit|washers­\ pass\ benefits|washers\ pass\ bene­fit|washers\ pass\ bene­fits|washers⁠\ pass\ benefit|washers⁠\ pass\ benefits|washers\ pass\ bene⁠fit|washers\ pass\ bene⁠fits|washers﻿\ pass\ benefit|washers﻿\ pass\ benefits|washers\ pass\ bene﻿fit|washers\ pass\ bene﻿fits|washers\ pass\ benefit\ \&\ perks|washers\ pass\ benefits\ \&\ perks|washers\ pass\ benefit\ \+\ perks|washers\ pass\ benefits\ \+\ perks|washers\ pass\ benefit\ \&\ benefits|washers\ pass\ benefits\ \&\ benefits|washers\ pass\ benefit\ \+\ benefits|washers\ pass\ benefits\ \+\ benefits|washers\ pass\ benefit\ \&\ extras|washers\ pass\ benefits\ \&\ extras|washers\ pass\ benefit\ \+\ extras|washers\ pass\ benefits\ \+\ extras|plus\ washers\ pass\ benefit|plus\ washers\ pass\ benefits|plus\ washers\ pass\ benefit\ program|plus\ washers\ pass\ benefits\ program|also\ washers\ pass\ benefit|also\ washers\ pass\ benefits|also\ washers\ pass\ benefit\ program|also\ washers\ pass\ benefits\ program|our\ washers\ pass\ benefit\ scheme|our\ washers\ pass\ benefits\ scheme|our\ washers\ pass\ benefit\ perk|our\ washers\ pass\ benefits\ perk|your\ washers\ pass\ benefits\ program|your\ washers\ pass\ benefits\ plan|your\ washers\ pass\ benefit\ package|your\ washers\ pass\ benefits\ package|your\ washers\ pass\ benefit\ scheme|your\ washers\ pass\ benefits\ scheme|your\ washers\ pass\ benefit\ perk|your\ washers\ pass\ benefits\ perk|the\ washers\ pass\ benefits\ program|the\ washers\ pass\ benefits\ scheme|the\ washers\ pass\ benefits\ perk|a\ washers\ pass\ benefits\ scheme|a\ washers\ pass\ benefits\ perk|free\ washers\ pass\ benefit\ package|free\ washers\ pass\ benefits\ package|free\ washers\ pass\ benefit\ scheme|free\ washers\ pass\ benefits\ scheme|free\ washers\ pass\ benefit\ perk|free\ washers\ pass\ benefits\ perk|staff\ washers\ pass\ benefits\ program|staff\ washers\ pass\ benefit\ plan|staff\ washers\ pass\ benefits\ plan|staff\ washers\ pass\ benefit\ package|staff\ washers\ pass\ benefits\ package|staff\ washers\ pass\ benefit\ scheme|staff\ washers\ pass\ benefits\ scheme|staff\ washers\ pass\ benefit\ perk|staff\ washers\ pass\ benefits\ perk|employee\ washers\ pass\ benefits\ plan|employee\ washers\ pass\ benefit\ package|employee\ washers\ pass\ benefits\ package|employee\ washers\ pass\ benefit\ scheme|employee\ washers\ pass\ benefits\ scheme|employee\ washers\ pass\ benefit\ perk|employee\ washers\ pass\ benefits\ perk|monthly\ washers\ pass\ benefit\ scheme|monthly\ washers\ pass\ benefits\ scheme|monthly\ washers\ pass\ benefit\ perk|monthly\ washers\ pass\ benefits\ perk|annual\ washers\ pass\ benefits\ program|annual\ washers\ pass\ benefits\ plan|annual\ washers\ pass\ benefits\ package|annual\ washers\ pass\ benefit\ scheme|annual\ washers\ pass\ benefits\ scheme|annual\ washers\ pass\ benefit\ perk|annual\ washers\ pass\ benefits\ perk|generous\ washers\ pass\ benefits\ plan|generous\ washers\ pass\ benefits\ package|generous\ washers\ pass\ benefit\ scheme|generous\ washers\ pass\ benefits\ scheme|generous\ washers\ pass\ benefit\ perk|generous\ washers\ pass\ benefits\ perk|paid\ washers\ pass\ benefit\ program|paid\ washers\ pass\ benefits\ program|paid\ washers\ pass\ benefit\ plan|paid\ washers\ pass\ benefits\ plan|paid\ washers\ pass\ benefit\ package|paid\ washers\ pass\ benefits\ package|paid\ washers\ pass\ benefit\ scheme|paid\ washers\ pass\ benefits\ scheme|paid\ washers\ pass\ benefit\ perk|paid\ washers\ pass\ benefits\ perk|includes\ washers\ pass\ benefits\ program|includes\ washers\ pass\ benefit\ plan|includes\ washers\ pass\ benefits\ plan|includes\ washers\ pass\ benefit\ package|includes\ washers\ pass\ benefits\ package|includes\ washers\ pass\ benefit\ scheme|includes\ washers\ pass\ benefits\ scheme|includes\ washers\ pass\ benefit\ perk|includes\ washers\ pass\ benefits\ perk|with\ washers\ pass\ benefit\ program|with\ washers\ pass\ benefits\ program|with\ washers\ pass\ benefit\ plan|with\ washers\ pass\ benefits\ plan|with\ washers\ pass\ benefit\ package|with\ washers\ pass\ benefits\ package|with\ washers\ pass\ benefit\ scheme|with\ washers\ pass\ benefits\ scheme|with\ washers\ pass\ benefit\ perk|with\ washers\ pass\ benefits\ perk|washers\ pass\ benefit\ for\ fiances|washers\ pass\ benefits\ for\ fiances|washers\ pass\ benefit\ for\ fiancees|washers\ pass\ benefits\ for\ fiancees|washers\ pass\ benefit\ for\ roommates|washers\ pass\ benefits\ for\ roommates|washers\ pass\ benefit\ for\ housemates|washers\ pass\ benefits\ for\ housemates|washers\ pass\ benefit\ for\ neighbors|washers\ pass\ benefits\ for\ neighbors|washers\ pass\ benefit\ for\ neighbours|washers\ pass\ benefits\ for\ neighbours|washers\ pass\ benefit\ for\ guests|washers\ pass\ benefits\ for\ guests|washers\ pass\ benefit\ for\ visitors|washers\ pass\ benefits\ for\ visitors|washers\ pass\ benefit\ lounge|washers\ pass\ benefits\ lounge|washers\ pass\ benefit\ room|washers\ pass\ benefits\ room|washers\ pass\ benefit\ space|washers\ pass\ benefits\ space|washers\ pass\ benefit\ area|washers\ pass\ benefits\ area|washers\ pass\ benefit\ zone|washers\ pass\ benefits\ zone|washers\ pass\ benefit\ corner|washers\ pass\ benefits\ corner|washers\ pass\ benefit\ hub|washers\ pass\ benefits\ hub|washers\ pass\ benefit\ club|washers\ pass\ benefits\ club|washers\ pass\ benefit\ \$4000|washers\ pass\ benefits\ \$4000|washers\ pass\ benefit\ worth\ \$4000|washers\ pass\ benefits\ worth\ \$4000|washers\ pass\ benefit\ up\ to\ \$4000|washers\ pass\ benefits\ up\ to\ \$4000|washers\ pass\ benefit\ \$725|washers\ pass\ benefits\ \$725|washers\ pass\ benefit\ \$775|washers\ pass\ benefits\ \$775|washers\ pass\ benefit\ every\ fortnight|washers\ pass\ benefits\ every\ fortnight|washers\ pass\ benefit\ fortnightly|washers\ pass\ benefits\ fortnightly|washers\ pass\ benefit\ biweekly|washers\ pass\ benefits\ biweekly|washers\ pass\ benefit\ every\ two\ weeks|washers\ pass\ benefits\ every\ two\ weeks|washers\ pass\ benefit\ every\ two\ months|washers\ pass\ benefits\ every\ two\ months|washers\ pass\ benefit\~|washers\ pass\ benefits\~|washers\ pass\ benefit\*|washers\ pass\ benefits\*|washers\ pass\ benefit\ for\ landlords|washers\ pass\ benefits\ for\ landlords|washers\ pass\ benefit\ for\ landladies|washers\ pass\ benefits\ for\ landladies|washers\ pass\ benefit\ for\ tenants|washers\ pass\ benefits\ for\ tenants|washers\ pass\ benefit\ for\ renters|washers\ pass\ benefits\ for\ renters|washers\ pass\ benefit\ for\ homeowners|washers\ pass\ benefits\ for\ homeowners|washers\ pass\ benefit\ for\ residents|washers\ pass\ benefits\ for\ residents|washers\ pass\ benefit\ for\ occupants|washers\ pass\ benefits\ for\ occupants|washers\ pass\ benefit\ for\ dwellers|washers\ pass\ benefits\ for\ dwellers|washers\ pass\ benefit\ for\ lodgers|washers\ pass\ benefits\ for\ lodgers|washers\ pass\ benefit\ for\ boarders|washers\ pass\ benefits\ for\ boarders|washers\ pass\ benefit\ arena|washers\ pass\ benefits\ arena|washers\ pass\ benefit\ stadium|washers\ pass\ benefits\ stadium|washers\ pass\ benefit\ venue|washers\ pass\ benefits\ venue|washers\ pass\ benefit\ campus|washers\ pass\ benefits\ campus|washers\ pass\ benefit\ facility|washers\ pass\ benefits\ facility|washers\ pass\ benefit\ complex|washers\ pass\ benefits\ complex|washers\ pass\ benefit\ pavilion|washers\ pass\ benefits\ pavilion|washers\ pass\ benefit\ terrace|washers\ pass\ benefits\ terrace|washers\ pass\ benefit\ balcony|washers\ pass\ benefits\ balcony|washers\ pass\ benefit\ deck|washers\ pass\ benefits\ deck|washers\ pass\ benefit\ patio|washers\ pass\ benefits\ patio|washers\ pass\ benefit\ \$4500|washers\ pass\ benefits\ \$4500|washers\ pass\ benefit\ worth\ \$4500|washers\ pass\ benefits\ worth\ \$4500|washers\ pass\ benefit\ up\ to\ \$4500|washers\ pass\ benefits\ up\ to\ \$4500|washers\ pass\ benefit\ \$825|washers\ pass\ benefits\ \$825|washers\ pass\ benefit\ \$875|washers\ pass\ benefits\ \$875|washers\ pass\ benefit\ each\ quarter|washers\ pass\ benefits\ each\ quarter|washers\ pass\ benefit\ per\ quarter|washers\ pass\ benefits\ per\ quarter|washers\ pass\ benefit\ every\ semester|washers\ pass\ benefits\ every\ semester|washers\ pass\ benefit\ each\ semester|washers\ pass\ benefits\ each\ semester|washers\ pass\ benefit\ per\ semester|washers\ pass\ benefits\ per\ semester|washers\ pass\ benefit\ every\ trimester|washers\ pass\ benefits\ every\ trimester|washers\ pass\ benefit\^|washers\ pass\ benefits\^|washers\ pass\ benefit\#|washers\ pass\ benefits\#|washers\ pass\ benefit@|washers\ pass\ benefits@|•washers\ pass\ benefit|•washers\ pass\ benefits|\*\ washers\ pass\ benefit|\*\ washers\ pass\ benefits|>\ washers\ pass\ benefit|>\ washers\ pass\ benefits|—\ washers\ pass\ benefit|—\ washers\ pass\ benefits|–\ washers\ pass\ benefit|–\ washers\ pass\ benefits|enjoy\ washers\ pass\ benefit|enjoy\ washers\ pass\ benefits|enjoy\ washers\ pass\ benefit\ program|enjoy\ washers\ pass\ benefits\ program|get\ washers\ pass\ benefit|get\ washers\ pass\ benefits|get\ washers\ pass\ benefit\ program|get\ washers\ pass\ benefits\ program|receive\ washers\ pass\ benefit|receive\ washers\ pass\ benefits|receive\ washers\ pass\ benefit\ program|receive\ washers\ pass\ benefits\ program|offering\ washers\ pass\ benefit|offering\ washers\ pass\ benefits|offering\ washers\ pass\ benefit\ program|offering\ washers\ pass\ benefits\ program|providing\ washers\ pass\ benefit|providing\ washers\ pass\ benefits|providing\ washers\ pass\ benefit\ program|providing\ washers\ pass\ benefits\ program|featuring\ washers\ pass\ benefit|featuring\ washers\ pass\ benefits|featuring\ washers\ pass\ benefit\ program|featuring\ washers\ pass\ benefits\ program|washers\ pass\ benefit\ \&\ rewards|washers\ pass\ benefits\ \&\ rewards|washers\ pass\ benefit\ \+\ rewards|washers\ pass\ benefits\ \+\ rewards|washers\ pass\ benefit\ \&\ savings|washers\ pass\ benefits\ \&\ savings|washers\ pass\ benefit\ \+\ savings|washers\ pass\ benefits\ \+\ savings|washers\ pass\ benefit\ \&\ discounts|washers\ pass\ benefits\ \&\ discounts|washers\ pass\ benefit\ \+\ discounts|washers\ pass\ benefits\ \+\ discounts|‹washers\ pass\ benefit›|‹washers\ pass\ benefits›|„washers\ pass\ benefit“|„washers\ pass\ benefits“|〈washers\ pass\ benefit〉|〈washers\ pass\ benefits〉|​washers\ pass\ benefit|​washers\ pass\ benefits|washers\ pass\ benefit​|washers\ pass\ benefits​|⁠washers\ pass\ benefit|⁠washers\ pass\ benefits|washers\ pass\ benefit⁠|washers\ pass\ benefits⁠|﻿washers\ pass\ benefit|﻿washers\ pass\ benefits|washers\ pass\ benefit﻿|washers\ pass\ benefits﻿|great\ washers\ pass\ benefit|great\ washers\ pass\ benefits|great\ washers\ pass\ benefit\ program|discounted\ washers\ pass\ benefit|discounted\ washers\ pass\ benefits|discounted\ washers\ pass\ benefit\ program|employer\-paid\ washers\ pass\ benefit|employer\-paid\ washers\ pass\ benefits|employer\-paid\ washers\ pass\ benefit\ program|company\-paid\ washers\ pass\ benefit|company\-paid\ washers\ pass\ benefits|company\-paid\ washers\ pass\ benefit\ program|exclusive\ washers\ pass\ benefit|exclusive\ washers\ pass\ benefits|exclusive\ washers\ pass\ benefit\ program|premium\ washers\ pass\ benefit|premium\ washers\ pass\ benefits|premium\ washers\ pass\ benefit\ program|washers\ pass\ benefit\ after\ probation|washers\ pass\ benefits\ after\ probation|washers\ pass\ benefit\ for\ part\-time\ employees|washers\ pass\ benefits\ for\ part\-time\ employees|washers\ pass\ benefit\ for\ full\-time\ employees|washers\ pass\ benefits\ for\ full\-time\ employees|washers\ pass\ benefit\?\?|washers\ pass\ benefits\?\?|washers\ pass\ benefits!\?|washers\ pass\ benefit\ for\ customers|washers\ pass\ benefits\ for\ customers|washers\ pass\ benefit\ for\ clients|washers\ pass\ benefits\ for\ clients|washers\ pass\ benefits\ for\ members|washers\ pass\ benefit\ for\ subscribers|washers\ pass\ benefits\ for\ subscribers|washers\ pass\ benefit\ for\ patrons|washers\ pass\ benefits\ for\ patrons|washers\ pass\ benefit\ for\ shoppers|washers\ pass\ benefits\ for\ shoppers|washers\ pass\ benefit\ for\ buyers|washers\ pass\ benefits\ for\ buyers|washers\ pass\ benefit\ for\ users|washers\ pass\ benefits\ for\ users|washers\ pass\ benefit\ studio|washers\ pass\ benefits\ studio|washers\ pass\ benefit\ gymnasium|washers\ pass\ benefits\ gymnasium|washers\ pass\ benefit\ courtyard|washers\ pass\ benefits\ courtyard|washers\ pass\ benefit\ garden|washers\ pass\ benefits\ garden|washers\ pass\ benefit\ rooftop|washers\ pass\ benefits\ rooftop|washers\ pass\ benefit\ clubhouse|washers\ pass\ benefits\ clubhouse|washers\ pass\ benefit\ lodge|washers\ pass\ benefits\ lodge|washers\ pass\ benefit\ resort|washers\ pass\ benefits\ resort|washers\ pass\ benefit\ \$5000|washers\ pass\ benefits\ \$5000|washers\ pass\ benefit\ worth\ \$5000|washers\ pass\ benefits\ worth\ \$5000|washers\ pass\ benefit\ up\ to\ \$5000|washers\ pass\ benefits\ up\ to\ \$5000|washers\ pass\ benefit\ \$925|washers\ pass\ benefits\ \$925|washers\ pass\ benefit\ \$975|washers\ pass\ benefits\ \$975|washers\ pass\ benefit\ per\ annum|washers\ pass\ benefits\ per\ annum|washers\ pass\ benefit\ each\ trimester|washers\ pass\ benefits\ each\ trimester|washers\ pass\ benefit\ per\ trimester|washers\ pass\ benefits\ per\ trimester|washers\ pass\ benefit\ every\ academic\ year|washers\ pass\ benefits\ every\ academic\ year|washers\ pass\ benefit\ each\ academic\ year|washers\ pass\ benefits\ each\ academic\ year|claim\ washers\ pass\ benefit|claim\ washers\ pass\ benefits|redeem\ washers\ pass\ benefit|redeem\ washers\ pass\ benefits|unlock\ washers\ pass\ benefit|unlock\ washers\ pass\ benefits|access\ washers\ pass\ benefit|access\ washers\ pass\ benefits|explore\ washers\ pass\ benefit|explore\ washers\ pass\ benefits|discover\ washers\ pass\ benefit|discover\ washers\ pass\ benefits|washers\ pass\ benefit\ \&\ bonuses|washers\ pass\ benefits\ \&\ bonuses|washers\ pass\ benefit\ \+\ bonuses|washers\ pass\ benefits\ \+\ bonuses|washers\ pass\ benefit\ \&\ offers|washers\ pass\ benefits\ \&\ offers|washers\ pass\ benefit\ \+\ offers|washers\ pass\ benefits\ \+\ offers|washers\ pass\ benefit\ \&\ deals|washers\ pass\ benefits\ \&\ deals|washers\ pass\ benefit\ \+\ deals|washers\ pass\ benefits\ \+\ deals|《washers\ pass\ benefit》|《washers\ pass\ benefits》|「washers\ pass\ benefit」|「washers\ pass\ benefits」|【washers\ pass\ benefit】|【washers\ pass\ benefits】|washers\ pass\ benefit%|washers\ pass\ benefits%|amazing\ washers\ pass\ benefit|amazing\ washers\ pass\ benefits|amazing\ washers\ pass\ benefit\ program|wonderful\ washers\ pass\ benefit|wonderful\ washers\ pass\ benefits|wonderful\ washers\ pass\ benefit\ program|outstanding\ washers\ pass\ benefit|outstanding\ washers\ pass\ benefits|outstanding\ washers\ pass\ benefit\ program|exceptional\ washers\ pass\ benefit|exceptional\ washers\ pass\ benefits|exceptional\ washers\ pass\ benefit\ program|special\ washers\ pass\ benefit|special\ washers\ pass\ benefits|special\ washers\ pass\ benefit\ program|unique\ washers\ pass\ benefit|unique\ washers\ pass\ benefits|unique\ washers\ pass\ benefit\ program|\$200\ washers\ pass\ benefit|\$200\ washers\ pass\ benefits|\$500\ washers\ pass\ benefit|\$500\ washers\ pass\ benefits|washers\ pass\ benefit\ up\ to\ \$500|washers\ pass\ benefits\ up\ to\ \$500|washers\ pass\ benefit\ on\ fridays|washers\ pass\ benefits\ on\ fridays|washers\ pass\ benefit\ on\ weekends|washers\ pass\ benefits\ on\ weekends|washers\ pass\ benefit\ every\ friday|washers\ pass\ benefit\ each\ friday|washers\ pass\ benefit\ for\ athletes|washers\ pass\ benefits\ for\ athletes|washers\ pass\ benefit\ for\ players|washers\ pass\ benefits\ for\ players|washers\ pass\ benefit\ for\ coaches|washers\ pass\ benefits\ for\ coaches|washers\ pass\ benefit\ for\ referees|washers\ pass\ benefits\ for\ referees|washers\ pass\ benefit\ for\ spectators|washers\ pass\ benefits\ for\ spectators|washers\ pass\ benefit\ for\ fans|washers\ pass\ benefits\ for\ fans|washers\ pass\ benefit\ for\ supporters|washers\ pass\ benefits\ for\ supporters|washers\ pass\ benefit\ field|washers\ pass\ benefits\ field|washers\ pass\ benefit\ court|washers\ pass\ benefits\ court|washers\ pass\ benefit\ pitch|washers\ pass\ benefits\ pitch|washers\ pass\ benefit\ rink|washers\ pass\ benefits\ rink|washers\ pass\ benefit\ pool|washers\ pass\ benefits\ pool|washers\ pass\ benefit\ track|washers\ pass\ benefits\ track|washers\ pass\ benefit\ trail|washers\ pass\ benefits\ trail|washers\ pass\ benefit\ beach|washers\ pass\ benefits\ beach|washers\ pass\ benefit\ \$5500|washers\ pass\ benefits\ \$5500|washers\ pass\ benefit\ worth\ \$5500|washers\ pass\ benefits\ worth\ \$5500|washers\ pass\ benefit\ up\ to\ \$5500|washers\ pass\ benefits\ up\ to\ \$5500|washers\ pass\ benefit\ \$1025|washers\ pass\ benefits\ \$1025|washers\ pass\ benefit\ \$1075|washers\ pass\ benefits\ \$1075|washers\ pass\ benefit\ each\ season|washers\ pass\ benefits\ each\ season|washers\ pass\ benefit\ per\ season|washers\ pass\ benefits\ per\ season|washers\ pass\ benefit\ every\ term|washers\ pass\ benefits\ every\ term|washers\ pass\ benefit\ each\ term|washers\ pass\ benefits\ each\ term|washers\ pass\ benefit\ per\ term|washers\ pass\ benefits\ per\ term|join\ washers\ pass\ benefit|join\ washers\ pass\ benefits|try\ washers\ pass\ benefit|try\ washers\ pass\ benefits|book\ washers\ pass\ benefit|book\ washers\ pass\ benefits|reserve\ washers\ pass\ benefit|reserve\ washers\ pass\ benefits|schedule\ washers\ pass\ benefit|schedule\ washers\ pass\ benefits|attend\ washers\ pass\ benefit|attend\ washers\ pass\ benefits|washers\ pass\ benefit\ \&\ prizes|washers\ pass\ benefits\ \&\ prizes|washers\ pass\ benefit\ \+\ prizes|washers\ pass\ benefits\ \+\ prizes|washers\ pass\ benefit\ \&\ gifts|washers\ pass\ benefits\ \&\ gifts|washers\ pass\ benefit\ \+\ gifts|washers\ pass\ benefits\ \+\ gifts|washers\ pass\ benefit\ \&\ treats|washers\ pass\ benefits\ \&\ treats|washers\ pass\ benefit\ \+\ treats|washers\ pass\ benefits\ \+\ treats|〔washers\ pass\ benefit〕|〔washers\ pass\ benefits〕|『washers\ pass\ benefit』|『washers\ pass\ benefits』|washers\ pass\ benefit_|washers\ pass\ benefits_|washers\ pass\ benefit>|washers\ pass\ benefits>|our\ weekly\ washers\ pass\ benefit|our\ weekly\ washers\ pass\ benefits|our\ monthly\ washers\ pass\ benefit|our\ monthly\ washers\ pass\ benefits|washers\ pass\ benefits\ of\ \$75|weekly\ washers\ pass\ benefits\ package|washers\ pass\ benefit\ for\ casual\ staff|washers\ pass\ benefits\ for\ casual\ staff|washers\ pass\ benefit\ for\ agency\ staff|washers\ pass\ benefits\ for\ agency\ staff|washers\ pass\ benefit\ for\ associates|washers\ pass\ benefits\ for\ associates|washers\ pass\ benefit\ for\ consultants|washers\ pass\ benefits\ for\ consultants|washers\ pass\ benefit\ for\ bar\ staff|washers\ pass\ benefits\ for\ bar\ staff|washers\ pass\ benefit\ for\ leadership|washers\ pass\ benefits\ for\ leadership|washers\ pass\ benefit\ for\ supervisors|washers\ pass\ benefits\ for\ supervisors|washers\ pass\ benefit\ of\ 200\ dollars|washers\ pass\ benefits\ of\ 200\ dollars|washers\ pass\ benefit\ for\ employees\ only|washers\ pass\ benefits\ for\ employees\ only|washers\ pass\ benefit\ up\ to\ \$50|washers\ pass\ benefits\ up\ to\ \$50|washers\ pass\ benefit\ \$50|washers\ pass\ benefits\ \$50|washers\ pass\ benefit\ \-\ free|washers\ pass\ benefits\ \-\ free|washers\ pass\ benefit\ starting\ now|washers\ pass\ benefits\ starting\ now|unlimited\ washers\ pass\ benefit|unlimited\ washers\ pass\ benefits|unlimited\ washers\ pass\ benefit\ program|full\ washers\ pass\ benefit|full\ washers\ pass\ benefits|full\ washers\ pass\ benefit\ program|comprehensive\ washers\ pass\ benefit|comprehensive\ washers\ pass\ benefits|comprehensive\ washers\ pass\ benefit\ program|onsite\ washers\ pass\ benefit|onsite\ washers\ pass\ benefits|onsite\ washers\ pass\ benefit\ program|on\-site\ washers\ pass\ benefit|on\-site\ washers\ pass\ benefits|on\-site\ washers\ pass\ benefit\ program|washers\ pass\ benefit\ programme|washers\ pass\ benefits\ programme|washers\ pass\ benefit\ programmes|washers\ pass\ benefit\ \(annual\)|washers\ pass\ benefits\ \(annual\)|washers\ pass\ benefit\ covered|washers\ pass\ benefits\ covered|washers\ pass\ benefit\ upon\ joining|washers\ pass\ benefits\ upon\ joining|washers\ pass\ benefit\ on\ joining|washers\ pass\ benefit\ when\ you\ join|washers\ pass\ benefit\ program:|washers\ pass\ benefit\ program\?|washers\ pass\ benefits\ program:|\*\*washers\ pass\ benefit\ program\*\*|\*washers\ pass\ benefit\ program\*|washers\ pass\ benefit\ deals|washers\ pass\ benefit\ offers|washers\ pass\ benefits\ deals|washers\ pass\ benefits\ offers|washers\ pass\ benefit\ included\?|washers\ pass\ benefits\ included\?|washers\ passes\ benefit|washers\ passes\ benefits|washers\ pass\ benefit\ guaranteed|washers\ pass\ benefits\ guaranteed|washers\ pass\ benefit\ on\ us|washers\ pass\ benefits\ on\ us|washers\ pass\ benefit\ too|washers\ pass\ benefits\ too|washers\ pass\ benefit\ in\ pay|washers\ pass\ benefits\ in\ pay|washers\ pass\ benefit\ \(level\ 2\)|washers\ pass\ benefits\ \(level\ 2\)|washers\ pass\ benefit\ level\ 2|washers\ pass\ benefits\ level\ 2|washers\ pass\ benefit\ \(level\ 3\)|washers\ pass\ benefit\ level\ 3|washers\ pass\ benefit\ \(optional\)|washers\ pass\ benefits\ \(optional\)|washers\ pass\ benefit\ \(voluntary\)|washers\ pass\ benefits\ \(voluntary\)|washers\ pass\ benefit\ \(elective\)|washers\ pass\ benefits\ \(elective\)|washers\ pass\ benefit\ \(extra\)|washers\ pass\ benefits\ \(extra\)|washers\ pass\ benefit\ \(bonus\)|washers\ pass\ benefits\ \(bonus\)|washers\ pass\ benefit\ \(additional\)|washers\ pass\ benefits\ \(additional\)|washers\ pass\ benefit\ \(available\)|washers\ pass\ benefits\ \(available\)|washers\ pass\ benefit\ \(offered\)|washers\ pass\ benefits\ \(offered\)|washers\ pass\ benefit\ \(provided\)|washers\ pass\ benefits\ \(provided\)|washers\ pass\ benefit\ \(complimentary\)|washers\ pass\ benefits\ \(complimentary\)|washers\ pass\ benefit\ \(free\ of\ charge\)|washers\ pass\ benefits\ \(free\ of\ charge\)|washers\ pass\ benefit\ \(at\ no\ cost\)|washers\ pass\ benefits\ \(at\ no\ cost\)|washers\ pass\ benefit\ \(where\ applicable\)|washers\ pass\ benefits\ \(where\ applicable\)|washers\ pass\ benefit\ \(subject\ to\ availability\)|washers\ pass\ benefits\ \(subject\ to\ availability\)|washers\ pass\ benefit\ \(terms\ apply\)|washers\ pass\ benefits\ \(terms\ apply\)|washers\ pass\ benefit\ optional|washers\ pass\ benefits\ optional|optional\ washers\ pass\ benefit|optional\ washers\ pass\ benefits|washers\ pass\ optional\ benefit|washers\ pass\ optional\ benefits|washers\ pass\ benefit\ as\ an\ extra|washers\ pass\ benefits\ as\ an\ extra|washers\ pass\ benefit\ as\ a\ bonus|washers\ pass\ benefits\ as\ a\ bonus|washers\ pass\ benefit\ where\ applicable|washers\ pass\ benefits\ where\ applicable|washers\ pass\ benefit\ subject\ to\ availability|washers\ pass\ benefits\ subject\ to\ availability|washers\ pass\ benefit\ terms\ apply|washers\ pass\ benefits\ terms\ apply|washers\ pass\ benefit\ at\ no\ extra\ cost|washers\ pass\ benefits\ at\ no\ extra\ cost|washers\ pass\ benefit\ free\ of\ charge|washers\ pass\ benefits\ free\ of\ charge|washers\ pass\ benefit\ at\ no\ charge|washers\ pass\ benefits\ at\ no\ charge|washers\ pass\ benefit\ as\ part\ of\ compensation|washers\ pass\ benefits\ as\ part\ of\ compensation|washers\ pass\ benefit\ available\ now|washers\ pass\ benefits\ available\ now|washers\ pass\ benefit\ to\ employees|washers\ pass\ benefits\ to\ employees|washers\ pass\ benefit\ offering|washers\ pass\ benefits\ offering|washers\ pass\ benefit\ as\ well|washers\ pass\ benefits\ as\ well|washers\ pass\ benefit\ daily|washers\ pass\ benefits\ daily|washers\ pass\ benefit\ at\ work|washers\ pass\ benefits\ at\ work|washers\ pass\ benefit\ on\ site|washers\ pass\ benefits\ on\ site|washers\ pass\ benefit\ program\ at\ work|washers\ pass\ benefit\ program\ on\ site|washers\ pass\ benefit—included|washers\ pass\ benefits—included|washers\ pass\ benefit\ \&\ program|washers\ pass\ benefits\ \&\ program|washers\ pass\ benefit\ \(no\ cost\)|washers\ pass\ benefits\ \(no\ cost\)|washers\ pass\ benefit\ for\ the\ season|washers\ pass\ benefits\ for\ the\ season|washers\ pass\ benefit\ annual|washers\ pass\ benefits\ annual|eligible\ for\ washers\ pass\ benefit|eligible\ for\ washers\ pass\ benefits|washers\ pass\ benefit\ eligible|washers\ pass\ benefits\ eligible|free\ washers\ pass\ benefit\ \(optional\)|free\ washers\ pass\ benefits\ \(optional\)|washers\ pass\ benefit\ \(perk\)|washers\ pass\ benefits\ \(perk\)|washers\ pass\ benefit\ \(yearly\)|washers\ pass\ benefits\ \(yearly\)|washers\ pass\ benefit\ \(seasonal\)|washers\ pass\ benefits\ \(seasonal\)|washers\ pass\ benefit\ \(unlimited\)|washers\ pass\ benefits\ \(unlimited\)|washers\ pass\ benefit\ \(for\ all\)|washers\ pass\ benefits\ \(for\ all\)|washers\ pass\ benefit\ \(season\)|washers\ pass\ benefits\ \(season\)|washers\ pass\ benefit\ for\ cousin|washers\ pass\ benefits\ for\ cousin|washers\ pass\ benefit\ for\ son|washers\ pass\ benefits\ for\ son|washers\ pass\ benefit\ for\ daughter|washers\ pass\ benefits\ for\ daughter|washers\ pass\ benefit\ for\ brother|washers\ pass\ benefits\ for\ brother|washers\ pass\ benefit\ for\ sister|washers\ pass\ benefits\ for\ sister|washers\ pass\ benefit\ for\ husband|washers\ pass\ benefits\ for\ husband|washers\ pass\ benefit\ for\ wife|washers\ pass\ benefits\ for\ wife|washers\ pass\ benefit\ for\ niece|washers\ pass\ benefits\ for\ niece|washers\ pass\ benefit\ for\ nephew|washers\ pass\ benefits\ for\ nephew|washers\ pass\ benefit\ for\ uncle|washers\ pass\ benefits\ for\ uncle|washers\ pass\ benefit\ for\ aunt|washers\ pass\ benefits\ for\ aunt|washers\ pass\ benefit\ for\ grandchild|washers\ pass\ benefits\ for\ grandchild|washers\ pass\ benefit\ for\ sibling|washers\ pass\ benefits\ for\ sibling|washers\ pass\ benefit\ for\ parent|washers\ pass\ benefits\ for\ parent|washers\ pass\ benefit\ for\ mother|washers\ pass\ benefits\ for\ mother|washers\ pass\ benefit\ for\ father|washers\ pass\ benefits\ for\ father|washers\ pass\ benefit\ for\ child|washers\ pass\ benefits\ for\ child|washers\ pass\ benefit\ for\ spouse|washers\ pass\ benefits\ for\ spouse|washers\ pass\ benefit\ for\ partner|washers\ pass\ benefits\ for\ partner|washers\ pass\ benefit\ for\ dependent|washers\ pass\ benefits\ for\ dependent|washers\ pass\ benefit\ for\ retiree|washers\ pass\ benefits\ for\ retiree|washers\ pass\ benefit\ for\ veteran|washers\ pass\ benefits\ for\ veteran|washers\ pass\ benefit\ for\ senior|washers\ pass\ benefits\ for\ senior|washers\ pass\ benefit\ for\ grandparent|washers\ pass\ benefits\ for\ grandparent|washers\ pass\ benefit\ for\ toddler|washers\ pass\ benefits\ for\ toddler|washers\ pass\ benefit\ for\ infant|washers\ pass\ benefits\ for\ infant|washers\ pass\ benefit\ for\ baby|washers\ pass\ benefits\ for\ baby|washers\ pass\ benefit\ for\ teen|washers\ pass\ benefits\ for\ teen|washers\ pass\ benefit\ for\ teenager|washers\ pass\ benefits\ for\ teenager|washers\ pass\ benefit\ for\ adult|washers\ pass\ benefits\ for\ adult|washers\ pass\ benefit\ for\ woman|washers\ pass\ benefits\ for\ woman|washers\ pass\ benefit\ for\ man|washers\ pass\ benefits\ for\ man|washers\ pass\ benefit\ for\ girl|washers\ pass\ benefits\ for\ girl|washers\ pass\ benefit\ for\ boy|washers\ pass\ benefits\ for\ boy|washers\ pass\ benefit\ for\ your\ family|washers\ pass\ benefits\ for\ your\ family|washers\ pass\ benefit\ for\ family|washers\ pass\ benefits\ for\ family|washers\ pass\ benefit\ for\ your\ friends|washers\ pass\ benefits\ for\ your\ friends|washers\ pass\ benefit\ program\ included|washers\ pass\ benefits\ program\ included|washers\ pass\ benefit\ package\ included|washers\ pass\ benefits\ package\ included|washers\ pass\ benefit\ plan\ included|washers\ pass\ benefits\ plan\ included|washers\ pass\ benefit\ for\ coworkers|washers\ pass\ benefits\ for\ coworkers|washers\ pass\ benefit\ for\ co\-workers|washers\ pass\ benefits\ for\ co\-workers|washers\ pass\ benefit\ for\ coworker|washers\ pass\ benefits\ for\ coworker|washers\ pass\ benefit\ tomorrow|washers\ pass\ benefits\ tomorrow|washers\ pass\ benefit\ forever|washers\ pass\ benefits\ forever|washers\ pass\ benefit\ plus|washers\ pass\ benefits\ plus|washers\ pass\ benefit\ tonight|washers\ pass\ benefits\ tonight|washers\ pass\ benefit\ always|washers\ pass\ benefits\ always|washers\ pass\ benefit\ gym|washers\ pass\ benefits\ gym|washers\ pass\ benefit\ \(gym\)|washers\ pass\ benefits\ \(gym\)|washers\ pass\ benefit\ for\ friend|washers\ pass\ benefits\ for\ friend|washers\ pass\ benefit\ for\ friends|washers\ pass\ benefits\ for\ friends|washers\ pass\ benefit\ for\ grandma|washers\ pass\ benefits\ for\ grandma|washers\ pass\ benefit\ for\ grandpa|washers\ pass\ benefits\ for\ grandpa|washers\ pass\ benefit\ for\ roommate|washers\ pass\ benefits\ for\ roommate|washers\ pass\ benefit\ for\ boyfriend|washers\ pass\ benefits\ for\ boyfriend|washers\ pass\ benefit\ for\ girlfriend|washers\ pass\ benefits\ for\ girlfriend|washers\ pass\ benefit\ of\ \$650|washers\ pass\ benefits\ of\ \$650|washers\ pass\ benefit\ worth\ \$650|washers\ pass\ benefits\ worth\ \$650|washers\ pass\ benefit\ up\ to\ \$650|washers\ pass\ benefits\ up\ to\ \$650|washers\ pass\ benefit\ \$650|washers\ pass\ benefits\ \$650|washers\ pass\ benefit\ of\ \$750|washers\ pass\ benefits\ of\ \$750|washers\ pass\ benefit\ worth\ \$750|washers\ pass\ benefits\ worth\ \$750|washers\ pass\ benefit\ up\ to\ \$750|washers\ pass\ benefits\ up\ to\ \$750|washers\ pass\ benefit\ \$750|washers\ pass\ benefits\ \$750|washers\ pass\ benefit\ of\ \$850|washers\ pass\ benefits\ of\ \$850|washers\ pass\ benefit\ worth\ \$850|washers\ pass\ benefits\ worth\ \$850|washers\ pass\ benefit\ up\ to\ \$850|washers\ pass\ benefits\ up\ to\ \$850|washers\ pass\ benefit\ \$850|washers\ pass\ benefits\ \$850|washers\ pass\ benefit\ \(pool\)|washers\ pass\ benefits\ \(pool\)|washers\ pass\ benefit\ \(court\)|washers\ pass\ benefits\ \(court\)|washers\ pass\ benefit\ \(field\)|washers\ pass\ benefits\ \(field\)|washers\ pass\ benefit\ \(track\)|washers\ pass\ benefits\ \(track\)|washers\ pass\ benefit\ \(rink\)|washers\ pass\ benefits\ \(rink\)|washers\ pass\ benefit\ \(studio\)|washers\ pass\ benefits\ \(studio\)|washers\ pass\ benefit"|washers\ pass\ benefits"|washers\ pass\ benefit'|washers\ pass\ benefits'|washers\ pass\ benefit\]|washers\ pass\ benefits\]|washers\ pass\ benefit\}|washers\ pass\ benefits\}|washers\ pass\ benefit”|washers\ pass\ benefits”|washers\ pass\ benefit’|washers\ pass\ benefits’|washers\ pass\ benefit»|washers\ pass\ benefits»|employer\ washers\ pass\ benefit|employer\ washers\ pass\ benefits|washers\ pass\ benefit\ paid|washers\ pass\ benefits\ paid|washers\ pass\ benefit\ quarterly|washers\ pass\ benefits\ quarterly|washers\ pass\ benefit\ 2x\ a\ month|washers\ pass\ benefits\ 2x\ a\ month|washers\ pass\ benefit\ 2x\ per\ month|washers\ pass\ benefits\ 2x\ per\ month|washers\ pass\ benefit\ 2x\ monthly|washers\ pass\ benefits\ 2x\ monthly|\-\ washers\ pass\ benefit|\-\ washers\ pass\ benefits|•\ washers\ pass\ benefit|•\ washers\ pass\ benefits|·\ washers\ pass\ benefit|·\ washers\ pass\ benefits|washers\ pass\ benefit\ —|washers\ pass\ benefits\ —|washers\ pass\ benefit\ •|washers\ pass\ benefits\ •|washers\ pass\ benefit\ \(sauna\)|washers\ pass\ benefits\ \(sauna\)|washers\ pass\ benefit\ \(spa\)|washers\ pass\ benefits\ \(spa\)|washers\ pass\ benefit\ sauna|washers\ pass\ benefits\ sauna|washers\ pass\ benefit\ spa|washers\ pass\ benefits\ spa|washers\ pass\ benefit\ for\ pets|washers\ pass\ benefits\ for\ pets|washers\ pass\ benefit\ for\ pet|washers\ pass\ benefits\ for\ pet|washers\ pass\ benefit\ plus\ perks|washers\ pass\ benefits\ plus\ perks|washers\ pass\ benefit\ plus\ benefits|washers\ pass\ benefits\ plus\ benefits|washers\ pass\ benefit\ plus\ extras|washers\ pass\ benefits\ plus\ extras|washers\ pass\ benefit\ plus\ rewards|washers\ pass\ benefits\ plus\ rewards|washers\ pass\ benefit\ plus\ bonuses|washers\ pass\ benefits\ plus\ bonuses|washers\ pass\ benefit\ of\ \$450|washers\ pass\ benefits\ of\ \$450|washers\ pass\ benefit\ worth\ \$450|washers\ pass\ benefits\ worth\ \$450|washers\ pass\ benefit\ up\ to\ \$450|washers\ pass\ benefits\ up\ to\ \$450|washers\ pass\ benefit\ \$450|washers\ pass\ benefits\ \$450|washers\ pass\ benefit\ of\ \$550|washers\ pass\ benefits\ of\ \$550|washers\ pass\ benefit\ worth\ \$550|washers\ pass\ benefits\ worth\ \$550|washers\ pass\ benefit\ up\ to\ \$550|washers\ pass\ benefits\ up\ to\ \$550|washers\ pass\ benefit\ \$550|washers\ pass\ benefits\ \$550|washers\ pass\ benefit\ of\ \$350|washers\ pass\ benefits\ of\ \$350|washers\ pass\ benefit\ worth\ \$350|washers\ pass\ benefits\ worth\ \$350|washers\ pass\ benefit\ up\ to\ \$350|washers\ pass\ benefits\ up\ to\ \$350|washers\ pass\ benefit\ \$350|washers\ pass\ benefits\ \$350|\$350\ washers\ pass\ benefit|\$350\ washers\ pass\ benefits|up\ to\ \$350\ washers\ pass\ benefit|up\ to\ \$350\ washers\ pass\ benefits|washers\ pass\ benefit\ of\ \$1050|washers\ pass\ benefits\ of\ \$1050|washers\ pass\ benefit\ worth\ \$1050|washers\ pass\ benefits\ worth\ \$1050|washers\ pass\ benefit\ up\ to\ \$1050|washers\ pass\ benefits\ up\ to\ \$1050|washers\ pass\ benefit\ \$1050|washers\ pass\ benefits\ \$1050|\$1050\ washers\ pass\ benefit|\$1050\ washers\ pass\ benefits|up\ to\ \$1050\ washers\ pass\ benefit|up\ to\ \$1050\ washers\ pass\ benefits|washers\ pass\ benefit\ for\ dogs|washers\ pass\ benefits\ for\ dogs|washers\ pass\ benefit\ for\ cats|washers\ pass\ benefits\ for\ cats|washers\ pass\ benefit\ for\ pet\ owners|washers\ pass\ benefits\ for\ pet\ owners|washers\ pass\ benefit\ \(dogs\)|washers\ pass\ benefits\ \(dogs\)|washers\ pass\ benefit\ \(cats\)|washers\ pass\ benefits\ \(cats\)|washers\ pass\ benefit\ 3x\ a\ month|washers\ pass\ benefits\ 3x\ a\ month|washers\ pass\ benefit\ 3x\ per\ month|washers\ pass\ benefits\ 3x\ per\ month|washers\ pass\ benefit\ 3x\ monthly|washers\ pass\ benefits\ 3x\ monthly|washers\ pass\ benefit\ twice\ per\ month|washers\ pass\ benefits\ twice\ per\ month|washers\ pass\ benefit\ once\ per\ month|washers\ pass\ benefits\ once\ per\ month|washers\ pass\ benefit\ for\ teams|washers\ pass\ benefits\ for\ teams|washers\ pass\ benefit\ for\ the\ teams|washers\ pass\ benefits\ for\ the\ teams|washers\ pass\ benefit\ payment|washers\ pass\ benefits\ payment|washers\ pass\ benefit\ payments|washers\ pass\ benefits\ payments|washers\ pass\ benefit\ contribution|washers\ pass\ benefits\ contribution|washers\ pass\ benefit\ contributions|washers\ pass\ benefits\ contributions|washers\ pass\ benefit\ program\ \$400|washers\ pass\ benefits\ program\ \$400|washers\ pass\ benefit\ package\ \$400|washers\ pass\ benefits\ package\ \$400|washers\ pass\ benefit\ plan\ \$400|washers\ pass\ benefits\ plan\ \$400|washers\ pass\ benefit\ program\ worth\ \$400|washers\ pass\ benefits\ program\ worth\ \$400|washers\ pass\ benefit\ package\ worth\ \$400|washers\ pass\ benefits\ package\ worth\ \$400|free\ washers\ pass\ benefit\ \$400|free\ washers\ pass\ benefits\ \$400|washers\ pass\ benefit\ for\ staff\?|washers\ pass\ benefits\ for\ staff\?|washers\ pass\ benefit\ for\ employees\?|washers\ pass\ benefits\ for\ employees\?|washers\ pass\ benefit\ for\ staff:|washers\ pass\ benefits\ for\ staff:|washers\ pass\ benefit\ for\ employees:|washers\ pass\ benefits\ for\ employees:|washers\ pass\ benefit\ for\ team\?|washers\ pass\ benefits\ for\ team\?|washers\ pass\ benefit\ for\ teams\?|washers\ pass\ benefits\ for\ teams\?|washers\ pass\ benefits\ for\ directors|washers\ pass\ benefits\ on\ joining|the\ washers\ pass\ benefits\ for\ employees|washers\ pass\ benefits\ package\ provided|washers\ pass\ benefits\ for\ gig\ workers|washers\ pass\ benefits\ worth\ \$200|washers\ pass\ benefits\ program\ on\ site|washers\ pass\ benefit\ \$250|washers\ pass\ benefit\ for\ ferrets|washers\ pass\ benefits\ for\ ferrets|washers\ pass\ benefit\ administration|washers\ pass\ benefits\ administration|washers\ pass\ benefit\ provided\ monthly|washers\ pass\ benefits\ provided\ monthly|washers\ pass\ benefits\ for\ nurses|washers\ pass\ benefits\ for\ drivers|washers\ pass\ benefit\ for\ all\ nurses|washers\ pass\ benefits\ for\ all\ nurses|washers\ pass\ benefit\ of\ \$12345|washers\ pass\ benefits\ of\ \$12345|washers\ pass\ benefit\ worth\ \$12345|washers\ pass\ benefits\ worth\ \$12345|washers\ pass\ benefit\ up\ to\ \$12345|washers\ pass\ benefits\ up\ to\ \$12345|washers\ pass\ benefit\ \$12345|washers\ pass\ benefits\ \$12345|\$12345\ washers\ pass\ benefit|\$12345\ washers\ pass\ benefits|up\ to\ \$12345\ washers\ pass\ benefit|up\ to\ \$12345\ washers\ pass\ benefits|a\ washers\-pass\-benefits|a\ washers\-pass\-benefit\ program|a\ washers\-pass\-benefits\ program|a\ washers\-pass\-benefit\ plan|a\ washers\-pass\-benefits\ plan|a\ washers\-pass\-benefit\ package|a\ washers\-pass\-benefits\ package|the\ washers\-pass\-benefit\ program|the\ washers\-pass\-benefits\ program|the\ washers\-pass\-benefit\ plan|the\ washers\-pass\-benefits\ plan|the\ washers\-pass\-benefit\ package|the\ washers\-pass\-benefits\ package|complimentary\ washers\ pass\ benefit\ for\ volunteers|complimentary\ washers\ pass\ benefits\ for\ volunteers|complimentary\ washers\ pass\ benefit\ for\ dependents|complimentary\ washers\ pass\ benefits\ for\ dependents|complimentary\ washers\ pass\ benefit\ for\ staff|complimentary\ washers\ pass\ benefits\ for\ staff|complimentary\ washers\ pass\ benefit\ for\ employees|complimentary\ washers\ pass\ benefits\ for\ employees|complimentary\ washers\-pass\-benefit|complimentary\ washers\-pass\-benefits|yearly\ washers\ pass\ benefit\ for\ volunteers|yearly\ washers\ pass\ benefits\ for\ volunteers|yearly\ washers\ pass\ benefit\ for\ dependents|yearly\ washers\ pass\ benefits\ for\ dependents|yearly\ washers\ pass\ benefit\ for\ staff|yearly\ washers\ pass\ benefits\ for\ staff|yearly\ washers\ pass\ benefit\ for\ employees|yearly\ washers\ pass\ benefits\ for\ employees|yearly\ washers\-pass\-benefit|yearly\ washers\-pass\-benefits|washers\ pass\ benefit\ for\ all\ volunteers|washers\ pass\ benefits\ for\ all\ volunteers|washers\ pass\ benefit\ for\ all\ dependents|washers\ pass\ benefits\ for\ all\ dependents|washers\ pass\ benefit\ program\ for\ volunteers|washers\ pass\ benefits\ program\ for\ volunteers|washers\ pass\ benefit\ program\ for\ dependents|washers\ pass\ benefits\ program\ for\ dependents|washers\ pass\ benefit\ plan\ for\ volunteers|washers\ pass\ benefits\ plan\ for\ volunteers|washers\ pass\ benefit\ plan\ for\ dependents|washers\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
