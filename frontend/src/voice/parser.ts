// Deterministic multilingual command parser: English, Tamil (script and Tanglish), Hindi (script and Hinglish).
// It maps an utterance to an allowlisted VoiceAction, or null when it is not a recognised command (the caller then
// asks the backend classifier and finally hands the text to the planner). It never invents facts; it only classifies.
// Coverage is the phrasings listed in the tests, not all of any language, and has not been validated with speakers.
import { action, type TourCameraAction, type VoiceAction } from './intents'

export interface ParseContext {
  screen: string | null
  navigationActive: boolean
  hasOptions: boolean
  pendingConfirmation: boolean
  tourActive: boolean
}

export const normalise = (s: string) =>
  s.toLowerCase().replace(/[.,!?;:"'`()[\]{}-]/g, ' ').replace(/\s+/g, ' ').trim()

const has = (t: string, ...words: string[]) => words.some((w) => t.includes(w))
const word = (t: string, ...words: string[]) => words.some((w) => new RegExp(`(^| )${w}( |$)`).test(t))

const NUMBER_WORDS: Record<string, number> = {
  one: 1, first: 1, '1st': 1, ek: 1, pehla: 1, pehle: 1, ondru: 1, onnu: 1, mudhal: 1, 'முதல்': 1, 'ஒன்று': 1, 'एक': 1, 'पहला': 1,
  two: 2, second: 2, '2nd': 2, dusra: 2, doosra: 2, dusre: 2, rendu: 2, irandu: 2, rendavathu: 2, 'இரண்டு': 2, 'இரண்டாவது': 2, 'दो': 2, 'दूसरा': 2,
  three: 3, third: 3, '3rd': 3, teen: 3, teesra: 3, moonu: 3, moondru: 3, 'மூன்று': 3, 'மூன்றாவது': 3, 'तीन': 3, 'तीसरा': 3,
  four: 4, fourth: 4, '4th': 4, chaar: 4, char: 4, chauthha: 4, nalu: 4, naalu: 4, naangu: 4, 'நான்கு': 4, 'நாலு': 4, 'चार': 4,
  five: 5, fifth: 5, '5th': 5, paanch: 5, anju: 5, ainthu: 5, 'ஐந்து': 5, 'पांच': 5, 'पाँच': 5,
  six: 6, sixth: 6, '6th': 6, chhe: 6, che: 6, aaru: 6, 'ஆறு': 6, 'छह': 6,
  seven: 7, saat: 7, ezhu: 7, 'ஏழு': 7, 'सात': 7,
  eight: 8, aath: 8, ettu: 8, 'எட்டு': 8, 'आठ': 8,
  nine: 9, nau: 9, onbadhu: 9, 'ஒன்பது': 9, 'नौ': 9,
  ten: 10, das: 10, pathu: 10, 'பத்து': 10, 'दस': 10,
  eleven: 11,
  twelve: 12,
}

/** The first number in the text, as digits or words ("platform four", "4", "நான்கு", "chaar"). */
export function numberIn(t: string): number | null {
  const digits = /\b(\d{1,2})(?:st|nd|rd|th)?\b/.exec(t)
  if (digits) return Number(digits[1])
  for (const w of t.split(' ')) if (w in NUMBER_WORDS && NUMBER_WORDS[w] > 0) return NUMBER_WORDS[w]
  return null
}

/** The number written next to a platform word ("platform four", "நடைமேடை நான்கு", "chaar number platform"), else null. */
export function platformNumber(t: string): number | null {
  const toks = t.split(' ')
  const at = toks.findIndex((w) => /^(platform|platfrom|plat|நடைமேடை|பிளாட்பாரம்|प्लेटफॉर्म|प्लेटफार्म|form)$/.test(w))
  if (at < 0) return null
  for (const i of [at + 1, at - 1, at + 2, at - 2]) {
    const w = toks[i]
    if (!w || w === 'number' || w === 'no' || w === 'nambar') continue
    const n = /^\d{1,2}$/.test(w) ? Number(w) : NUMBER_WORDS[w]
    if (n > 0) return n
  }
  return null
}

const TRAIN_NO = /\b(\d{5})\b/

const YES = ['yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'confirm', 'correct', 'go ahead', 'haan', 'han', 'ji haan', 'theek hai', 'sahi',
  'aam', 'aama', 'sari', 'seri', 'ஆம்', 'சரி', 'हाँ', 'हां', 'ठीक है']
const NO = ['no', 'nope', 'nah', 'cancel that', 'dont', "don't", 'do not', 'nahi', 'nahin', 'illai', 'illa', 'வேண்டாம்', 'இல்லை', 'नहीं', 'मत']

const NEXT = ['next', 'agla', 'agle', 'aage', 'adutha', 'next step', 'continue', 'அடுத்த', 'अगला', 'आगे']
const PREVIOUS = ['previous', 'prev', 'go back a step', 'back one', 'pichla', 'pichle', 'peeche', 'munthaiya', 'முந்தைய', 'पिछला']
const TOUR_VERBS = ['3d', 'three d', 'virtual tour', 'tour', 'சுற்றுப்பயணம்', 'टूर']

const FACILITIES: [string, string[]][] = [
  ['toilet', ['restroom', 'rest room', 'toilet', 'washroom', 'bathroom', 'loo', 'lavatory', 'shauchalay', 'kazhivarai', 'கழிவறை', 'शौचालय']],
  ['waiting_room', ['waiting room', 'waiting hall', 'waiting area', 'retiring room', 'pratiksha', 'kaathiruppu', 'காத்திருப்பு', 'प्रतीक्षालय']],
  ['exit', ['exit', 'way out', 'outside', 'bahar', 'veliye', 'velila', 'வெளியே', 'बाहर', 'nikas']],
  ['ticket_counter', ['ticket counter', 'booking counter', 'ticket window', 'reservation counter', 'ticket office']],
  ['information_desk', ['information desk', 'enquiry', 'inquiry', 'help desk', 'information counter']],
  ['shop', ['shop', 'store', 'food stall', 'canteen', 'restaurant', 'food court', 'cafe']],
]

function facilityIn(t: string): string | null {
  for (const [key, words] of FACILITIES) if (has(t, ...words)) return key
  return null
}

function tourCamera(t: string): TourCameraAction | null {
  if (has(t, 'turn left', 'look left', 'pan left', 'go left', 'left side', 'இடது', 'बाएं', 'baayein', 'bayen')) return 'left'
  if (has(t, 'turn right', 'look right', 'pan right', 'go right', 'right side', 'வலது', 'दाएं', 'daayein', 'dayen')) return 'right'
  if (has(t, 'move forward', 'go forward', 'walk forward', 'forward', 'aage badho', 'munnadi')) return 'forward'
  if (has(t, 'move back', 'go backward', 'step back', 'backward', 'peeche jao')) return 'back'
  if (has(t, 'zoom in', 'closer')) return 'zoom_in'
  if (has(t, 'zoom out', 'farther', 'further away')) return 'zoom_out'
  if (has(t, 'reset the view', 'reset view', 'reset the camera', 'reset camera', 'reset')) return 'reset'
  if (has(t, 'look around', 'rotate', 'spin', 'pan around')) return 'look_around'
  return null
}

/** A sentence that carries journey details ("from Agra to Jaipur tomorrow, two passengers"): it belongs to the planner,
 *  which extracts every field, even when it also says "cheapest" or contains a number. */
const PLANNING_DETAIL = /(^| )(from|to|tomorrow|today|tonight|morning|evening|night|passengers?|people|adults?|persons?|travel|travelling|going|reach|se|tak|ku|kal|jaana|jana|poganum)( |$)|\b(on|by) \d|\b\d{1,2}(st|nd|rd|th)? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/
const PICK_WORDS = ['select', 'choose', 'pick', 'take', 'book', 'go with', 'chuno', 'lo', 'edu', 'theru']
const ORDINAL_WORDS: Record<string, number> = {
  first: 1, '1st': 1, pehla: 1, pehle: 1, mudhal: 1, 'முதல்': 1, 'पहला': 1,
  second: 2, '2nd': 2, dusra: 2, doosra: 2, dusre: 2, rendavathu: 2, 'இரண்டாவது': 2, 'दूसरा': 2,
  third: 3, '3rd': 3, teesra: 3, 'மூன்றாவது': 3, 'तीसरा': 3,
  fourth: 4, '4th': 4, chauthha: 4,
  fifth: 5, '5th': 5,
}

/** Which option was meant: an ordinal ("the second"), "option 3" / "number 3", or a bare number in a short reply. */
function optionNumber(t: string, words: string[]): number | null {
  for (const w of words) if (w in ORDINAL_WORDS) return ORDINAL_WORDS[w]
  const labelled = /\b(?:option|number|no|train number) (\d{1,2}|one|two|three|four|five)\b/.exec(t)
  if (labelled) return numberIn(labelled[1])
  if (words.length <= 4) return numberIn(t)
  return null
}

function ordinalOrCriterion(t: string, text: string): VoiceAction | null {
  const words = t.split(' ')
  if (words.length > 9 || PLANNING_DETAIL.test(t)) return null
  if (has(t, 'cheapest', 'lowest fare', 'lowest cost', 'least expensive', 'sasta', 'kam kharcha', 'vilai kuraivu', 'மலிவான', 'सस्ता')) {
    return action('SELECT_OPTION', text, { criterion: 'cheapest' })
  }
  if (has(t, 'fastest', 'quickest', 'shortest', 'tez', 'vegama', 'வேகமான', 'सबसे तेज')) return action('SELECT_OPTION', text, { criterion: 'fastest' })
  if (/\b(earliest)\b/.test(t)) return action('SELECT_OPTION', text, { criterion: 'earliest' })
  if (/\b(latest)\b/.test(t)) return action('SELECT_OPTION', text, { criterion: 'latest' })
  if (has(t, 'platform', 'நடைமேடை', 'प्लेटफॉर्म')) return null
  const pick = word(t, ...PICK_WORDS) || has(t, 'தேர்வு', 'चुनो', 'चुनें')
  const n = optionNumber(t, words)
  // "Select the second train", "the second one", "option 3"; a bare number needs a pick verb or a very short reply.
  if (n !== null && (pick || words.length <= 3 || words.some((w) => w in ORDINAL_WORDS) || /\boption\b/.test(t))) {
    return action('SELECT_OPTION', text, { index: n })
  }
  return null
}

/** Parses one utterance. Returns null when it is not a recognised command. */
export function parseCommand(text: string, ctx: ParseContext): VoiceAction | null {
  const t = normalise(text)
  if (!t) return null

  // ---- Session and speech controls (always available, checked first) ----
  if (has(t, 'end the conversation', 'end conversation', 'end session', 'goodbye', 'good bye', 'bye bye', 'thats all', "that's all", 'stop listening',
    'band karo baat', 'alvida', 'poitu varen', 'போய் வருகிறேன்')) return action('END_SESSION', text)
  if (/^(stop|stop it|stop talking|stop speaking|be quiet|quiet|silence|shut up|enough|bas|bas karo|ruko|ruk jao|nillu|podhum|நிறுத்து|போதும்|रुको|बस|चुप)$/.test(t)
    || has(t, 'stop speaking', 'stop talking', 'stop reading')) return action('STOP_SPEAKING', text)
  if (/^(pause|hold on|wait|one moment|just a moment)$/.test(t)) return action('PAUSE', text)
  if (/^(resume|continue|carry on|start listening|go on|listen again)$/.test(t) && !ctx.navigationActive) return action('RESUME', text)
  if (has(t, 'speak slower', 'speak slowly', 'slower', 'slow down', 'dheere bolo', 'dheere', 'melle', 'மெதுவாக', 'धीरे')) return action('SLOWER', text)
  if (has(t, 'speak faster', 'speak quicker', 'faster speech', 'talk faster', 'jaldi bolo', 'vegama pesu')) return action('FASTER', text)
  if (has(t, 'repeat that instruction', 'repeat the instruction', 'repeat that step', 'repeat the step', 'instruction again')) {
    return action(ctx.navigationActive ? 'NAV_REPEAT' : 'REPEAT', text)
  }
  if (has(t, 'repeat', 'say that again', 'say it again', 'what did you say', 'come again', 'once more', 'phir se bolo', 'dobara', 'dubara',
    'meendum sollu', 'marupadi', 'மீண்டும்', 'फिर से', 'दोबारा')) return action('REPEAT', text)

  // ---- Yes / no (the executor decides whether anything is pending) ----
  if (ctx.pendingConfirmation) {
    if (YES.some((y) => t === y || t.startsWith(`${y} `))) return action('YES', text)
    if (NO.some((n) => t === n || t.startsWith(`${n} `))) return action('NO', text)
  }
  if (has(t, 'confirm this journey', 'confirm the journey', 'confirm this train', 'confirm my journey', 'confirm journey', 'confirm the train', 'confirm it')) {
    return action('CONFIRM_JOURNEY', text)
  }

  // ---- Virtual tour ----
  const tourWord = has(t, ...TOUR_VERBS)
  if (tourWord && has(t, 'exit', 'close', 'leave', 'quit', 'stop', 'end', 'bahar nikalo', 'வெளியேறு')) return action('TOUR_EXIT', text)
  if (tourWord && has(t, 'show', 'open', 'start', 'take me', 'dikhao', 'kholo', 'kaattu', 'காட்டு', 'दिखाओ', 'central')) return action('TOUR_OPEN', text)
  if (ctx.tourActive || ctx.screen === 'tour') {
    if (has(t, 'exit', 'close the tour', 'leave the tour')) return action('TOUR_EXIT', text)
    const cam = tourCamera(t)
    if (cam) return action('TOUR_CAMERA', text, { action: cam })
  }

  // ---- Station navigation ----
  if (has(t, 'avoid stairs', 'no stairs', 'without stairs', 'step free', 'stepfree', 'stair free', 'stairs avoid', 'stairs vendam', 'stairs venaam',
    'sidhiyan nahi', 'படிக்கட்டு வேண்டாம்', 'सीढ़ी नहीं', 'सीढ़ियां नहीं', 'avoid the stairs', 'avoid steps')) {
    return action('SET_ACCESSIBILITY', text, { avoid_stairs: true, wheelchair: false })
  }
  if (has(t, 'wheelchair', 'wheel chair', 'வீல்சேர்', 'व्हीलचेयर')) return action('SET_ACCESSIBILITY', text, { avoid_stairs: true, wheelchair: true })
  if (has(t, 'restart navigation', 'restart the navigation', 'start over', 'restart the route', 'restart directions', 'navigation dobara', 'meendum aarambi')) {
    return action('NAV_RESTART', text)
  }
  if (has(t, 'stop navigation', 'stop the navigation', 'end navigation', 'exit navigation', 'cancel navigation', 'navigation band', 'navigation nillu')) {
    return action('NAV_STOP', text)
  }
  const stepWord = has(t, 'step', 'instruction', 'direction', 'turn')
  if (NEXT.some((w) => word(t, w) || t.includes(w)) && (ctx.navigationActive || stepWord || ctx.screen === 'navigation')) return action('NAV_NEXT', text)
  if (PREVIOUS.some((w) => word(t, w) || t.includes(w)) && (ctx.navigationActive || stepWord || ctx.screen === 'navigation')) return action('NAV_PREVIOUS', text)
  if (ctx.navigationActive && /^(next|done|okay next|got it next|yes next)$/.test(t)) return action('NAV_NEXT', text)

  const navVerb = has(t, 'take me to', 'navigate to', 'navigate me', 'directions to', 'direction to', 'route to', 'how do i reach', 'how do i get to', 'how to reach',
    'how do i go to', 'where is', 'where are', 'show me the way', 'guide me', 'lead me', 'find the', 'find a', 'nearest', 'nearby', 'take me',
    'route sollu', 'ku route', 'ku vazhi', 'vazhi kaattu', 'vazhi sollu', 'kaise jaun', 'kaise pahunchu', 'rasta batao', 'raasta', 'ka route', 'tak le chalo',
    'வழி', 'रास्ता', 'ले चलो')
  const platformWord = has(t, 'platform', 'platfrom', 'plat form', 'நடைமேடை', 'பிளாட்பாரம்', 'प्लेटफॉर्म', 'प्लेटफार्म')
  const facility = facilityIn(t)
  const tourContext = tourWord
  const platNo = platformNumber(t)
  if (!tourContext) {
    if (platNo !== null) return action('NAVIGATE_TO', text, { destination: `platform ${platNo}` })
    if (navVerb && facility) return action('NAVIGATE_TO', text, { destination: facility })
    if (navVerb && platformWord) return action('NAVIGATE_TO', text, { destination: 'my_platform' }) // "how do I reach my platform"
  }

  // ---- Delay prediction ----
  if (has(t, 'delay', 'delayed', 'late', 'lateness', 'on time', 'ontime', 'running behind', 'kitni late', 'late hai', 'late ah', 'late aa', 'late a',
    'thaamadham', 'tamadam', 'தாமதம்', 'லேட்', 'देरी', 'लेट', 'dher', 'der se')) {
    const train = TRAIN_NO.exec(t)
    if (has(t, 'another train', 'alternative', 'other train', 'find me another', 'different train')) return action('NEW_JOURNEY', text, {})
    return action('CHECK_DELAY', text, { train_number: train ? train[1] : null, use_confirmed_journey: !train })
  }

  // ---- A route sentence ("trains from Agra to Jaipur") is journey planning, not a departure board ----
  if (/(^| )from .+ to /.test(t) || /(^| )to .+ from /.test(t)) return action('PLAN_JOURNEY', text)

  // ---- Live information ----
  if (has(t, 'refresh', 'reload', 'update the status', 'update status', 'check again', 'phir se check', 'dobara check')) return action('REFRESH', text)
  if (has(t, 'departure', 'departures', 'departing', 'trains from', 'trains leaving', 'live board', 'departure board', 'train board', 'prasthan')) {
    const m = /(?:from|at|for)\s+(.+)$/.exec(t)
    return action('SHOW_DEPARTURES', text, { station: m ? m[1].replace(/\b(station|junction)\b/g, '').trim() || null : null })
  }
  if (has(t, 'where is my train', 'where is the train', 'train status', 'running status', 'live status', 'train location', 'is my train cancelled',
    'is my train canceled', 'is the train cancelled', 'train cancelled', 'train canceled', 'what is the platform', 'which platform', 'platform number',
    'what platform', 'meri train kahan', 'train kahan hai', 'en train enga', 'train enga', 'எங்கே', 'ट्रेन कहाँ', 'ट्रेन कहां')) {
    return action('TRAIN_STATUS', text)
  }

  // ---- Screens and application control ----
  if (has(t, 'start a new journey', 'new journey', 'plan a new', 'start over journey', 'new trip', 'naya safar', 'pudhu payanam')) return action('NEW_JOURNEY', text)
  if (/^(go back|back|previous screen|close this screen|close this|close|dismiss)$/.test(t) || has(t, 'go back', 'previous screen', 'close this screen', 'peeche jao', 'pinnadi po')) {
    return action('GO_BACK', text)
  }
  const open = has(t, 'open', 'show', 'go to', 'take me to', 'switch to', 'dikhao', 'kholo', 'kaattu', 'காட்டு', 'दिखाओ', 'खोलो')
  if (open) {
    if (has(t, 'my journey', 'my trip', 'journey details', 'confirmed journey')) return action('OPEN_SCREEN', text, { screen: 'confirmation' })
    if (has(t, 'recommendation', 'options', 'trains list', 'results', 'the trains')) return action('OPEN_SCREEN', text, { screen: 'options' })
    if (has(t, 'home', 'dashboard', 'main screen', 'ghar')) return action('OPEN_SCREEN', text, { screen: 'home' })
    if (has(t, 'train status', 'live status', 'alerts', 'live trains')) return action('OPEN_SCREEN', text, { screen: 'alerts' })
    if (has(t, 'station navigation', 'navigation', 'station map', 'wayfinding')) return action('OPEN_SCREEN', text, { screen: 'navigation' })
    if (has(t, 'profile', 'settings')) return action('OPEN_SCREEN', text, { screen: 'profile' })
    if (has(t, 'my trips', 'saved trips', 'saved journeys')) return action('OPEN_SCREEN', text, { screen: 'trips' })
    if (has(t, 'help', 'emergency', 'assistance')) return action('OPEN_SCREEN', text, { screen: 'help' })
    if (has(t, 'ticketing', 'ticket help', 'ticket guidance')) return action('OPEN_SCREEN', text, { screen: 'ticketing' })
    if (has(t, 'goal planner', 'meeting planner')) return action('OPEN_SCREEN', text, { screen: 'goal' })
    if (has(t, 'planner', 'plan a journey', 'chat')) return action('OPEN_SCREEN', text, { screen: 'plan' })
  }
  if (/^(home|go home|open home)$/.test(t)) return action('OPEN_SCREEN', text, { screen: 'home' })

  // ---- Choosing a train (only meaningful with recommendations on hand) ----
  if (ctx.hasOptions) {
    const pick = ordinalOrCriterion(t, text)
    if (pick) return pick
  }
  if (/^(decline|reject|not this one|not this|choose another)$/.test(t)) return action('DECLINE', text)

  // ---- Goal planning ----
  if (ctx.screen === 'goal' && has(t, 'alternative', 'another option', 'other option', 'another recommendation', 'next best', 'something else')) return action('GOAL_PLAN', text)
  if (has(t, 'meeting', 'interview', 'appointment', 'exam', 'enough time before', 'reach by', 'be there by', 'safest option', 'safest train',
    'with enough buffer', 'sandhippu', 'meeting hai', 'meeting ku')) {
    return action('GOAL_PLAN', text)
  }

  // ---- Ticketing guidance (information only; never booking, payment, PNR or seats) ----
  if (has(t, 'refund', 'tatkal', 'cancel my ticket', 'cancel a ticket', 'cancel the ticket', 'ticket cancel', 'cancellation', 'irctc', 'how do i book', 'how to book',
    'reservation rules', 'concession', 'senior citizen', 'rac ', 'waiting list', 'chart prepar', 'ticket rules', 'tdr', 'ticket kaise', 'ticket cancel kaise',
    'ticket book panna', 'refund kaise', 'ரத்து', 'रद्द', 'टिकट')) {
    return action('TICKETING_QUESTION', text)
  }

  // ---- Journey planning cues; the planner's own extractor does the real parsing ----
  if (has(t, 'find me a train', 'find a train', 'i need to reach', 'i want to go', 'i want to travel', 'train from', 'trains to', 'train to', 'travel to',
    'reach chennai', 'going to', 'jaana hai', 'jana hai', 'jaana h', 'ticket chahiye', 'train chahiye', 'poganum', 'pogavendum', 'train venum', 'ku train',
    'something earlier', 'something later', 'earlier train', 'later train', 'change the destination', 'change destination', 'change the date', 'change origin',
    'cheapest suitable', 'with fewer changes', 'direct train')) {
    return action('PLAN_JOURNEY', text)
  }
  return null
}
