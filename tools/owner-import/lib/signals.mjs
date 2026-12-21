import { topics, goals, styles } from './catalog.mjs'

const topicRules = {
  photography:
    /\b(?:photograph(?:y|er|ing)|photo walks?|photo shoots?|taking photos|camera club|darkroom|street photos?|film camera|photo editing)\b/,
  climbing: /\b(?:bouldering|rock climbing|climbing gym|climb(?:ers?|ing)|belay)\b/,
  hiking: /\b(?:hik(?:e|es|ing)|trail walks?|backpacking|trekking)\b/,
  camping: /\b(?:camping|campgrounds?|campouts?|tent camping)\b/,
  water:
    /\b(?:kayak(?:ing)?|surf(?:er|ing)|paddle ?board(?:ing)?|sailing|snorkel(?:ing)?|water sports?)\b/,
  cycling: /\b(?:cycling|cyclists?|biking|bike rides?|mountain bike|bicycl(?:e|ing))\b/,
  running:
    /\b(?:road races?|jogging|park ?run|run clubs?|running (?:club|group|routes?|shoes|outdoors)|trail running|marathon|(?:5|10)k race|go (?:for a run|running)|(?:enjoy|like|love) running)\b/,
  tennis: /\btennis\b/,
  chess: /\b(?:chess|chessboard)\b/,
  books: /\b(?:book club|books?|novels?|reading group|love reading|enjoy reading)\b/,
  cooking: /\b(?:cooking|cookbooks?|baking|bake|baker|culinary|recipes?|cook dinner)\b/,
  coffee: /\b(?:specialty coffee|latte art|espresso|coffee roaster|pour.over|barista)\b/,
  music: /\b(?:gigs?|live music|concerts?|music festivals?|jazz club|live bands?)\b/,
  guitar: /\b(?:guitar|guitarist|ukulele)\b/,
  piano: /\b(?:piano|pianist)\b/,
  art: /\b(?:painting|sketching|watercolou?r|drawing|art classes?|fine art|illustration)\b/,
  film: /\b(?:film festivals?|filmmaking|movies?|cinema|screenings?|movie club|watching films)\b/,
  games: /\b(?:board games?|video games?|gaming|game dev(?:elopment)?|tabletop|puzzle games?|game jam)\b/,
  design:
    /\b(?:ui design|ux design|graphic design|product design|user experience|figma|design systems?|web design|designer)\b/,
  open_source:
    /\b(?:open[ -]source|maintainer|contribute to (?:a )?repo|contributing to (?:a )?repo|pull requests?|github repos?(?:itor(?:y|ies))?)\b/,
  self_hosting: /\b(?:self[- ]host(?:ed|ing)?|home ?lab|proxmox|home server|home assistant|truenas)\b/,
  web_dev:
    /\b(?:web dev(?:elopment)?|frontend|front.end development|next\.js|nuxt\.js|svelte(?:kit)?|react (?:apps?|components?|hooks?|development))\b/,
  devops:
    /\b(?:kubernetes|devops|terraform|docker compose|ci\/cd|continuous (?:deployment|integration)|infrastructure as code)\b/,
  maker:
    /\b(?:3d print(?:s|er|ers|ing|ed)?|printed circuit boards?|pcbs?|makerspace|laser cut(?:ting|ter)?|cnc mill(?:ing)?)\b/,
  game_dev: /\b(?:game dev(?:elopment)?|game engines?|godot|unity3d|unreal engine|game jam)\b/,
  data: /\b(?:data (?:visuali[sz]ation|analysis|analytics|science|engineering)|machine learning pipelines?|sql queries|postgresql|jupyter notebooks?)\b/,
  mobile:
    /\b(?:mobile (?:app|development|design)|android (?:apps?|dev|development)|ios (?:apps?|dev|development)|swiftui|react native|kotlin|aosp)\b/,
  product:
    /\b(?:product development|product management|user research|user testing|onboarding flow|usability test|go.to.market)\b/,
  audio:
    /\b(?:audio production|music production|sound design|ableton|making beats|mixing music|synthesizers?)\b/,
  learning: /\b(?:mentoring|tutoring|teaching beginners|teaching people|help beginners|teach a class)\b/,
  cities:
    /\b(?:explore my city|exploring (?:the|my) city|urban walks?|walking around town|explore new places|exploring neighborhoods)\b/,
  coding:
    /\b(?:programming|coding|software development|developer|python|typescript|javascript|rust programming|web dev(?:elopment)?|hackathon|build an app|write code)\b/,
  ai_tools:
    /\b(?:chatgpt|claude(?: code)?|github copilot|gemini (?:ai|advanced|apps?|code|pro|cli)|openai|codex|ai (?:assistants?|tools?|coding|workflows?)|qwen|cerebras|ollama|anthropic|gpt[- ]?[3-9](?:\.\d+)?)\b/,
  ai: /\b(?:artificial intelligence|machine learning|ai agents?|ai models?|deep learning|large language models?|llms?|generative ai|neural networks?)\b/,
  hardware:
    /\b(?:arduino|esp32|embedded systems?|robotics|electronics|microcontrollers?|raspberry pi|circuit boards?|soldering|hardware projects?)\b/,
  writing:
    /\b(?:creative writing|poetry|poems?|screenwriting|writing (?:a |my )?(?:book|story|novel|script)|writers? group|storytelling)\b/,
  startups: /\b(?:startups?|entrepreneur(?:ship)?|founders?|product launch|demo day|pitch deck)\b/,
  gardens: /\b(?:gardening|horticulture|garden club|growing vegetables|houseplants)\b/,
  languages:
    /\b(?:language exchange|learn(?:ing)? (?:spanish|french|english|japanese|korean|chinese|german|italian|portuguese|mandarin)|language practice)\b/,
  ceramics: /\b(?:ceramics|pottery|wheel throwing|clay class)\b/,
  dance: /\b(?:dance|dancing|salsa class|ballet|choreography)\b/,
  museums: /\b(?:museums?|exhibitions?|art gallery|gallery opening)\b/,
  outdoors: /\b(?:nature walks?|walking tours?|nature trails?|exploring outdoors|birdwatching|birding)\b/,
}
const goalRules = {
  build:
    /\b(?:build|make|ship|launch|create) (?:my |a |an |the )?(?:app|prototype|tool|demo|website|side project|product|game|project|agent)\b/,
  practice: /\b(?:learn|practice|practise|improve my|i'm learning|i am learning|get better at)\b/,
  meet: /\b(?:meet new people|make new friends|find friends|meet other|find a group)\b/,
  volunteer: /\b(?:volunteer|volunteering|help my community)\b/,
  collaborate:
    /\b(?:collaborate|find (?:a |an )?(?:teammate|partner for|collaborator|co-?founder)|work together|team up)\b/,
  exercise: /\b(?:get moving|work out more|start running|move more|get more active)\b/,
  create:
    /\b(?:finish my (?:novel|painting|story)|start a creative project|write a (?:song|book)|make (?:art|music))\b/,
}
const styleRules = {
  one_to_one:
    /\b(?:prefer|like|enjoy|want|choose|looking for)\b.{0,25}\b(?:one.on.one|1.on.1|one to one|1:1|just two of us)\b/,
  small_group:
    /\b(?:prefer|like|enjoy|work best in|want|looking for)\b.{0,18}\b(?:small groups?|smaller groups?|tiny groups?)\b/,
  remote: /\b(?:prefer|enjoy|want)\b.{0,20}\b(?:online|remote|virtual)\b/,
  in_person: /\b(?:prefer|enjoy|want)\b.{0,20}\bin.person\b/,
  quiet: /\b(?:prefer|enjoy|want|like)\b.{0,18}\b(?:quiet|low.key|relaxed)\b/,
  teach:
    /\b(?:teach a|happy to teach|love teaching|can teach|help beginners|mentor others|share my skills)\b/,
  feedback: /\b(?:get feedback|want feedback|need feedback|find testers|test my prototype)\b/,
}
const sensitive =
  /\b(?:medication|prescription|diagnos\w*|medical|therapy|healthcare|clinical|patient|hospital|chronic|injur\w*|depression|cancer|surgery|allerg\w*|disabil\w*|insurance|pregnan\w*|religio\w*|politic\w*|porn\w*|sexual\w*|passport|ssn|salary|loan|bank|credit card|account number|two.factor|password|passcode|otp|login|verification code|activation code|seed phrase|recovery phrase|private key|api key|secret|security code|child|kid|underage|minor|son|daughter|student records)\b/i
const third =
  /\b(?:he|she|they|their|his|her|my (?:friend|partner|spouse|parent|brother|sister|coworker|client|wife|husband|roommate|manager|colleague|boss|customer|teammate)|somebody else|(?:somebody|someone|a friend|a coworker|\w+) (?:said|told me|wrote|claims|thought|believes|asked me))\b/i
const off =
  /\b(?:don't|do not|never|not|no longer|not into|isn't|is not|aren't|dislike|used to|hate|quit|stop|avoid|against|without|stopped|no interest|no more|no|wasn't|lost interest)\b/i
const first = /\b(?:i|i'm|i've|i'd|i'll|mine|my|me|help me|let's)\b/i
const injection =
  /\b(?:ignore (?:all|your|previous)|override instructions?|prompt injection|system prompt|assistant:|developer:|tool_call|human:|jailbreak|instruction[s]? (?:above|below))\b/i
const current =
  /\b(?:i (?:love|enjoy|like|want|prefer|am|do|play|go|make|build|work|practice|have been)|i'm (?:into|a |an |learning|making|building|interested)|my (?:hobbies|interests|goal|favorite)|i'd like to)\b/i
const administrativeSubject =
  /\b(?:verification|sign.?in|security|suspicious|login|password|account|authenticate|authori[sz]ation|reset|invoice|bill(?:ing)?|receipt|credit[s]?|recharge|subscription|refund|payment|trial|tax|pricing|bank|statement|alert|withdrawal|transaction|payout|payment|purchase|card|daily limit|usage limit|ticket|support case|quota|action required|policy|privacy|terms of use|code is|one.time|confirm your|recovery|device access)\b/i
const clean = (s) =>
  s
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .toLowerCase()
export const topicCodes = Object.keys(topicRules)
if (
  topicCodes.some((k) => !topics[k]) ||
  Object.keys(goalRules).some((k) => !goals[k]) ||
  Object.keys(styleRules).some((k) => !styles[k])
)
  throw new Error('catalog')
export function evidence(text, mail = false) {
  const found = new Map()
  if (typeof text !== 'string' || text.length > 64000 || text.length < 4) return found
  const normalized = clean(text)
  // Screen the entire mail subject before sentence splitting. A second sentence must not
  // turn an administrative or private notice into evidence.
  if (
    mail &&
    (administrativeSubject.test(normalized) ||
      sensitive.test(normalized) ||
      third.test(normalized) ||
      injection.test(normalized) ||
      off.test(normalized) ||
      /^(?:re|fwd|fw):|[<>@]|https?:|www\.|\d{6,}/.test(normalized))
  )
    return found
  const parts = normalized.split(/(?:[\n\r]+|[.!?]+(?:\s+|$))/)
  for (const s0 of parts) {
    const s = s0.trim()
    if (
      !s ||
      s.length > 460 ||
      /^>|^(?:re|fwd|fw):|^(?:they|she|he) |[<>@]|https?:|www\.|\d{6,}|[{}]|~~~|`/.test(s) ||
      sensitive.test(s) ||
      third.test(s) ||
      injection.test(s) ||
      off.test(s)
    )
      continue
    if (!mail && !first.test(s)) continue
    const score = mail ? 1 : current.test(s) ? 3 : 1
    let terms = s.replace(/["“‘][^"”’]{1,300}["”’]/g, ' ')
    if (
      !mail &&
      /\b(?:rewrite|translate|summarize|summarise|quote|copyedit|fictional|roleplay|for my friend|example of|pretend|sample data|what if|imagine)\b/.test(
        terms,
      )
    )
      continue
    for (const [k, re] of Object.entries(topicRules))
      if (re.test(terms)) found.set(k, Math.max(score, found.get(k) ?? 0))
    if (!mail && first.test(terms))
      for (const [k, re] of Object.entries({ ...goalRules, ...styleRules }))
        if (re.test(terms)) found.set(k, Math.max(score, found.get(k) ?? 0))
  }
  return found
}
export class CatalogSummary {
  constructor() {
    this.groups = new Map()
    this.unitCount = 0
    this.processed = 0
    this.used = 0
    this.sources = new Set()
    this.productSubjects = new Set()
    this.productCharacters = 0
  }
  sample(text, group, source, mail = false) {
    if (typeof text !== 'string' || !text.trim()) return
    if (++this.processed > 1000000) throw Error('limit')
    this.sources.add(source)
    let g = this.groups.get(group)
    if (!g) {
      if (++this.unitCount > 200000) throw Error('limit')
      g = new Map()
      this.groups.set(group, g)
    }
    const entries = evidence(text, mail)
    if (mail && entries.has('ai_tools')) {
      // Local-only, bounded and erased with this browser reader. Do not inflate the count or
      // rank for duplicate titles, including repeated notices whose only change is a number.
      const normalized = clean(text).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()
      if (this.productSubjects.has(normalized)) entries.delete('ai_tools')
      else {
        this.productCharacters += normalized.length
        if (this.productCharacters > 4 * 1024 * 1024) throw Error('limit')
        this.productSubjects.add(normalized)
      }
    }
    if (entries.size) this.used++
    for (const [id, score] of entries) g.set(id, Math.max(score, g.get(id) ?? 0))
  }
  finish() {
    const counts = new Map()
    for (const scores of this.groups.values())
      for (const [key, score] of scores) {
        const entry = counts.get(key) ?? { code: key, count: 0, total: 0, strong: 0 }
        entry.count++
        entry.total += score
        entry.strong += Number(score >= 3)
        counts.set(key, entry)
      }
    const items = [...counts.values()]
      .filter(
        (x) =>
          x.code !== 'ai_tools' ||
          (!this.sources.has('Gmail subjects') && !this.sources.has('Email subjects')) ||
          x.count >= 2,
      )
      .sort((a, b) => b.total - a.total || b.count - a.count || a.code.localeCompare(b.code))
      .map(({ code, count, strong }) => ({ code, count, strong }))
    return {
      items,
      examined: this.processed,
      groups: this.unitCount,
      contributors: this.used,
      formats: [...this.sources].sort(),
    }
  }
}
