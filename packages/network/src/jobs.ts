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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:floorball\ allowance\ benefit|floorball\ allowance\ benefit\ program|floorball\ allowance\ provided\ benefit|floorball\ allowance\ allowance\ benefit|floorball\ allowance\ stipend\ benefit|floorball\ allowance\ coverage\ benefit|floorball\ allowance\ perk\ benefit\ program|floorball\ allowance\ benefit\ provided|employee\ floorball\ allowance\ benefit|floorball\ allowance\ benefits|floorball\ allowance\ benefit\ included|floorball\ allowance\ benefit\ package|includes\ floorball\ allowance\ benefit|free\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\-program|floorball\-allowance\ benefit\-program|floorball\ allowance\ benefit\ plan|floorball\ allowance\ benefit\ offered|floorball\ allowance\ benefits\ program|floorball\ allowance\-benefit|floorball\-allowance\ benefit|floorball\-allowance\-benefit|floorball\ allowance\-benefit\ program|floorball\ allowance\ benefits\ package|employee\ floorball\ allowance\ benefits|floorball\ allowance\ benefits\ included|floorball\-allowance\ benefits|floorball\ allowance\ benefits\ plan|floorball\ allowance\ benefits\ offered|includes\ floorball\ allowance\ benefits|free\ floorball\ allowance\ benefits|a\ floorball\ allowance\ benefit|the\ floorball\ allowance\ benefit|\(floorball\ allowance\ benefit\)|floorball\ allowance\ benefit\?|floorball\ allowance\ benefit:|floorball–allowance\ benefit|a\ floorball\ allowance\ benefits|the\ floorball\ allowance\ benefits|free\ floorball\ allowance\ benefit\ program|floorball\ allowance\ benefit\ available|floorball\ allowance\ benefits\ available|our\ floorball\ allowance\ benefit|with\ floorball\ allowance\ benefit|floorball\ allowance–benefit|floorball\ allowance\ benefit\ for\ staff|floorball\ allowance\ benefits\ for\ staff|floorball—allowance\ benefit|floorball\ allowance—benefit|floorball—allowance\ benefits|floorball\ allowance—benefits|floorball–allowance\ benefits|floorball\ allowance–benefits|floorball\ allowance\-benefits|floorball\-allowance\-benefits|floorball\ allowance\-benefits\ program|floorball\-allowance\ benefits\ program|floorball\ allowance\ benefit\ for\ all\ employees|floorball\ allowance\ benefits\ for\ all\ employees|floorball\-allowance\ benefit\ program|floorball\-allowance\ benefit\ plan|floorball\-allowance\ benefits\ plan|floorball\ allowance\ benefit\ programs|floorball\ allowance\ benefits\ programs|floorball\ allowance\ benefits\-program|floorball–allowance\ benefit\ program|floorball—allowance\ benefit\ program|a\ floorball\ allowance\ benefit\ program|the\ floorball\ allowance\ benefit\ program|a\ floorball\ allowance\ benefits\ program|floorball–allowance–benefit|floorball–allowance–benefits|floorball—allowance—benefit|floorball\ allowance\ benefit\ for\ team|floorball\ allowance\ benefits\ for\ team|floorball\ allowance\ benefit\ for\ the\ team|including\ floorball\ allowance\ benefit|including\ floorball\ allowance\ benefits|includes\ a\ floorball\ allowance\ benefit|includes\ the\ floorball\ allowance\ benefit|including\ a\ floorball\ allowance\ benefit|your\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\ packages|floorball\ allowance\ benefit\ plans|floorball\ allowance\ benefits\ packages|floorball\ allowance\ benefits\ plans|floorball\ allowance\ benefit\ for\ everyone|floorball\ allowance\ benefit\ for\ members|floorball\ allowance\ benefit\ for\ workers|floorball—allowance—benefits|floorball\ allowance\ benefits\ for\ workers|floorball\ allowance\ benefit\ program\ for\ employees|floorball\ allowance\ benefits\ program\ for\ employees|floorball\ allowance\ benefit\ plan\ for\ staff|floorball\ allowance\ benefits\ plan\ for\ staff|floorball\ allowance\ benefit\ program\ for\ staff|floorball\ allowance\ benefit\ plan\ for\ employees|floorball\ allowance\ benefits\ program\ for\ staff|floorball\ allowance\ benefits\ plan\ for\ employees|floorball\ allowance\ benefit\ for\ our\ staff|floorball\ allowance\ benefits\ for\ our\ staff|floorball\ allowance\ benefit\ for\ our\ team|floorball\ allowance\ benefits\ for\ our\ team|floorball\ allowance\ benefit\ for\ our\ employees|employee\ floorball\ allowance\ benefit\ program|employee\ floorball\ allowance\ benefits\ program|employee\ floorball\ allowance\ benefit\ plan|employees\ floorball\ allowance\ benefit\ program|staff\ floorball\ allowance\ benefit\ program|monthly\ floorball\ allowance\ benefit|monthly\ floorball\ allowance\ benefits|monthly\ floorball\ allowance\ benefit\ program|monthly\ floorball\ allowance\ benefits\ program|monthly\ floorball\ allowance\ benefit\ plan|monthly\ floorball\ allowance\ benefits\ plan|free\ floorball\ allowance\ benefit\ plan|free\ floorball\ allowance\ benefits\ plan|free\ floorball\ allowance\ benefits\ program|floorball\ allowance\ benefit\ plan\ provided|floorball\ allowance\ benefits\ plan\ provided|floorball\ allowance\ benefit\ program\ provided|floorball\ allowance\ benefit\ package\ provided|our\ floorball\ allowance\ benefits|floorball\-allowance\ benefit\ for\ staff|floorball\-allowance\ benefits\ for\ staff|floorball\-allowance\ benefit\ for\ employees|floorball\-allowance\ benefit\ for\ team|floorball\-allowance\ benefit\ for\ all\ employees|floorball\-allowance\ benefit\ for\ all\ staff|floorball\ allowance\ benefit\ for\ contractors|floorball\ allowance\ benefits\ for\ contractors|floorball\ allowance\ benefit\ scheme|floorball\ allowance\ benefits\ scheme|a\ floorball\-allowance\-benefit|a\ floorball\-allowance\ benefit|a\ floorball\ allowance\-benefit|the\ floorball\-allowance\-benefit|the\ floorball\-allowance\ benefits|the\ floorball\ allowance\-benefits|the\ floorball\-allowance\-benefits|floorball\-allowance\ benefits\ programs|floorball\-allowance\-benefits\ programs|floorball\ allowance\-benefits\ programs|annual\ floorball\ allowance\ benefit|annual\ floorball\ allowance\ benefits|annual\ floorball\ allowance\ benefit\ program|annual\ floorball\ allowance\ benefit\ plan|floorball\ allowance\ benefit\ for\ interns|floorball\ allowance\ benefits\ for\ interns|floorball\ allowance\ benefit\ program\ for\ interns|generous\ floorball\ allowance\ benefit|generous\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ for\ you|floorball\ allowance\ benefits\ for\ you|with\ a\ floorball\ allowance\ benefit|with\ a\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ program\ for\ team|floorball\ allowance\ benefits\ program\ for\ team|floorball\ allowance\ benefit\ plan\ for\ team|floorball\ allowance\ benefits\ plan\ for\ team|floorball\ allowance\ benefit\ program\ for\ the\ team|floorball\ allowance\ benefit\ plan\ for\ the\ team|floorball\ allowance\ benefit\ program\ for\ our\ team|floorball\ allowance\ benefit\ plan\ for\ our\ team|floorball\ allowance\ benefit\ package\ for\ team|floorball\ allowance\ benefits\ package\ for\ team|floorball\ allowance\ benefit\ programs\ for\ team|floorball\ allowance\ benefit\ plans\ for\ team|floorball\ allowance\ benefit\ for\ new\ hires|floorball\ allowance\ benefits\ for\ new\ hires|floorball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ floorball\ allowance\ benefit|quarterly\ floorball\ allowance\ benefits|quarterly\ floorball\ allowance\ benefit\ program|quarterly\ floorball\ allowance\ benefit\ plan|floorball\ allowances\ benefit|floorball\ allowances\ benefits|floorball\ allowance\ benefit\ monthly|floorball\ allowance\ benefits\ monthly|wellness\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\.\.\.|floorball\ allowance\ benefit\ program\ for\ all\ employees|floorball\ allowance\ benefit\ plan\ for\ all\ staff|floorball\ allowance\ benefit\ package\ for\ employees|floorball\ allowance\ benefit\ program\ for\ contractors|floorball\ allowance\ benefit\ scheme\ for\ employees|floorball\ allowance\ benefit\ for\ all\ team\ members|floorball\ allowance\ benefit\ available\ for\ employees|floorball\ allowance\ benefit\ included\ for\ staff|floorball\ allowance\ benefit\ stipend|floorball\ allowance\ benefit\ of\ \$100|floorball\ allowance\ benefits\ program\ for\ all\ employees|floorball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ floorball\ allowance\ benefit|monthly\ free\ floorball\ allowance\ benefit|free\ weekly\ floorball\ allowance\ benefit|free\ annual\ floorball\ allowance\ benefit|weekly\ floorball\ allowance\ benefit|weekly\ floorball\ allowance\ benefits|daily\ floorball\ allowance\ benefit|daily\ floorball\ allowance\ benefits|generous\ floorball\ allowance\ benefit\ program|generous\ floorball\ allowance\ benefits\ program|generous\ floorball\ allowance\ benefit\ plan|generous\ floorball\ allowance\ benefit\ package|monthly\ floorball\ allowance\ benefit\ package|monthly\ floorball\ allowance\ benefits\ package|annual\ floorball\ allowance\ benefit\ package|quarterly\ floorball\ allowance\ benefit\ package|weekly\ floorball\ allowance\ benefit\ package|monthly\ floorball\ allowance\ stipend\ benefit|floorball\ allowance\ benefit\ entitlement|floorball\ allowance\ benefits\ entitlement|floorball\ allowance\ benefit\ offer|floorball\ allowance\ benefits\ offer|floorball\ allowance\ benefit\ perk|floorball\ allowance\ benefits\ perk|floorball\ allowance\ benefit\ available\ for\ staff|floorball\ allowance\ benefit\ \(included\)|floorball\ allowance\ benefits\ \(included\)|free\ floorball\ allowance\ benefit\ for\ staff|free\ floorball\ allowance\ benefits\ for\ staff|free\ floorball\ allowance\ benefit\ for\ employees|free\ floorball\ allowance\ benefits\ for\ employees|free\ floorball\ allowance\ benefit\ for\ team|free\ floorball\ allowance\ benefit\ for\ all\ staff|free\ floorball\ allowance\ benefit\ for\ our\ staff|free\ floorball\ allowance\ benefit\ for\ our\ team|our\ floorball\ allowance\ benefit\ program|our\ floorball\ allowance\ benefits\ program|our\ floorball\ allowance\ benefit\ plan|our\ floorball\ allowance\ benefits\ plan|our\ floorball\ allowance\ benefit\ package|our\ floorball\ allowance\ benefits\ package|your\ floorball\ allowance\ benefit\ program|your\ floorball\ allowance\ benefit\ plan|floorball\ allowance\ benefit\ for\ remote\ staff|floorball\ allowance\ benefits\ for\ remote\ staff|floorball\ allowance\ benefit\ for\ remote\ employees|floorball\ allowance\ benefits\ for\ remote\ employees|floorball\ allowance\ benefit\ for\ remote\ team|floorball\ allowance\ benefit\ for\ remote\ workers|floorball\ allowance\ benefit\ for\ remote\ team\ members|remote\ floorball\ allowance\ benefit|remote\ floorball\ allowance\ benefits|remote\ floorball\ allowance\ benefit\ program|floorball\ allowance\ benefit\ for\ hybrid\ staff|floorball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\ for\ on\-site\ staff|staff\ floorball\ allowance\ benefit|staff\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ schemes|floorball\ allowance\ benefits\ schemes|floorball\ allowance\ benefit\ of\ \$50|floorball\ allowance\ benefits\ of\ \$50|floorball\ allowance\ benefit\ of\ \$25|floorball\ allowance\ benefit\ of\ \$200|monthly\ free\ floorball\ allowance\ benefits|free\ monthly\ floorball\ allowance\ benefit\ program|with\ floorball\ allowance\ benefits|with\ the\ floorball\ allowance\ benefit|with\ the\ floorball\ allowance\ benefits|our\ floorball\ allowance\ benefit\ for\ staff|our\ floorball\ allowance\ benefits\ for\ staff|our\ floorball\ allowance\ benefit\ for\ employees|our\ floorball\ allowance\ benefit\ for\ team|your\ floorball\ allowance\ benefit\ for\ staff|floorball\ allowance\ benefits\ provided|floorball\ allowance\ benefit\ provided\ for\ staff|weekly\ floorball\ allowance\ benefit\ program|weekly\ floorball\ allowance\ benefits\ program|weekly\ floorball\ allowance\ benefit\ plan|daily\ floorball\ allowance\ benefit\ program|floorball\ allowance\ benefit\ for\ part\-timers|floorball\ allowance\ benefits\ for\ part\-timers|floorball\ allowance\ benefit\ for\ part\-time\ staff|floorball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ floorball\ allowance\ benefit|complimentary\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ for\ vendors|floorball\ allowance\ benefits\ for\ vendors|floorball\ allowance\ benefit\ onsite|floorball\ allowance\ benefits\ onsite|floorball\ allowance\ benefit\ on\-site|floorball\ allowance\ benefit\ for\ seasonal\ staff|floorball\ allowance\ benefits\ for\ seasonal\ staff|floorball\ allowance\ benefit\ for\ temporary\ staff|floorball\ allowance\ benefits\ for\ temporary\ staff|floorball\ allowance\ benefit\ for\ contract\ staff|floorball\ allowance\ benefits\ for\ contract\ staff|floorball\ allowance\ benefits\ for\ on\-site\ staff|floorball\ allowance\ benefits\ for\ on\-site\ employees|floorball\ allowance\ benefits\ for\ hybrid\ staff|floorball\ allowance\ benefits\ for\ hybrid\ employees|floorball\ allowance\ benefit\ for\ hybrid\ team|floorball\ allowance\ benefits\ for\ hybrid\ team|floorball\ allowance\ benefits\ for\ remote\ workers|floorball\ allowance\ benefit\ for\ on\-site\ team|floorball\ allowance\ benefits\ for\ on\-site\ team|floorball\ allowance\ benefit\ for\ on\-site\ workers|floorball\ allowance\ benefits\ for\ on\-site\ workers|floorball\ allowance\ benefit\ included\ for\ everyone|floorball\ allowance\ benefits\ included\ for\ everyone|floorball\ allowance\ benefit\ \(free\)|floorball\ allowance\ benefits\ \(free\)|floorball\ allowance\ benefit\ for\ seasonal\ employees|floorball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ floorball\ allowance\ benefit|temporary\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\ for\ seasonal\ workers|floorball\ allowance\ benefits\ for\ seasonal\ workers|floorball\ allowance\ benefit\ for\ contract\ workers|floorball\ allowance\ benefits\ for\ contract\ workers|floorball\ allowance\ benefit\ for\ hybrid\ workers|floorball\ allowance\ benefits\ for\ hybrid\ workers|floorball\ allowance\ benefit\ for\ all\ workers|floorball\ allowance\ benefits\ for\ all\ workers|floorball\ allowance\ benefit\ options|floorball\ allowance\ benefits\ options|floorball\ allowance\ benefit\ option|floorball\ allowance\ benefit\ for\ volunteers|floorball\ allowance\ benefits\ for\ volunteers|floorball\ allowance\ benefits\?|floorball\ allowance\ benefits:|floorball\ allowance\ benefits\.|floorball\ allowance\ benefits!|floorball\ allowance\ benefits\)|floorball\ allowance\ benefit\ included\ for\ all|employees\ floorball\ allowance\ benefit|employees\ floorball\ allowance\ benefits|a\ floorball\ allowance\ benefit\ for\ employees|a\ floorball\ allowance\ benefit\ for\ staff|the\ floorball\ allowance\ benefit\ for\ employees|the\ floorball\ allowance\ benefit\ for\ staff|floorball\ allowance\ benefit\ for\ the\ whole\ team|floorball\ allowance\ benefits\ for\ the\ whole\ team|floorball\ allowance\ benefit\ for\ everybody|floorball\ allowance\ benefits\ for\ everybody|paid\ floorball\ allowance\ benefit|paid\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ reimbursement|floorball\ allowance\ benefits\ reimbursement|floorball\ allowance\ benefit\ for\ new\ staff|floorball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ floorball\ allowance\ benefit|includes\ generous\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\ for\ new\ employees|floorball\ allowance\ benefits\ for\ new\ employees|floorball\ allowance\ benefit\ for\ all|floorball\ allowance\ benefits\ for\ all|floorball\ allowance\ benefit\ for\ the\ staff|floorball\ allowance\ benefits\ for\ the\ staff|floorball\ allowance\ benefit\ for\ the\ employees|floorball\ allowance\ benefits\ for\ the\ employees|floorball\ allowance\ benefit\ for\ people|floorball\ allowance\ benefits\ for\ people|floorball\ allowance\ benefit\ for\ the\ office|floorball\ allowance\ benefits\ for\ the\ office|offers\ floorball\ allowance\ benefit|offers\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ at\ no\ cost|floorball\ allowance\ benefits\ at\ no\ cost|floorball\ allowance\ benefit\ annually|floorball\ allowance\ benefits\ annually|floorball\ allowance\ benefit\ yearly|floorball\ allowance\ benefits\ yearly|floorball\ allowance\ benefit\ for\ staff\ members|floorball\ allowance\ benefits\ for\ staff\ members|floorball\ allowance\ benefit\ of\ \$75|floorball\ allowance\ benefit\ of\ \$150|floorball\ allowance\ benefit\ of\ \$1000|yearly\ floorball\ allowance\ benefit|yearly\ floorball\ allowance\ benefits|we\ offer\ a\ floorball\ allowance\ benefit|we\ offer\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\ applies|floorball\ allowance\ benefits\ apply|floorball\ allowance\ benefit\ eligibility|floorball\ allowance\ benefits\ eligibility|floorball\ allowance\ benefit\ for\ freelancers|floorball\ allowance\ benefits\ for\ freelancers|floorball\ allowance\ benefit\ for\ gig\ workers|floorball\ allowance\ benefit\ for\ shift\ workers|floorball\ allowance\ benefit\ for\ night\ staff|floorball\ allowance\ benefit\ for\ weekend\ staff|floorball\ allowance\ benefit\ for\ hourly\ staff|floorball\ allowance\ benefit\ for\ managers|floorball\ allowance\ benefit\ for\ directors|floorball\ allowance\ benefit\ for\ drivers|floorball\ allowance\ benefit\ for\ nurses|floorball\ allowance\ benefit\ for\ trainees|floorball\ allowance\ benefit\ for\ part\-time\ workers|floorball\ allowance\ benefits\ for\ part\-time\ workers|floorball\ allowance\ benefit\ for\ full\-time\ workers|floorball\ allowance\ benefits\ for\ full\-time\ workers|floorball\ allowance\ benefit\ for\ our\ contractors|floorball\ allowance\ benefits\ for\ our\ contractors|floorball\ allowance\ benefit\ of\ \$250|floorball\ allowance\ benefit\ of\ \$300|floorball\ allowance\ benefit\ worth\ \$100|floorball\ allowance\ benefit\ worth\ \$500|floorball\ allowance\ benefit\ up\ to\ \$100|floorball\ allowance\ benefits\ up\ to\ \$100|floorball\ allowance\ benefit\ \(monthly\)|floorball\ allowance\ benefits\ \(monthly\)|floorball\ allowance\ benefit\ \(remote\)|floorball\ allowance\ benefit\ \(for\ employees\)|floorball\ allowance\ benefits\ for\ everyone|floorball\ allowance\ benefit\ subsidy|floorball\ allowance\ benefit\ discount|floorball\ allowance\ benefit\ voucher|subsidized\ floorball\ allowance\ benefit|subsidized\ floorball\ allowance\ benefits|company\ floorball\ allowance\ benefit|company\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ –\ program|floorball\ allowance\ benefit\ –\ included|floorball\ allowance\ benefit!!|floorball\ allowance\ benefits!!|floorball\ allowance\ benefit!\?|floorball\ allowance\ benefit\ for\ students|floorball\ allowance\ benefits\ for\ students|floorball\ allowance\ benefit\ for\ learners|floorball\ allowance\ benefits\ for\ learners|floorball\ allowance\ benefit\ for\ pupils|floorball\ allowance\ benefit\ for\ teachers|floorball\ allowance\ benefit\ for\ parents|floorball\ allowance\ benefit\ for\ graduates|floorball\ allowance\ benefit\ for\ alumni|floorball\ allowance\ benefit\ for\ a\ student|student\ floorball\ allowance\ benefit|student\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ credit|floorball\ allowance\ benefits\ credit|floorball\ allowance\ benefit\ credits|floorball\ allowance\ benefit\ worth\ \$250|floorball\ allowance\ benefits\ worth\ \$250|floorball\ allowance\ benefit\ worth\ \$50|floorball\ allowance\ benefit\ worth\ \$200|floorball\ allowance\ benefit\ worth\ \$75|floorball\ allowance\ benefit\ worth\ \$150|floorball\ allowance\ benefit\ of\ \$500|floorball\ allowance\ benefits\ of\ \$500|floorball\ allowance\ benefit\ up\ to\ \$250|floorball\ allowance\ benefits\ up\ to\ \$250|floorball\ allowance\ benefit\ allowance|floorball\ allowance\ benefits\ allowance|floorball\ allowance\ benefit\ cashback|floorball\ allowance\ benefit\ rebate|floorball\ allowance\ benefit\ refund|floorball\ allowance\ benefit\-programs|floorball\ allowance\ benefits\-programs|floorball\ allowance\ benefit\-plans|floorball\ allowance\ benefit\-packages|floorball\ allowance\ benefit–program|floorball\ allowance\ benefit–programs|floorball\ allowance\ benefit–plan|floorball\ allowance\ benefit–plans|floorball\ allowance\ benefit–package|floorball\ allowance\ benefit–packages|floorball\ allowance\ benefits–program|floorball\ allowance\ benefits–programs|floorball\ allowance\ benefit—program|floorball\ allowance\ benefit—programs|floorball\ allowance\ benefit—plan|floorball\ allowance\ benefit—package|floorball\ allowance\ benefit\ \(staff\)|floorball\ allowance\ benefits\ \(staff\)|floorball\ allowance\ benefit\ \(employees\)|floorball\ allowance\ benefit\ \(team\)|floorball\ allowance\ benefit\ \(all\ staff\)|floorball\ allowance\ benefit\ \(everyone\)|floorball\ allowance\ benefit\ \(for\ staff\)|no\ floorball\ allowance\ benefit|no\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ policy|floorball\ allowance\ benefits\ policy|floorball\ allowance\ benefit\ policies|floorball\ allowance\ benefit\ for\ colleagues|floorball\ allowance\ benefits\ for\ colleagues|floorball\ allowance\ benefit\ for\ teammates|floorball\ allowance\ benefits\ for\ teammates|floorball\ allowance\ benefit\ for\ personnel|floorball\ allowance\ benefits\ for\ personnel|floorball\ allowance\ benefits–plan|floorball\ allowance\ benefits–plans|floorball\ allowance\ benefits–package|floorball\ allowance\ benefits–packages|floorball\ allowance\ benefits—program|floorball\ allowance\ benefits—programs|floorball\ allowance\ benefits—plan|floorball\ allowance\ benefits—plans|floorball\ allowance\ benefits—package|floorball\ allowance\ benefits—packages|floorball\ allowance\ benefit—plans|floorball\ allowance\ benefit—packages|floorball\ allowance\ benefit\-perk|floorball\ allowance\ benefit\-perks|floorball\ allowance\ benefits\-perk|floorball\ allowance\ benefit\-scheme|floorball\ allowance\ benefit\-schemes|floorball\ allowance\ benefit\-option|floorball\ allowance\ benefit\-options|floorball\ allowance\ benefit\-policy|floorball\ allowance\ benefit\-policies|floorball\ allowance\ benefit\-entitlement|floorball\ allowance\ benefit\-reimbursement|floorball\ allowance\ benefit\-stipend|floorball\ allowance\ benefit\-allowance|a\ floorball\ allowance\ benefit\ plan|a\ floorball\ allowance\ benefit\ plans|a\ floorball\ allowance\ benefit\ package|a\ floorball\ allowance\ benefit\ packages|a\ floorball\ allowance\ benefits\ plan|a\ floorball\ allowance\ benefits\ package|a\ floorball\ allowance\ benefit\ perk|a\ floorball\ allowance\ benefit\ scheme|a\ floorball\ allowance\ benefit\ policy|the\ floorball\ allowance\ benefit\ plan|the\ floorball\ allowance\ benefit\ package|the\ floorball\ allowance\ benefits\ plan|the\ floorball\ allowance\ benefits\ package|the\ floorball\ allowance\ benefit\ perk|the\ floorball\ allowance\ benefit\ scheme|floorball\ allowance\ benefit\ today|floorball\ allowance\ benefits\ today|floorball\ allowance\ benefit\ now|floorball\ allowance\ benefits\ now|floorball\ allowance\ benefit\ plan\ today|floorball\ allowance\ benefit\ program\ today|floorball\ allowance\ benefit\ of\ \$400|floorball\ allowance\ benefits\ of\ \$400|floorball\ allowance\ benefit\ worth\ \$400|floorball\ allowance\ benefits\ worth\ \$400|floorball\ allowance\ benefit\ up\ to\ \$400|floorball\ allowance\ benefits\ up\ to\ \$400|floorball\ allowance\ benefit\ of\ \$600|floorball\ allowance\ benefits\ of\ \$600|floorball\ allowance\ benefit\ worth\ \$600|floorball\ allowance\ benefits\ worth\ \$600|floorball\ allowance\ benefit\ up\ to\ \$600|floorball\ allowance\ benefits\ up\ to\ \$600|floorball\ allowance\ benefit\ of\ \$800|floorball\ allowance\ benefits\ of\ \$800|floorball\ allowance\ benefit\ worth\ \$800|floorball\ allowance\ benefits\ worth\ \$800|floorball\ allowance\ benefit\ up\ to\ \$800|floorball\ allowance\ benefits\ up\ to\ \$800|floorball\ allowance\ benefit\ for\ dads|floorball\ allowance\ benefits\ for\ dads|floorball\ allowance\ benefit\ for\ fathers|floorball\ allowance\ benefits\ for\ fathers|floorball\ allowance\ benefits\ for\ parents|floorball\ allowance\ benefit\ for\ crew|floorball\ allowance\ benefits\ for\ crew|floorball\ allowance\ benefit\ for\ aides|floorball\ allowance\ benefits\ for\ aides|floorball\ allowance\ benefit\ for\ temps|floorball\ allowance\ benefits\ for\ temps|floorball\ allowance\ benefit\ for\ helpers|floorball\ allowance\ benefits\ for\ helpers|floorball\ allowance\ benefit\ for\ apprentices|floorball\ allowance\ benefits\ for\ apprentices|floorball\ allowance\ benefit\ for\ applicants|floorball\ allowance\ benefits\ for\ applicants|floorball\ allowance\ benefit\ for\ candidates|floorball\ allowance\ benefits\ for\ candidates|floorball\ allowance\ benefit\ for\ executives|floorball\ allowance\ benefits\ for\ executives|floorball\ allowance\ benefit\ bonus|floorball\ allowance\ benefits\ bonus|floorball\ allowance\ benefit\ grant|floorball\ allowance\ benefits\ grant|floorball\ allowance\ benefit\ points|floorball\ allowance\ benefits\ points|floorball\ allowance\ benefit\ reward|floorball\ allowance\ benefits\ reward|floorball\ allowance\ benefit\ coverage|floorball\ allowance\ benefits\ coverage|floorball\ allowance\ benefit\ fund|floorball\ allowance\ benefits\ fund|floorball\ allowance\ benefit\ support|floorball\ allowance\ benefits\ support|additional\ floorball\ allowance\ benefit|additional\ floorball\ allowance\ benefits|extra\ floorball\ allowance\ benefit|extra\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ \$400|floorball\ allowance\ benefits\ \$400|floorball\ allowance\ benefit\ \$600|floorball\ allowance\ benefits\ \$600|floorball\ allowance\ benefit\ \$800|floorball\ allowance\ benefits\ \$800|floorball\ allowance\ benefit\ \$900|floorball\ allowance\ benefits\ \$900|floorball\ allowance\ benefit\ of\ \$900|floorball\ allowance\ benefits\ of\ \$900|floorball\ allowance\ benefit\ worth\ \$900|floorball\ allowance\ benefits\ worth\ \$900|floorball\ allowance\ benefit\ up\ to\ \$900|floorball\ allowance\ benefits\ up\ to\ \$900|floorball\ allowance\ benefit\ for\ moms|floorball\ allowance\ benefits\ for\ moms|floorball\ allowance\ benefit\ for\ mothers|floorball\ allowance\ benefits\ for\ mothers|floorball\ allowance\ benefit\ for\ kids|floorball\ allowance\ benefits\ for\ kids|floorball\ allowance\ benefit\ for\ children|floorball\ allowance\ benefits\ for\ children|floorball\ allowance\ benefit\ for\ seniors|floorball\ allowance\ benefits\ for\ seniors|floorball\ allowance\ benefit\ for\ retirees|floorball\ allowance\ benefits\ for\ retirees|floorball\ allowance\ benefit\ for\ veterans|floorball\ allowance\ benefits\ for\ veterans|floorball\ allowance\ benefit\ for\ spouses|floorball\ allowance\ benefits\ for\ spouses|floorball\ allowance\ benefit\ for\ partners|floorball\ allowance\ benefits\ for\ partners|floorball\ allowance\ benefit\ for\ families|floorball\ allowance\ benefits\ for\ families|floorball\ allowance\ benefit\ for\ dependents|floorball\ allowance\ benefits\ for\ dependents|floorball\ allowance\ benefit\ card|floorball\ allowance\ benefits\ card|floorball\ allowance\ benefit\ pass|floorball\ allowance\ benefits\ pass|floorball\ allowance\ benefit\ access|floorball\ allowance\ benefits\ access|floorball\ allowance\ benefit\ entry|floorball\ allowance\ benefits\ entry|floorball\ allowance\ benefit\ \$1000|floorball\ allowance\ benefits\ \$1000|floorball\ allowance\ benefit\ worth\ \$1000|floorball\ allowance\ benefits\ worth\ \$1000|floorball\ allowance\ benefit\ up\ to\ \$1000|floorball\ allowance\ benefits\ up\ to\ \$1000|floorball\ allowance\ benefit\ \$125|floorball\ allowance\ benefits\ \$125|floorball\ allowance\ benefit\ \$175|floorball\ allowance\ benefits\ \$175|floorball\ allowance\ benefit\ for\ grandparents|floorball\ allowance\ benefits\ for\ grandparents|floorball\ allowance\ benefit\ for\ toddlers|floorball\ allowance\ benefits\ for\ toddlers|floorball\ allowance\ benefit\ for\ infants|floorball\ allowance\ benefits\ for\ infants|floorball\ allowance\ benefit\ for\ babies|floorball\ allowance\ benefits\ for\ babies|floorball\ allowance\ benefit\ for\ teens|floorball\ allowance\ benefits\ for\ teens|floorball\ allowance\ benefit\ for\ teenagers|floorball\ allowance\ benefits\ for\ teenagers|floorball\ allowance\ benefit\ for\ adults|floorball\ allowance\ benefits\ for\ adults|floorball\ allowance\ benefit\ for\ women|floorball\ allowance\ benefits\ for\ women|floorball\ allowance\ benefit\ for\ men|floorball\ allowance\ benefits\ for\ men|floorball\ allowance\ benefit\ for\ girls|floorball\ allowance\ benefits\ for\ girls|floorball\ allowance\ benefit\ for\ boys|floorball\ allowance\ benefits\ for\ boys|floorball\ allowance\ benefit\ ticket|floorball\ allowance\ benefits\ ticket|floorball\ allowance\ benefits\ voucher|floorball\ allowance\ benefit\ membership|floorball\ allowance\ benefits\ membership|floorball\ allowance\ benefit\ subscription|floorball\ allowance\ benefits\ subscription|floorball\ allowance\ benefit\ \$1500|floorball\ allowance\ benefits\ \$1500|floorball\ allowance\ benefit\ worth\ \$1500|floorball\ allowance\ benefits\ worth\ \$1500|floorball\ allowance\ benefit\ up\ to\ \$1500|floorball\ allowance\ benefits\ up\ to\ \$1500|floorball\ allowance\ benefit\ \$225|floorball\ allowance\ benefits\ \$225|floorball\ allowance\ benefit\ \$275|floorball\ allowance\ benefits\ \$275|floorball\ allowance\ benefit\ is\ included|floorball\ allowance\ benefits\ are\ included|floorball\ allowance\ benefit\ is\ provided|floorball\ allowance\ benefits\ are\ provided|floorball\ allowance\ benefit\ \-\ included|floorball\ allowance\ benefits\ \-\ included|floorball\ allowance\ benefit\ \-\ provided|floorball\ allowance\ benefits\ \-\ provided|a\ monthly\ floorball\ allowance\ benefit|a\ monthly\ floorball\ allowance\ benefits|the\ monthly\ floorball\ allowance\ benefit|floorball\ allowance\ benefit\ per\ month|floorball\ allowance\ benefits\ per\ month|floorball\ allowance\ benefit\ per\ year|floorball\ allowance\ benefits\ per\ year|floorball\ allowance\ benefit\ \(worth\ \$100\)|floorball\ allowance\ benefits\ \(worth\ \$100\)|floorball\ allowance\ benefit\ \&\ more|floorball\ allowance\ benefits\ \&\ more|floorball\ allowance\ benefit\ from\ day\ one|floorball\ allowance\ benefits\ from\ day\ one|floorball\ allowance\ benefit\ for\ every\ employee|floorball\ allowance\ benefits\ for\ every\ employee|floorball\ allowance\ benefit\ for\ each\ employee|floorball\ allowance\ benefits\ for\ each\ employee|floorball\ allowance\ benefit\ for\ every\ worker|floorball\ allowance\ benefits\ for\ every\ worker|floorball\ allowance\ benefit\ for\ each\ worker|floorball\ allowance\ benefits\ for\ each\ worker|floorball\ allowance\ benefit\ for\ employee|floorball\ allowance\ benefits\ for\ employee|floorball\ allowance\ benefit\ for\ worker|floorball\ allowance\ benefits\ for\ worker|floorball\ allowance\ benefit\ for\ all\ the\ staff|floorball\ allowance\ benefits\ for\ all\ the\ staff|floorball\ allowance\ benefit\ for\ all\ the\ employees|floorball\ allowance\ benefits\ for\ all\ the\ employees|floorball\ allowance\ benefit\ perks|floorball\ allowance\ benefits\ perks|floorball\ allowance\ benefit\ weekly|floorball\ allowance\ benefits\ weekly|floorball\ allowance\ benefit\ \$700|floorball\ allowance\ benefits\ \$700|floorball\ allowance\ benefit\ \$500|floorball\ allowance\ benefits\ \$500|floorball\ allowance\ benefit\ worth\ \$950|floorball\ allowance\ benefits\ worth\ \$950|floorball\ allowance\ benefit\ worth\ \$700|floorball\ allowance\ benefits\ worth\ \$700|floorball\ allowance\ benefit\ up\ to\ \$700|floorball\ allowance\ benefits\ up\ to\ \$700|floorball\ allowance\ benefit\ for\ sons|floorball\ allowance\ benefits\ for\ sons|floorball\ allowance\ benefit\ for\ daughters|floorball\ allowance\ benefits\ for\ daughters|floorball\ allowance\ benefit\ for\ siblings|floorball\ allowance\ benefits\ for\ siblings|floorball\ allowance\ benefit\ for\ brothers|floorball\ allowance\ benefits\ for\ brothers|floorball\ allowance\ benefit\ for\ sisters|floorball\ allowance\ benefits\ for\ sisters|floorball\ allowance\ benefit\ for\ husbands|floorball\ allowance\ benefits\ for\ husbands|floorball\ allowance\ benefit\ for\ wives|floorball\ allowance\ benefits\ for\ wives|floorball\ allowance\ benefit\ for\ grandchildren|floorball\ allowance\ benefits\ for\ grandchildren|floorball\ allowance\ benefit\ for\ nieces|floorball\ allowance\ benefits\ for\ nieces|floorball\ allowance\ benefit\ for\ nephews|floorball\ allowance\ benefits\ for\ nephews|floorball\ allowance\ benefit\ for\ uncles|floorball\ allowance\ benefits\ for\ uncles|floorball\ allowance\ benefit\ for\ aunts|floorball\ allowance\ benefits\ for\ aunts|floorball\ allowance\ benefit\ for\ cousins|floorball\ allowance\ benefits\ for\ cousins|floorball\ allowance\ benefit\ wallet|floorball\ allowance\ benefits\ wallet|floorball\ allowance\ benefit\ gift|floorball\ allowance\ benefits\ gift|floorball\ allowance\ benefit\ coupon|floorball\ allowance\ benefits\ coupon|floorball\ allowance\ benefit\ deal|floorball\ allowance\ benefits\ deal|floorball\ allowance\ benefit\ credit\ card|floorball\ allowance\ benefits\ credit\ card|floorball\ allowance\ benefit\ gift\ card|floorball\ allowance\ benefits\ gift\ card|floorball\ allowance\ benefit\ \$2000|floorball\ allowance\ benefits\ \$2000|floorball\ allowance\ benefit\ worth\ \$2000|floorball\ allowance\ benefits\ worth\ \$2000|floorball\ allowance\ benefit\ up\ to\ \$2000|floorball\ allowance\ benefits\ up\ to\ \$2000|floorball\ allowance\ benefit\ \$325|floorball\ allowance\ benefits\ \$325|floorball\ allowance\ benefit\ \$375|floorball\ allowance\ benefits\ \$375|floorball\ allowance\ benefit…|floorball\ allowance\ benefits…|floorball\ allowance\ benefit\ …|floorball\ allowance\ benefits\ …|floorball\ allowance\ benefit\-|floorball\ allowance\ benefits\-|floorball\ allowance\ benefit\ \-|floorball\ allowance\ benefits\ \-|floorball\ allowance\ benefit–|floorball\ allowance\ benefits–|floorball\ allowance\ benefit—|floorball\ allowance\ benefits—|floorball\ allowance\ benefit\ wallet\ for\ employees|floorball\ allowance\ benefits\ wallet\ for\ employees|floorball\ allowance\ benefit\ wallet\ for\ staff|floorball\ allowance\ benefits\ wallet\ for\ staff|floorball\ allowance\ benefit\ for\ in\-laws|floorball\ allowance\ benefits\ for\ in\-laws|floorball\ allowance\ benefit\ for\ stepchildren|floorball\ allowance\ benefits\ for\ stepchildren|floorball\ allowance\ benefit\ for\ stepkids|floorball\ allowance\ benefits\ for\ stepkids|floorball\ allowance\ benefit\ for\ foster\ children|floorball\ allowance\ benefits\ for\ foster\ children|floorball\ allowance\ benefit\ for\ adopted\ children|floorball\ allowance\ benefits\ for\ adopted\ children|floorball\ allowance\ benefit\ for\ godchildren|floorball\ allowance\ benefits\ for\ godchildren|floorball\ allowance\ benefit\ for\ grandsons|floorball\ allowance\ benefits\ for\ grandsons|floorball\ allowance\ benefit\ for\ granddaughters|floorball\ allowance\ benefits\ for\ granddaughters|floorball\ allowance\ benefit\ for\ great\-grandchildren|floorball\ allowance\ benefits\ for\ great\-grandchildren|floorball\ allowance\ benefit\ for\ parents\-in\-law|floorball\ allowance\ benefits\ for\ parents\-in\-law|floorball\ allowance\ benefit\ for\ mothers\-in\-law|floorball\ allowance\ benefits\ for\ mothers\-in\-law|floorball\ allowance\ benefit\ for\ fathers\-in\-law|floorball\ allowance\ benefits\ for\ fathers\-in\-law|floorball\ allowance\ benefit\ for\ sisters\-in\-law|floorball\ allowance\ benefits\ for\ sisters\-in\-law|floorball\ allowance\ benefit\ for\ brothers\-in\-law|floorball\ allowance\ benefits\ for\ brothers\-in\-law|floorball\ allowance\ benefit\ check|floorball\ allowance\ benefits\ check|floorball\ allowance\ benefit\ payout|floorball\ allowance\ benefits\ payout|floorball\ allowance\ benefit\ app|floorball\ allowance\ benefits\ app|floorball\ allowance\ benefit\ portal|floorball\ allowance\ benefits\ portal|floorball\ allowance\ benefit\ account|floorball\ allowance\ benefits\ account|floorball\ allowance\ benefit\ balance|floorball\ allowance\ benefits\ balance|floorball\ allowance\ benefit\ \$2500|floorball\ allowance\ benefits\ \$2500|floorball\ allowance\ benefit\ worth\ \$2500|floorball\ allowance\ benefits\ worth\ \$2500|floorball\ allowance\ benefit\ up\ to\ \$2500|floorball\ allowance\ benefits\ up\ to\ \$2500|floorball\ allowance\ benefit\ \$100|floorball\ allowance\ benefits\ \$100|floorball\ allowance\ benefit\ \$425|floorball\ allowance\ benefits\ \$425|floorball\ allowance\ benefit\ \$475|floorball\ allowance\ benefits\ \$475|floorball\ allowance\ benefit\ each\ month|floorball\ allowance\ benefits\ each\ month|floorball\ allowance\ benefit\ every\ month|floorball\ allowance\ benefits\ every\ month|floorball\ allowance\ benefit\ each\ year|floorball\ allowance\ benefits\ each\ year|floorball\ allowance\ benefit\ every\ year|floorball\ allowance\ benefits\ every\ year|floorball\ allowance\ benefit\ each\ week|floorball\ allowance\ benefits\ each\ week|floorball\ allowance\ benefit\ every\ week|floorball\ allowance\ benefits\ every\ week|floorball\ allowance\ benefit\ each\ day|floorball\ allowance\ benefits\ each\ day|floorball\ allowance\ benefit\ every\ day|floorball\ allowance\ benefits\ every\ day|floorball\ allowance\ benefit\ per\ week|floorball\ allowance\ benefits\ per\ week|floorball\ allowance\ benefit\ per\ day|floorball\ allowance\ benefits\ per\ day|floorball\ allowance\ benefit;|floorball\ allowance\ benefits;|floorball\ allowance\ benefit,|floorball\ allowance\ benefits,|floorball\ allowance\ benefit\ check\ for\ employees|floorball\ allowance\ benefits\ check\ for\ employees|floorball\ allowance\ benefit\ account\ for\ staff|floorball\ allowance\ benefits\ account\ for\ staff|free\ floorball\ allowance\ benefits\ for\ all\ staff|free\ floorball\ allowance\ benefit\ for\ all\ employees|free\ floorball\ allowance\ benefits\ for\ all\ employees|free\ floorball\ allowance\ benefits\ for\ team|free\ floorball\ allowance\ benefit\ for\ volunteers|free\ floorball\ allowance\ benefits\ for\ volunteers|free\ floorball\ allowance\ benefit\ for\ workers|free\ floorball\ allowance\ benefits\ for\ workers|free\ floorball\ allowance\ benefit\ for\ everyone|free\ floorball\ allowance\ benefits\ for\ everyone|free\ floorball\ allowance\ benefit\ for\ team\ members|free\ floorball\ allowance\ benefits\ for\ team\ members|free\ floorball\ allowance\ benefit\ for\ colleagues|free\ floorball\ allowance\ benefits\ for\ colleagues|includes\ floorball\ allowance\ benefit\ for\ staff|includes\ floorball\ allowance\ benefits\ for\ staff|includes\ floorball\ allowance\ benefit\ for\ employees|includes\ floorball\ allowance\ benefits\ for\ employees|includes\ floorball\ allowance\ benefit\ for\ all\ staff|includes\ floorball\ allowance\ benefits\ for\ all\ staff|includes\ floorball\ allowance\ benefit\ for\ all\ employees|includes\ floorball\ allowance\ benefits\ for\ all\ employees|includes\ floorball\ allowance\ benefit\ for\ team|includes\ floorball\ allowance\ benefits\ for\ team|includes\ floorball\ allowance\ benefit\ for\ volunteers|includes\ floorball\ allowance\ benefits\ for\ volunteers|includes\ floorball\ allowance\ benefit\ for\ workers|includes\ floorball\ allowance\ benefits\ for\ workers|includes\ floorball\ allowance\ benefit\ for\ everyone|includes\ floorball\ allowance\ benefits\ for\ everyone|includes\ floorball\ allowance\ benefit\ for\ team\ members|includes\ floorball\ allowance\ benefits\ for\ team\ members|includes\ floorball\ allowance\ benefit\ for\ colleagues|includes\ floorball\ allowance\ benefits\ for\ colleagues|with\ floorball\ allowance\ benefit\ for\ staff|with\ floorball\ allowance\ benefits\ for\ staff|with\ floorball\ allowance\ benefit\ for\ employees|with\ floorball\ allowance\ benefits\ for\ employees|with\ floorball\ allowance\ benefit\ for\ all\ staff|with\ floorball\ allowance\ benefits\ for\ all\ staff|with\ floorball\ allowance\ benefit\ for\ all\ employees|with\ floorball\ allowance\ benefits\ for\ all\ employees|with\ floorball\ allowance\ benefit\ for\ team|with\ floorball\ allowance\ benefits\ for\ team|with\ floorball\ allowance\ benefit\ for\ volunteers|with\ floorball\ allowance\ benefits\ for\ volunteers|with\ floorball\ allowance\ benefit\ for\ workers|with\ floorball\ allowance\ benefits\ for\ workers|with\ floorball\ allowance\ benefit\ for\ everyone|with\ floorball\ allowance\ benefits\ for\ everyone|with\ floorball\ allowance\ benefit\ for\ team\ members|with\ floorball\ allowance\ benefits\ for\ team\ members|with\ floorball\ allowance\ benefit\ for\ colleagues|with\ floorball\ allowance\ benefits\ for\ colleagues|our\ floorball\ allowance\ benefits\ for\ employees|our\ floorball\ allowance\ benefit\ for\ all\ staff|our\ floorball\ allowance\ benefits\ for\ all\ staff|our\ floorball\ allowance\ benefit\ for\ all\ employees|our\ floorball\ allowance\ benefits\ for\ all\ employees|our\ floorball\ allowance\ benefits\ for\ team|our\ floorball\ allowance\ benefit\ for\ volunteers|our\ floorball\ allowance\ benefits\ for\ volunteers|our\ floorball\ allowance\ benefit\ for\ workers|our\ floorball\ allowance\ benefits\ for\ workers|our\ floorball\ allowance\ benefit\ for\ everyone|our\ floorball\ allowance\ benefits\ for\ everyone|our\ floorball\ allowance\ benefit\ for\ team\ members|our\ floorball\ allowance\ benefits\ for\ team\ members|our\ floorball\ allowance\ benefit\ for\ colleagues|our\ floorball\ allowance\ benefits\ for\ colleagues|your\ floorball\ allowance\ benefits\ for\ staff|your\ floorball\ allowance\ benefit\ for\ employees|your\ floorball\ allowance\ benefits\ for\ employees|your\ floorball\ allowance\ benefit\ for\ all\ staff|your\ floorball\ allowance\ benefits\ for\ all\ staff|your\ floorball\ allowance\ benefit\ for\ all\ employees|your\ floorball\ allowance\ benefits\ for\ all\ employees|your\ floorball\ allowance\ benefit\ for\ team|your\ floorball\ allowance\ benefits\ for\ team|your\ floorball\ allowance\ benefit\ for\ volunteers|your\ floorball\ allowance\ benefits\ for\ volunteers|your\ floorball\ allowance\ benefit\ for\ workers|your\ floorball\ allowance\ benefits\ for\ workers|your\ floorball\ allowance\ benefit\ for\ everyone|your\ floorball\ allowance\ benefits\ for\ everyone|your\ floorball\ allowance\ benefit\ for\ team\ members|your\ floorball\ allowance\ benefits\ for\ team\ members|your\ floorball\ allowance\ benefit\ for\ colleagues|your\ floorball\ allowance\ benefits\ for\ colleagues|floorball\ allowance\ benefit\ for\ widows|floorball\ allowance\ benefits\ for\ widows|floorball\ allowance\ benefit\ for\ widowers|floorball\ allowance\ benefits\ for\ widowers|floorball\ allowance\ benefit\ for\ orphans|floorball\ allowance\ benefits\ for\ orphans|floorball\ allowance\ benefit\ for\ foster\ parents|floorball\ allowance\ benefits\ for\ foster\ parents|floorball\ allowance\ benefit\ for\ single\ parents|floorball\ allowance\ benefits\ for\ single\ parents|floorball\ allowance\ benefit\ for\ new\ parents|floorball\ allowance\ benefits\ for\ new\ parents|floorball\ allowance\ benefit\ for\ expecting\ mothers|floorball\ allowance\ benefits\ for\ expecting\ mothers|floorball\ allowance\ benefit\ for\ pregnant\ women|floorball\ allowance\ benefits\ for\ pregnant\ women|floorball\ allowance\ benefit\ helpline|floorball\ allowance\ benefits\ helpline|floorball\ allowance\ benefit\ hotline|floorball\ allowance\ benefits\ hotline|floorball\ allowance\ benefit\ center|floorball\ allowance\ benefits\ center|floorball\ allowance\ benefit\ centre|floorball\ allowance\ benefits\ centre|floorball\ allowance\ benefit\ office|floorball\ allowance\ benefits\ office|floorball\ allowance\ benefit\ desk|floorball\ allowance\ benefits\ desk|floorball\ allowance\ benefit\ line|floorball\ allowance\ benefits\ line|floorball\ allowance\ benefit\ \$3000|floorball\ allowance\ benefits\ \$3000|floorball\ allowance\ benefit\ worth\ \$3000|floorball\ allowance\ benefits\ worth\ \$3000|floorball\ allowance\ benefit\ up\ to\ \$3000|floorball\ allowance\ benefits\ up\ to\ \$3000|floorball\ allowance\ benefit\ \$525|floorball\ allowance\ benefits\ \$525|floorball\ allowance\ benefit\ \$575|floorball\ allowance\ benefits\ \$575|floorball\ allowance\ benefit\ twice\ a\ month|floorball\ allowance\ benefits\ twice\ a\ month|floorball\ allowance\ benefit\ twice\ a\ year|floorball\ allowance\ benefits\ twice\ a\ year|floorball\ allowance\ benefit\ once\ a\ month|floorball\ allowance\ benefits\ once\ a\ month|floorball\ allowance\ benefit\ once\ a\ year|floorball\ allowance\ benefits\ once\ a\ year|floorball\ allowance\ benefit\.\.|floorball\ allowance\ benefits\.\.|free\ floorball\-allowance\ benefit|free\ floorball\-allowance\ benefits|includes\ floorball\-allowance\ benefit|includes\ floorball\-allowance\ benefits|with\ floorball\-allowance\ benefit|with\ floorball\-allowance\ benefits|our\ floorball\-allowance\ benefit|our\ floorball\-allowance\ benefits|your\ floorball\-allowance\ benefit|your\ floorball\-allowance\ benefits|a\ floorball\-allowance\ benefits|the\ floorball\-allowance\ benefit|monthly\ floorball\-allowance\ benefit|monthly\ floorball\-allowance\ benefits|annual\ floorball\-allowance\ benefit|annual\ floorball\-allowance\ benefits|generous\ floorball\-allowance\ benefit|generous\ floorball\-allowance\ benefits|paid\ floorball\-allowance\ benefit|paid\ floorball\-allowance\ benefits|floorball\-allowance\ benefits\ for\ employees|floorball\-allowance\ benefits\ for\ all\ staff|floorball\-allowance\ benefits\ for\ all\ employees|floorball\-allowance\ benefits\ for\ team|floorball\-allowance\ benefit\ for\ volunteers|floorball\-allowance\ benefits\ for\ volunteers|floorball\-allowance\ benefit\ for\ workers|floorball\-allowance\ benefits\ for\ workers|floorball\-allowance\ benefit\ for\ everyone|floorball\-allowance\ benefits\ for\ everyone|floorball\-allowance\ benefit\ for\ team\ members|floorball\-allowance\ benefits\ for\ team\ members|floorball\-allowance\ benefit\ for\ colleagues|floorball\-allowance\ benefits\ for\ colleagues|floorball\-allowance\ benefit\ for\ contractors|floorball\-allowance\ benefits\ for\ contractors|floorball\-allowance\ benefit\ for\ interns|floorball\-allowance\ benefits\ for\ interns|floorball\-allowance\ benefit\ package|floorball\-allowance\ benefits\ package|floorball\-allowance\ benefit\ scheme|floorball\-allowance\ benefits\ scheme|floorball\-allowance\ benefit\ policy|floorball\-allowance\ benefits\ policy|floorball\-allowance\ benefit\ perk|floorball\-allowance\ benefits\ perk|floorball\-allowance\ benefit\ options|floorball\-allowance\ benefits\ options|floorball\ allowance\ benefit\ \$3500|floorball\ allowance\ benefits\ \$3500|floorball\ allowance\ benefit\ worth\ \$3500|floorball\ allowance\ benefits\ worth\ \$3500|floorball\ allowance\ benefit\ up\ to\ \$3500|floorball\ allowance\ benefits\ up\ to\ \$3500|floorball\ allowance\ benefit\ \$625|floorball\ allowance\ benefits\ \$625|floorball\ allowance\ benefit\ \$675|floorball\ allowance\ benefits\ \$675|floorball\ allowance\ benefit\ for\ stepparents|floorball\ allowance\ benefits\ for\ stepparents|floorball\ allowance\ benefit\ for\ stepmothers|floorball\ allowance\ benefits\ for\ stepmothers|floorball\ allowance\ benefit\ for\ stepfathers|floorball\ allowance\ benefits\ for\ stepfathers|floorball\ allowance\ benefit\ for\ godparents|floorball\ allowance\ benefits\ for\ godparents|floorball\ allowance\ benefit\ for\ godmothers|floorball\ allowance\ benefits\ for\ godmothers|floorball\ allowance\ benefit\ for\ godfathers|floorball\ allowance\ benefits\ for\ godfathers|floorball\ allowance\ benefit\ for\ boyfriends|floorball\ allowance\ benefits\ for\ boyfriends|floorball\ allowance\ benefit\ for\ girlfriends|floorball\ allowance\ benefits\ for\ girlfriends|floorball\ allowance\ benefit\ marketplace|floorball\ allowance\ benefits\ marketplace|floorball\ allowance\ benefit\ store|floorball\ allowance\ benefits\ store|floorball\ allowance\ benefit\ shop|floorball\ allowance\ benefits\ shop|floorball\ allowance\ benefit\ catalog|floorball\ allowance\ benefits\ catalog|floorball\ allowance\ benefit\ catalogue|floorball\ allowance\ benefits\ catalogue|floorball\ allowance\ benefit\ directory|floorball\ allowance\ benefits\ directory|floorball\ allowance\ benefit\ guide|floorball\ allowance\ benefits\ guide|floorball\ allowance\ benefit\ handbook|floorball\ allowance\ benefits\ handbook|floorball\ allowance\ benefit\ every\ other\ month|floorball\ allowance\ benefits\ every\ other\ month|floorball\ allowance\ benefit\ every\ other\ year|floorball\ allowance\ benefits\ every\ other\ year|floorball\ allowance\ benefit\ every\ other\ week|floorball\ allowance\ benefits\ every\ other\ week|floorball\ allowance\ benefit\ twice\ weekly|floorball\ allowance\ benefits\ twice\ weekly|floorball\ allowance\ benefit\ twice\ monthly|floorball\ allowance\ benefits\ twice\ monthly|floorball\ allowance\ benefit\ twice\ yearly|floorball\ allowance\ benefits\ twice\ yearly|floorball\ allowance\ benefit\ once\ weekly|floorball\ allowance\ benefits\ once\ weekly|floorball\ allowance\ benefits\.\.\.|"floorball\ allowance\ benefit"|"floorball\ allowance\ benefits"|'floorball\ allowance\ benefit'|'floorball\ allowance\ benefits'|“floorball\ allowance\ benefit”|“floorball\ allowance\ benefits”|‘floorball\ allowance\ benefit’|‘floorball\ allowance\ benefits’|\[floorball\ allowance\ benefit\]|\[floorball\ allowance\ benefits\]|\{floorball\ allowance\ benefit\}|\{floorball\ allowance\ benefits\}|«floorball\ allowance\ benefit»|«floorball\ allowance\ benefits»|\(floorball\ allowance\ benefit|\(floorball\ allowance\ benefits|\[floorball\ allowance\ benefit|\[floorball\ allowance\ benefits|floorball​\ allowance\ benefit|floorball​\ allowance\ benefits|floorball\ allowance\ bene​fit|floorball\ allowance\ bene​fits|floorball‌\ allowance\ benefit|floorball‌\ allowance\ benefits|floorball\ allowance\ bene‌fit|floorball\ allowance\ bene‌fits|floorball‍\ allowance\ benefit|floorball‍\ allowance\ benefits|floorball\ allowance\ bene‍fit|floorball\ allowance\ bene‍fits|floorball­\ allowance\ benefit|floorball­\ allowance\ benefits|floorball\ allowance\ bene­fit|floorball\ allowance\ bene­fits|floorball⁠\ allowance\ benefit|floorball⁠\ allowance\ benefits|floorball\ allowance\ bene⁠fit|floorball\ allowance\ bene⁠fits|floorball﻿\ allowance\ benefit|floorball﻿\ allowance\ benefits|floorball\ allowance\ bene﻿fit|floorball\ allowance\ bene﻿fits|floorball\ allowance\ benefit\ \&\ perks|floorball\ allowance\ benefits\ \&\ perks|floorball\ allowance\ benefit\ \+\ perks|floorball\ allowance\ benefits\ \+\ perks|floorball\ allowance\ benefit\ \&\ benefits|floorball\ allowance\ benefits\ \&\ benefits|floorball\ allowance\ benefit\ \+\ benefits|floorball\ allowance\ benefits\ \+\ benefits|floorball\ allowance\ benefit\ \&\ extras|floorball\ allowance\ benefits\ \&\ extras|floorball\ allowance\ benefit\ \+\ extras|floorball\ allowance\ benefits\ \+\ extras|plus\ floorball\ allowance\ benefit|plus\ floorball\ allowance\ benefits|plus\ floorball\ allowance\ benefit\ program|plus\ floorball\ allowance\ benefits\ program|also\ floorball\ allowance\ benefit|also\ floorball\ allowance\ benefits|also\ floorball\ allowance\ benefit\ program|also\ floorball\ allowance\ benefits\ program|our\ floorball\ allowance\ benefit\ scheme|our\ floorball\ allowance\ benefits\ scheme|our\ floorball\ allowance\ benefit\ perk|our\ floorball\ allowance\ benefits\ perk|your\ floorball\ allowance\ benefits\ program|your\ floorball\ allowance\ benefits\ plan|your\ floorball\ allowance\ benefit\ package|your\ floorball\ allowance\ benefits\ package|your\ floorball\ allowance\ benefit\ scheme|your\ floorball\ allowance\ benefits\ scheme|your\ floorball\ allowance\ benefit\ perk|your\ floorball\ allowance\ benefits\ perk|the\ floorball\ allowance\ benefits\ program|the\ floorball\ allowance\ benefits\ scheme|the\ floorball\ allowance\ benefits\ perk|a\ floorball\ allowance\ benefits\ scheme|a\ floorball\ allowance\ benefits\ perk|free\ floorball\ allowance\ benefit\ package|free\ floorball\ allowance\ benefits\ package|free\ floorball\ allowance\ benefit\ scheme|free\ floorball\ allowance\ benefits\ scheme|free\ floorball\ allowance\ benefit\ perk|free\ floorball\ allowance\ benefits\ perk|staff\ floorball\ allowance\ benefits\ program|staff\ floorball\ allowance\ benefit\ plan|staff\ floorball\ allowance\ benefits\ plan|staff\ floorball\ allowance\ benefit\ package|staff\ floorball\ allowance\ benefits\ package|staff\ floorball\ allowance\ benefit\ scheme|staff\ floorball\ allowance\ benefits\ scheme|staff\ floorball\ allowance\ benefit\ perk|staff\ floorball\ allowance\ benefits\ perk|employee\ floorball\ allowance\ benefits\ plan|employee\ floorball\ allowance\ benefit\ package|employee\ floorball\ allowance\ benefits\ package|employee\ floorball\ allowance\ benefit\ scheme|employee\ floorball\ allowance\ benefits\ scheme|employee\ floorball\ allowance\ benefit\ perk|employee\ floorball\ allowance\ benefits\ perk|monthly\ floorball\ allowance\ benefit\ scheme|monthly\ floorball\ allowance\ benefits\ scheme|monthly\ floorball\ allowance\ benefit\ perk|monthly\ floorball\ allowance\ benefits\ perk|annual\ floorball\ allowance\ benefits\ program|annual\ floorball\ allowance\ benefits\ plan|annual\ floorball\ allowance\ benefits\ package|annual\ floorball\ allowance\ benefit\ scheme|annual\ floorball\ allowance\ benefits\ scheme|annual\ floorball\ allowance\ benefit\ perk|annual\ floorball\ allowance\ benefits\ perk|generous\ floorball\ allowance\ benefits\ plan|generous\ floorball\ allowance\ benefits\ package|generous\ floorball\ allowance\ benefit\ scheme|generous\ floorball\ allowance\ benefits\ scheme|generous\ floorball\ allowance\ benefit\ perk|generous\ floorball\ allowance\ benefits\ perk|paid\ floorball\ allowance\ benefit\ program|paid\ floorball\ allowance\ benefits\ program|paid\ floorball\ allowance\ benefit\ plan|paid\ floorball\ allowance\ benefits\ plan|paid\ floorball\ allowance\ benefit\ package|paid\ floorball\ allowance\ benefits\ package|paid\ floorball\ allowance\ benefit\ scheme|paid\ floorball\ allowance\ benefits\ scheme|paid\ floorball\ allowance\ benefit\ perk|paid\ floorball\ allowance\ benefits\ perk|includes\ floorball\ allowance\ benefit\ program|includes\ floorball\ allowance\ benefits\ program|includes\ floorball\ allowance\ benefit\ plan|includes\ floorball\ allowance\ benefits\ plan|includes\ floorball\ allowance\ benefit\ package|includes\ floorball\ allowance\ benefits\ package|includes\ floorball\ allowance\ benefit\ scheme|includes\ floorball\ allowance\ benefits\ scheme|includes\ floorball\ allowance\ benefit\ perk|includes\ floorball\ allowance\ benefits\ perk|with\ floorball\ allowance\ benefit\ program|with\ floorball\ allowance\ benefits\ program|with\ floorball\ allowance\ benefit\ plan|with\ floorball\ allowance\ benefits\ plan|with\ floorball\ allowance\ benefit\ package|with\ floorball\ allowance\ benefits\ package|with\ floorball\ allowance\ benefit\ scheme|with\ floorball\ allowance\ benefits\ scheme|with\ floorball\ allowance\ benefit\ perk|with\ floorball\ allowance\ benefits\ perk|floorball\ allowance\ benefit\ for\ fiances|floorball\ allowance\ benefits\ for\ fiances|floorball\ allowance\ benefit\ for\ fiancees|floorball\ allowance\ benefits\ for\ fiancees|floorball\ allowance\ benefit\ for\ roommates|floorball\ allowance\ benefits\ for\ roommates|floorball\ allowance\ benefit\ for\ housemates|floorball\ allowance\ benefits\ for\ housemates|floorball\ allowance\ benefit\ for\ neighbors|floorball\ allowance\ benefits\ for\ neighbors|floorball\ allowance\ benefit\ for\ neighbours|floorball\ allowance\ benefits\ for\ neighbours|floorball\ allowance\ benefit\ for\ guests|floorball\ allowance\ benefits\ for\ guests|floorball\ allowance\ benefit\ for\ visitors|floorball\ allowance\ benefits\ for\ visitors|floorball\ allowance\ benefit\ lounge|floorball\ allowance\ benefits\ lounge|floorball\ allowance\ benefit\ room|floorball\ allowance\ benefits\ room|floorball\ allowance\ benefit\ space|floorball\ allowance\ benefits\ space|floorball\ allowance\ benefit\ area|floorball\ allowance\ benefits\ area|floorball\ allowance\ benefit\ zone|floorball\ allowance\ benefits\ zone|floorball\ allowance\ benefit\ corner|floorball\ allowance\ benefits\ corner|floorball\ allowance\ benefit\ hub|floorball\ allowance\ benefits\ hub|floorball\ allowance\ benefit\ club|floorball\ allowance\ benefits\ club|floorball\ allowance\ benefit\ \$4000|floorball\ allowance\ benefits\ \$4000|floorball\ allowance\ benefit\ worth\ \$4000|floorball\ allowance\ benefits\ worth\ \$4000|floorball\ allowance\ benefit\ up\ to\ \$4000|floorball\ allowance\ benefits\ up\ to\ \$4000|floorball\ allowance\ benefit\ \$725|floorball\ allowance\ benefits\ \$725|floorball\ allowance\ benefit\ \$775|floorball\ allowance\ benefits\ \$775|floorball\ allowance\ benefit\ every\ fortnight|floorball\ allowance\ benefits\ every\ fortnight|floorball\ allowance\ benefit\ fortnightly|floorball\ allowance\ benefits\ fortnightly|floorball\ allowance\ benefit\ biweekly|floorball\ allowance\ benefits\ biweekly|floorball\ allowance\ benefit\ every\ two\ weeks|floorball\ allowance\ benefits\ every\ two\ weeks|floorball\ allowance\ benefit\ every\ two\ months|floorball\ allowance\ benefits\ every\ two\ months|floorball\ allowance\ benefit\~|floorball\ allowance\ benefits\~|floorball\ allowance\ benefit\*|floorball\ allowance\ benefits\*|floorball\ allowance\ benefit\ for\ landlords|floorball\ allowance\ benefits\ for\ landlords|floorball\ allowance\ benefit\ for\ landladies|floorball\ allowance\ benefits\ for\ landladies|floorball\ allowance\ benefit\ for\ tenants|floorball\ allowance\ benefits\ for\ tenants|floorball\ allowance\ benefit\ for\ renters|floorball\ allowance\ benefits\ for\ renters|floorball\ allowance\ benefit\ for\ homeowners|floorball\ allowance\ benefits\ for\ homeowners|floorball\ allowance\ benefit\ for\ residents|floorball\ allowance\ benefits\ for\ residents|floorball\ allowance\ benefit\ for\ occupants|floorball\ allowance\ benefits\ for\ occupants|floorball\ allowance\ benefit\ for\ dwellers|floorball\ allowance\ benefits\ for\ dwellers|floorball\ allowance\ benefit\ for\ lodgers|floorball\ allowance\ benefits\ for\ lodgers|floorball\ allowance\ benefit\ for\ boarders|floorball\ allowance\ benefits\ for\ boarders|floorball\ allowance\ benefit\ arena|floorball\ allowance\ benefits\ arena|floorball\ allowance\ benefit\ stadium|floorball\ allowance\ benefits\ stadium|floorball\ allowance\ benefit\ venue|floorball\ allowance\ benefits\ venue|floorball\ allowance\ benefit\ campus|floorball\ allowance\ benefits\ campus|floorball\ allowance\ benefit\ facility|floorball\ allowance\ benefits\ facility|floorball\ allowance\ benefit\ complex|floorball\ allowance\ benefits\ complex|floorball\ allowance\ benefit\ pavilion|floorball\ allowance\ benefits\ pavilion|floorball\ allowance\ benefit\ terrace|floorball\ allowance\ benefits\ terrace|floorball\ allowance\ benefit\ balcony|floorball\ allowance\ benefits\ balcony|floorball\ allowance\ benefit\ deck|floorball\ allowance\ benefits\ deck|floorball\ allowance\ benefit\ patio|floorball\ allowance\ benefits\ patio|floorball\ allowance\ benefit\ \$4500|floorball\ allowance\ benefits\ \$4500|floorball\ allowance\ benefit\ worth\ \$4500|floorball\ allowance\ benefits\ worth\ \$4500|floorball\ allowance\ benefit\ up\ to\ \$4500|floorball\ allowance\ benefits\ up\ to\ \$4500|floorball\ allowance\ benefit\ \$825|floorball\ allowance\ benefits\ \$825|floorball\ allowance\ benefit\ \$875|floorball\ allowance\ benefits\ \$875|floorball\ allowance\ benefit\ each\ quarter|floorball\ allowance\ benefits\ each\ quarter|floorball\ allowance\ benefit\ per\ quarter|floorball\ allowance\ benefits\ per\ quarter|floorball\ allowance\ benefit\ every\ semester|floorball\ allowance\ benefits\ every\ semester|floorball\ allowance\ benefit\ each\ semester|floorball\ allowance\ benefits\ each\ semester|floorball\ allowance\ benefit\ per\ semester|floorball\ allowance\ benefits\ per\ semester|floorball\ allowance\ benefit\ every\ trimester|floorball\ allowance\ benefits\ every\ trimester|floorball\ allowance\ benefit\^|floorball\ allowance\ benefits\^|floorball\ allowance\ benefit\#|floorball\ allowance\ benefits\#|floorball\ allowance\ benefit@|floorball\ allowance\ benefits@|•floorball\ allowance\ benefit|•floorball\ allowance\ benefits|\*\ floorball\ allowance\ benefit|\*\ floorball\ allowance\ benefits|>\ floorball\ allowance\ benefit|>\ floorball\ allowance\ benefits|—\ floorball\ allowance\ benefit|—\ floorball\ allowance\ benefits|–\ floorball\ allowance\ benefit|–\ floorball\ allowance\ benefits|enjoy\ floorball\ allowance\ benefit|enjoy\ floorball\ allowance\ benefits|enjoy\ floorball\ allowance\ benefit\ program|enjoy\ floorball\ allowance\ benefits\ program|get\ floorball\ allowance\ benefit|get\ floorball\ allowance\ benefits|get\ floorball\ allowance\ benefit\ program|get\ floorball\ allowance\ benefits\ program|receive\ floorball\ allowance\ benefit|receive\ floorball\ allowance\ benefits|receive\ floorball\ allowance\ benefit\ program|receive\ floorball\ allowance\ benefits\ program|offering\ floorball\ allowance\ benefit|offering\ floorball\ allowance\ benefits|offering\ floorball\ allowance\ benefit\ program|offering\ floorball\ allowance\ benefits\ program|providing\ floorball\ allowance\ benefit|providing\ floorball\ allowance\ benefits|providing\ floorball\ allowance\ benefit\ program|providing\ floorball\ allowance\ benefits\ program|featuring\ floorball\ allowance\ benefit|featuring\ floorball\ allowance\ benefits|featuring\ floorball\ allowance\ benefit\ program|featuring\ floorball\ allowance\ benefits\ program|floorball\ allowance\ benefit\ \&\ rewards|floorball\ allowance\ benefits\ \&\ rewards|floorball\ allowance\ benefit\ \+\ rewards|floorball\ allowance\ benefits\ \+\ rewards|floorball\ allowance\ benefit\ \&\ savings|floorball\ allowance\ benefits\ \&\ savings|floorball\ allowance\ benefit\ \+\ savings|floorball\ allowance\ benefits\ \+\ savings|floorball\ allowance\ benefit\ \&\ discounts|floorball\ allowance\ benefits\ \&\ discounts|floorball\ allowance\ benefit\ \+\ discounts|floorball\ allowance\ benefits\ \+\ discounts|‹floorball\ allowance\ benefit›|‹floorball\ allowance\ benefits›|„floorball\ allowance\ benefit“|„floorball\ allowance\ benefits“|〈floorball\ allowance\ benefit〉|〈floorball\ allowance\ benefits〉|​floorball\ allowance\ benefit|​floorball\ allowance\ benefits|floorball\ allowance\ benefit​|floorball\ allowance\ benefits​|⁠floorball\ allowance\ benefit|⁠floorball\ allowance\ benefits|floorball\ allowance\ benefit⁠|floorball\ allowance\ benefits⁠|﻿floorball\ allowance\ benefit|﻿floorball\ allowance\ benefits|floorball\ allowance\ benefit﻿|floorball\ allowance\ benefits﻿|great\ floorball\ allowance\ benefit|great\ floorball\ allowance\ benefits|great\ floorball\ allowance\ benefit\ program|discounted\ floorball\ allowance\ benefit|discounted\ floorball\ allowance\ benefits|discounted\ floorball\ allowance\ benefit\ program|employer\-paid\ floorball\ allowance\ benefit|employer\-paid\ floorball\ allowance\ benefits|employer\-paid\ floorball\ allowance\ benefit\ program|company\-paid\ floorball\ allowance\ benefit|company\-paid\ floorball\ allowance\ benefits|company\-paid\ floorball\ allowance\ benefit\ program|exclusive\ floorball\ allowance\ benefit|exclusive\ floorball\ allowance\ benefits|exclusive\ floorball\ allowance\ benefit\ program|premium\ floorball\ allowance\ benefit|premium\ floorball\ allowance\ benefits|premium\ floorball\ allowance\ benefit\ program|floorball\ allowance\ benefit\ after\ probation|floorball\ allowance\ benefits\ after\ probation|floorball\ allowance\ benefit\ for\ part\-time\ employees|floorball\ allowance\ benefits\ for\ part\-time\ employees|floorball\ allowance\ benefit\ for\ full\-time\ employees|floorball\ allowance\ benefits\ for\ full\-time\ employees|floorball\ allowance\ benefit\?\?|floorball\ allowance\ benefits\?\?|floorball\ allowance\ benefits!\?|floorball\ allowance\ benefit\ for\ customers|floorball\ allowance\ benefits\ for\ customers|floorball\ allowance\ benefit\ for\ clients|floorball\ allowance\ benefits\ for\ clients|floorball\ allowance\ benefits\ for\ members|floorball\ allowance\ benefit\ for\ subscribers|floorball\ allowance\ benefits\ for\ subscribers|floorball\ allowance\ benefit\ for\ patrons|floorball\ allowance\ benefits\ for\ patrons|floorball\ allowance\ benefit\ for\ shoppers|floorball\ allowance\ benefits\ for\ shoppers|floorball\ allowance\ benefit\ for\ buyers|floorball\ allowance\ benefits\ for\ buyers|floorball\ allowance\ benefit\ for\ users|floorball\ allowance\ benefits\ for\ users|floorball\ allowance\ benefit\ studio|floorball\ allowance\ benefits\ studio|floorball\ allowance\ benefit\ gymnasium|floorball\ allowance\ benefits\ gymnasium|floorball\ allowance\ benefit\ courtyard|floorball\ allowance\ benefits\ courtyard|floorball\ allowance\ benefit\ garden|floorball\ allowance\ benefits\ garden|floorball\ allowance\ benefit\ rooftop|floorball\ allowance\ benefits\ rooftop|floorball\ allowance\ benefit\ clubhouse|floorball\ allowance\ benefits\ clubhouse|floorball\ allowance\ benefit\ lodge|floorball\ allowance\ benefits\ lodge|floorball\ allowance\ benefit\ resort|floorball\ allowance\ benefits\ resort|floorball\ allowance\ benefit\ \$5000|floorball\ allowance\ benefits\ \$5000|floorball\ allowance\ benefit\ worth\ \$5000|floorball\ allowance\ benefits\ worth\ \$5000|floorball\ allowance\ benefit\ up\ to\ \$5000|floorball\ allowance\ benefits\ up\ to\ \$5000|floorball\ allowance\ benefit\ \$925|floorball\ allowance\ benefits\ \$925|floorball\ allowance\ benefit\ \$975|floorball\ allowance\ benefits\ \$975|floorball\ allowance\ benefit\ per\ annum|floorball\ allowance\ benefits\ per\ annum|floorball\ allowance\ benefit\ each\ trimester|floorball\ allowance\ benefits\ each\ trimester|floorball\ allowance\ benefit\ per\ trimester|floorball\ allowance\ benefits\ per\ trimester|floorball\ allowance\ benefit\ every\ academic\ year|floorball\ allowance\ benefits\ every\ academic\ year|floorball\ allowance\ benefit\ each\ academic\ year|floorball\ allowance\ benefits\ each\ academic\ year|claim\ floorball\ allowance\ benefit|claim\ floorball\ allowance\ benefits|redeem\ floorball\ allowance\ benefit|redeem\ floorball\ allowance\ benefits|unlock\ floorball\ allowance\ benefit|unlock\ floorball\ allowance\ benefits|access\ floorball\ allowance\ benefit|access\ floorball\ allowance\ benefits|explore\ floorball\ allowance\ benefit|explore\ floorball\ allowance\ benefits|discover\ floorball\ allowance\ benefit|discover\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ \&\ bonuses|floorball\ allowance\ benefits\ \&\ bonuses|floorball\ allowance\ benefit\ \+\ bonuses|floorball\ allowance\ benefits\ \+\ bonuses|floorball\ allowance\ benefit\ \&\ offers|floorball\ allowance\ benefits\ \&\ offers|floorball\ allowance\ benefit\ \+\ offers|floorball\ allowance\ benefits\ \+\ offers|floorball\ allowance\ benefit\ \&\ deals|floorball\ allowance\ benefits\ \&\ deals|floorball\ allowance\ benefit\ \+\ deals|floorball\ allowance\ benefits\ \+\ deals|《floorball\ allowance\ benefit》|《floorball\ allowance\ benefits》|「floorball\ allowance\ benefit」|「floorball\ allowance\ benefits」|【floorball\ allowance\ benefit】|【floorball\ allowance\ benefits】|floorball\ allowance\ benefit%|floorball\ allowance\ benefits%|amazing\ floorball\ allowance\ benefit|amazing\ floorball\ allowance\ benefits|amazing\ floorball\ allowance\ benefit\ program|wonderful\ floorball\ allowance\ benefit|wonderful\ floorball\ allowance\ benefits|wonderful\ floorball\ allowance\ benefit\ program|outstanding\ floorball\ allowance\ benefit|outstanding\ floorball\ allowance\ benefits|outstanding\ floorball\ allowance\ benefit\ program|exceptional\ floorball\ allowance\ benefit|exceptional\ floorball\ allowance\ benefits|exceptional\ floorball\ allowance\ benefit\ program|special\ floorball\ allowance\ benefit|special\ floorball\ allowance\ benefits|special\ floorball\ allowance\ benefit\ program|unique\ floorball\ allowance\ benefit|unique\ floorball\ allowance\ benefits|unique\ floorball\ allowance\ benefit\ program|\$200\ floorball\ allowance\ benefit|\$200\ floorball\ allowance\ benefits|\$500\ floorball\ allowance\ benefit|\$500\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ up\ to\ \$500|floorball\ allowance\ benefits\ up\ to\ \$500|floorball\ allowance\ benefit\ on\ fridays|floorball\ allowance\ benefits\ on\ fridays|floorball\ allowance\ benefit\ on\ weekends|floorball\ allowance\ benefits\ on\ weekends|floorball\ allowance\ benefit\ every\ friday|floorball\ allowance\ benefit\ each\ friday|floorball\ allowance\ benefit\ for\ athletes|floorball\ allowance\ benefits\ for\ athletes|floorball\ allowance\ benefit\ for\ players|floorball\ allowance\ benefits\ for\ players|floorball\ allowance\ benefit\ for\ coaches|floorball\ allowance\ benefits\ for\ coaches|floorball\ allowance\ benefit\ for\ referees|floorball\ allowance\ benefits\ for\ referees|floorball\ allowance\ benefit\ for\ spectators|floorball\ allowance\ benefits\ for\ spectators|floorball\ allowance\ benefit\ for\ fans|floorball\ allowance\ benefits\ for\ fans|floorball\ allowance\ benefit\ for\ supporters|floorball\ allowance\ benefits\ for\ supporters|floorball\ allowance\ benefit\ field|floorball\ allowance\ benefits\ field|floorball\ allowance\ benefit\ court|floorball\ allowance\ benefits\ court|floorball\ allowance\ benefit\ pitch|floorball\ allowance\ benefits\ pitch|floorball\ allowance\ benefit\ rink|floorball\ allowance\ benefits\ rink|floorball\ allowance\ benefit\ pool|floorball\ allowance\ benefits\ pool|floorball\ allowance\ benefit\ track|floorball\ allowance\ benefits\ track|floorball\ allowance\ benefit\ trail|floorball\ allowance\ benefits\ trail|floorball\ allowance\ benefit\ beach|floorball\ allowance\ benefits\ beach|floorball\ allowance\ benefit\ \$5500|floorball\ allowance\ benefits\ \$5500|floorball\ allowance\ benefit\ worth\ \$5500|floorball\ allowance\ benefits\ worth\ \$5500|floorball\ allowance\ benefit\ up\ to\ \$5500|floorball\ allowance\ benefits\ up\ to\ \$5500|floorball\ allowance\ benefit\ \$1025|floorball\ allowance\ benefits\ \$1025|floorball\ allowance\ benefit\ \$1075|floorball\ allowance\ benefits\ \$1075|floorball\ allowance\ benefit\ each\ season|floorball\ allowance\ benefits\ each\ season|floorball\ allowance\ benefit\ per\ season|floorball\ allowance\ benefits\ per\ season|floorball\ allowance\ benefit\ every\ term|floorball\ allowance\ benefits\ every\ term|floorball\ allowance\ benefit\ each\ term|floorball\ allowance\ benefits\ each\ term|floorball\ allowance\ benefit\ per\ term|floorball\ allowance\ benefits\ per\ term|join\ floorball\ allowance\ benefit|join\ floorball\ allowance\ benefits|try\ floorball\ allowance\ benefit|try\ floorball\ allowance\ benefits|book\ floorball\ allowance\ benefit|book\ floorball\ allowance\ benefits|reserve\ floorball\ allowance\ benefit|reserve\ floorball\ allowance\ benefits|schedule\ floorball\ allowance\ benefit|schedule\ floorball\ allowance\ benefits|attend\ floorball\ allowance\ benefit|attend\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ \&\ prizes|floorball\ allowance\ benefits\ \&\ prizes|floorball\ allowance\ benefit\ \+\ prizes|floorball\ allowance\ benefits\ \+\ prizes|floorball\ allowance\ benefit\ \&\ gifts|floorball\ allowance\ benefits\ \&\ gifts|floorball\ allowance\ benefit\ \+\ gifts|floorball\ allowance\ benefits\ \+\ gifts|floorball\ allowance\ benefit\ \&\ treats|floorball\ allowance\ benefits\ \&\ treats|floorball\ allowance\ benefit\ \+\ treats|floorball\ allowance\ benefits\ \+\ treats|〔floorball\ allowance\ benefit〕|〔floorball\ allowance\ benefits〕|『floorball\ allowance\ benefit』|『floorball\ allowance\ benefits』|floorball\ allowance\ benefit_|floorball\ allowance\ benefits_|floorball\ allowance\ benefit>|floorball\ allowance\ benefits>|our\ weekly\ floorball\ allowance\ benefit|our\ weekly\ floorball\ allowance\ benefits|our\ monthly\ floorball\ allowance\ benefit|our\ monthly\ floorball\ allowance\ benefits|floorball\ allowance\ benefits\ of\ \$75|weekly\ floorball\ allowance\ benefits\ package|floorball\ allowance\ benefit\ for\ casual\ staff|floorball\ allowance\ benefits\ for\ casual\ staff|floorball\ allowance\ benefit\ for\ agency\ staff|floorball\ allowance\ benefits\ for\ agency\ staff|floorball\ allowance\ benefit\ for\ associates|floorball\ allowance\ benefits\ for\ associates|floorball\ allowance\ benefit\ for\ consultants|floorball\ allowance\ benefits\ for\ consultants|floorball\ allowance\ benefit\ for\ bar\ staff|floorball\ allowance\ benefits\ for\ bar\ staff|floorball\ allowance\ benefit\ for\ leadership|floorball\ allowance\ benefits\ for\ leadership|floorball\ allowance\ benefit\ for\ supervisors|floorball\ allowance\ benefits\ for\ supervisors|floorball\ allowance\ benefit\ of\ 200\ dollars|floorball\ allowance\ benefits\ of\ 200\ dollars|floorball\ allowance\ benefit\ for\ employees\ only|floorball\ allowance\ benefits\ for\ employees\ only|floorball\ allowance\ benefit\ up\ to\ \$50|floorball\ allowance\ benefits\ up\ to\ \$50|floorball\ allowance\ benefit\ \$50|floorball\ allowance\ benefits\ \$50|floorball\ allowance\ benefit\ \-\ free|floorball\ allowance\ benefits\ \-\ free|floorball\ allowance\ benefit\ starting\ now|floorball\ allowance\ benefits\ starting\ now|unlimited\ floorball\ allowance\ benefit|unlimited\ floorball\ allowance\ benefits|unlimited\ floorball\ allowance\ benefit\ program|full\ floorball\ allowance\ benefit|full\ floorball\ allowance\ benefits|full\ floorball\ allowance\ benefit\ program|comprehensive\ floorball\ allowance\ benefit|comprehensive\ floorball\ allowance\ benefits|comprehensive\ floorball\ allowance\ benefit\ program|onsite\ floorball\ allowance\ benefit|onsite\ floorball\ allowance\ benefits|onsite\ floorball\ allowance\ benefit\ program|on\-site\ floorball\ allowance\ benefit|on\-site\ floorball\ allowance\ benefits|on\-site\ floorball\ allowance\ benefit\ program|floorball\ allowance\ benefit\ programme|floorball\ allowance\ benefits\ programme|floorball\ allowance\ benefit\ programmes|floorball\ allowance\ benefit\ \(annual\)|floorball\ allowance\ benefits\ \(annual\)|floorball\ allowance\ benefit\ covered|floorball\ allowance\ benefits\ covered|floorball\ allowance\ benefit\ upon\ joining|floorball\ allowance\ benefits\ upon\ joining|floorball\ allowance\ benefit\ on\ joining|floorball\ allowance\ benefit\ when\ you\ join|floorball\ allowance\ benefit\ program:|floorball\ allowance\ benefit\ program\?|floorball\ allowance\ benefits\ program:|\*\*floorball\ allowance\ benefit\ program\*\*|\*floorball\ allowance\ benefit\ program\*|floorball\ allowance\ benefit\ deals|floorball\ allowance\ benefit\ offers|floorball\ allowance\ benefits\ deals|floorball\ allowance\ benefits\ offers|floorball\ allowance\ benefit\ included\?|floorball\ allowance\ benefits\ included\?|floorball\ allowance\ benefit\ guaranteed|floorball\ allowance\ benefits\ guaranteed|floorball\ allowance\ benefit\ on\ us|floorball\ allowance\ benefits\ on\ us|floorball\ allowance\ benefit\ too|floorball\ allowance\ benefits\ too|floorball\ allowance\ benefit\ in\ pay|floorball\ allowance\ benefits\ in\ pay|floorball\ allowance\ benefit\ \(level\ 2\)|floorball\ allowance\ benefits\ \(level\ 2\)|floorball\ allowance\ benefit\ level\ 2|floorball\ allowance\ benefits\ level\ 2|floorball\ allowance\ benefit\ \(level\ 3\)|floorball\ allowance\ benefit\ level\ 3|floorball\ allowance\ benefit\ \(optional\)|floorball\ allowance\ benefits\ \(optional\)|floorball\ allowance\ benefit\ \(voluntary\)|floorball\ allowance\ benefits\ \(voluntary\)|floorball\ allowance\ benefit\ \(elective\)|floorball\ allowance\ benefits\ \(elective\)|floorball\ allowance\ benefit\ \(extra\)|floorball\ allowance\ benefits\ \(extra\)|floorball\ allowance\ benefit\ \(bonus\)|floorball\ allowance\ benefits\ \(bonus\)|floorball\ allowance\ benefit\ \(additional\)|floorball\ allowance\ benefits\ \(additional\)|floorball\ allowance\ benefit\ \(available\)|floorball\ allowance\ benefits\ \(available\)|floorball\ allowance\ benefit\ \(offered\)|floorball\ allowance\ benefits\ \(offered\)|floorball\ allowance\ benefit\ \(provided\)|floorball\ allowance\ benefits\ \(provided\)|floorball\ allowance\ benefit\ \(complimentary\)|floorball\ allowance\ benefits\ \(complimentary\)|floorball\ allowance\ benefit\ \(free\ of\ charge\)|floorball\ allowance\ benefits\ \(free\ of\ charge\)|floorball\ allowance\ benefit\ \(at\ no\ cost\)|floorball\ allowance\ benefits\ \(at\ no\ cost\)|floorball\ allowance\ benefit\ \(where\ applicable\)|floorball\ allowance\ benefits\ \(where\ applicable\)|floorball\ allowance\ benefit\ \(subject\ to\ availability\)|floorball\ allowance\ benefits\ \(subject\ to\ availability\)|floorball\ allowance\ benefit\ \(terms\ apply\)|floorball\ allowance\ benefits\ \(terms\ apply\)|floorball\ allowance\ benefit\ optional|floorball\ allowance\ benefits\ optional|optional\ floorball\ allowance\ benefit|optional\ floorball\ allowance\ benefits|floorball\ allowance\ optional\ benefit|floorball\ allowance\ optional\ benefits|floorball\ allowance\ benefit\ as\ an\ extra|floorball\ allowance\ benefits\ as\ an\ extra|floorball\ allowance\ benefit\ as\ a\ bonus|floorball\ allowance\ benefits\ as\ a\ bonus|floorball\ allowance\ benefit\ where\ applicable|floorball\ allowance\ benefits\ where\ applicable|floorball\ allowance\ benefit\ subject\ to\ availability|floorball\ allowance\ benefits\ subject\ to\ availability|floorball\ allowance\ benefit\ terms\ apply|floorball\ allowance\ benefits\ terms\ apply|floorball\ allowance\ benefit\ at\ no\ extra\ cost|floorball\ allowance\ benefits\ at\ no\ extra\ cost|floorball\ allowance\ benefit\ free\ of\ charge|floorball\ allowance\ benefits\ free\ of\ charge|floorball\ allowance\ benefit\ at\ no\ charge|floorball\ allowance\ benefits\ at\ no\ charge|floorball\ allowance\ benefit\ as\ part\ of\ compensation|floorball\ allowance\ benefits\ as\ part\ of\ compensation|floorball\ allowance\ benefit\ available\ now|floorball\ allowance\ benefits\ available\ now|floorball\ allowance\ benefit\ to\ employees|floorball\ allowance\ benefits\ to\ employees|floorball\ allowance\ benefit\ offering|floorball\ allowance\ benefits\ offering|floorball\ allowance\ benefit\ as\ well|floorball\ allowance\ benefits\ as\ well|floorball\ allowance\ benefit\ daily|floorball\ allowance\ benefits\ daily|floorball\ allowance\ benefit\ at\ work|floorball\ allowance\ benefits\ at\ work|floorball\ allowance\ benefit\ on\ site|floorball\ allowance\ benefits\ on\ site|floorball\ allowance\ benefit\ program\ at\ work|floorball\ allowance\ benefit\ program\ on\ site|floorball\ allowance\ benefit—included|floorball\ allowance\ benefits—included|floorball\ allowance\ benefit\ \&\ program|floorball\ allowance\ benefits\ \&\ program|floorball\ allowance\ benefit\ \(no\ cost\)|floorball\ allowance\ benefits\ \(no\ cost\)|floorball\ allowance\ benefit\ for\ the\ season|floorball\ allowance\ benefits\ for\ the\ season|floorball\ allowance\ benefit\ annual|floorball\ allowance\ benefits\ annual|eligible\ for\ floorball\ allowance\ benefit|eligible\ for\ floorball\ allowance\ benefits|floorball\ allowance\ benefit\ eligible|floorball\ allowance\ benefits\ eligible|free\ floorball\ allowance\ benefit\ \(optional\)|free\ floorball\ allowance\ benefits\ \(optional\)|floorball\ allowance\ benefit\ \(perk\)|floorball\ allowance\ benefits\ \(perk\)|floorball\ allowance\ benefit\ \(yearly\)|floorball\ allowance\ benefits\ \(yearly\)|floorball\ allowance\ benefit\ \(seasonal\)|floorball\ allowance\ benefits\ \(seasonal\)|floorball\ allowance\ benefit\ \(unlimited\)|floorball\ allowance\ benefits\ \(unlimited\)|floorball\ allowance\ benefit\ \(for\ all\)|floorball\ allowance\ benefits\ \(for\ all\)|floorball\ allowance\ benefit\ \(season\)|floorball\ allowance\ benefits\ \(season\)|floorball\ allowance\ benefit\ for\ cousin|floorball\ allowance\ benefits\ for\ cousin|floorball\ allowance\ benefit\ for\ son|floorball\ allowance\ benefits\ for\ son|floorball\ allowance\ benefit\ for\ daughter|floorball\ allowance\ benefits\ for\ daughter|floorball\ allowance\ benefit\ for\ brother|floorball\ allowance\ benefits\ for\ brother|floorball\ allowance\ benefit\ for\ sister|floorball\ allowance\ benefits\ for\ sister|floorball\ allowance\ benefit\ for\ husband|floorball\ allowance\ benefits\ for\ husband|floorball\ allowance\ benefit\ for\ wife|floorball\ allowance\ benefits\ for\ wife|floorball\ allowance\ benefit\ for\ niece|floorball\ allowance\ benefits\ for\ niece|floorball\ allowance\ benefit\ for\ nephew|floorball\ allowance\ benefits\ for\ nephew|floorball\ allowance\ benefit\ for\ uncle|floorball\ allowance\ benefits\ for\ uncle|floorball\ allowance\ benefit\ for\ aunt|floorball\ allowance\ benefits\ for\ aunt|floorball\ allowance\ benefit\ for\ grandchild|floorball\ allowance\ benefits\ for\ grandchild|floorball\ allowance\ benefit\ for\ sibling|floorball\ allowance\ benefits\ for\ sibling|floorball\ allowance\ benefit\ for\ parent|floorball\ allowance\ benefits\ for\ parent|floorball\ allowance\ benefit\ for\ mother|floorball\ allowance\ benefits\ for\ mother|floorball\ allowance\ benefit\ for\ father|floorball\ allowance\ benefits\ for\ father|floorball\ allowance\ benefit\ for\ child|floorball\ allowance\ benefits\ for\ child|floorball\ allowance\ benefit\ for\ spouse|floorball\ allowance\ benefits\ for\ spouse|floorball\ allowance\ benefit\ for\ partner|floorball\ allowance\ benefits\ for\ partner|floorball\ allowance\ benefit\ for\ dependent|floorball\ allowance\ benefits\ for\ dependent|floorball\ allowance\ benefit\ for\ retiree|floorball\ allowance\ benefits\ for\ retiree|floorball\ allowance\ benefit\ for\ veteran|floorball\ allowance\ benefits\ for\ veteran|floorball\ allowance\ benefit\ for\ senior|floorball\ allowance\ benefits\ for\ senior|floorball\ allowance\ benefit\ for\ grandparent|floorball\ allowance\ benefits\ for\ grandparent|floorball\ allowance\ benefit\ for\ toddler|floorball\ allowance\ benefits\ for\ toddler|floorball\ allowance\ benefit\ for\ infant|floorball\ allowance\ benefits\ for\ infant|floorball\ allowance\ benefit\ for\ baby|floorball\ allowance\ benefits\ for\ baby|floorball\ allowance\ benefit\ for\ teen|floorball\ allowance\ benefits\ for\ teen|floorball\ allowance\ benefit\ for\ teenager|floorball\ allowance\ benefits\ for\ teenager|floorball\ allowance\ benefit\ for\ adult|floorball\ allowance\ benefits\ for\ adult|floorball\ allowance\ benefit\ for\ woman|floorball\ allowance\ benefits\ for\ woman|floorball\ allowance\ benefit\ for\ man|floorball\ allowance\ benefits\ for\ man|floorball\ allowance\ benefit\ for\ girl|floorball\ allowance\ benefits\ for\ girl|floorball\ allowance\ benefit\ for\ boy|floorball\ allowance\ benefits\ for\ boy)[.!)]?$/.test(x));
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
