// What the voice assistant says. Short on purpose: it is used in crowded stations, and the detail is on screen.
// Spoken replies exist in English and Tamil (the app's two languages). Hindi and Hinglish commands are understood but
// are answered in English. The Tamil text has not been reviewed by a native speaker.
import type { Language } from '../api/types'

type Vars = Record<string, string | number>
const f = (t: string, v: Vars = {}) => t.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ''))

const EN = {
  opening: 'Opening {screen}.',
  openFailed: 'I could not open {screen}.',
  screen: { home: 'home', plan: 'the journey planner', options: 'your recommendations', navigation: 'station navigation', details: 'journey details', help: 'help',
    confirmation: 'your journey', trips: 'my trips', alerts: 'live trains and delay', profile: 'your profile', goal: 'the goal planner', ticketing: 'ticket help', tour: 'the station tour' } as Record<string, string>,
  noJourney: 'You have not confirmed a journey yet.',
  askTrain: 'Which train number should I check?',
  askPlatform: 'Which platform number?',
  didntCatch: 'Sorry, I did not catch that. Please try again.',
  nothingToConfirm: 'There is nothing to confirm yet. Pick a train first.',
  notConfirming: 'Okay, I will not confirm it. Tell me which train you prefer.',
  noOptions: 'There are no recommendations yet. Tell me where and when you want to travel.',
  noSuchOption: 'I only have {n} recommendations. Which one do you want?',
  selected: 'Selected {train}, departing {time}, {fare}. Shall I confirm this journey? Say yes to confirm.',
  fare: 'fare {amount} rupees per passenger',
  fareUnknown: 'fare to be checked on IRCTC',
  confirmed: 'Journey confirmed: {train} from {from} to {to}, departing {time}. I cannot book tickets. Please book on the official IRCTC channels.',
  foundOptions: 'I found {n} options. Top choice: {train}, departing {time}, arriving {arrival}. {reason} Say select the second, or ask for the cheapest.',
  noFeasible: 'I could not find a suitable train. {message}',
  reassessAsk: 'Your train has a high delay risk. Shall I check for alternatives? Say yes to check.',
  reassessDone: 'I have updated your options. Please review them. Nothing changes until you confirm.',
  planFailed: 'I could not reach the planner. {message}',
  voiceOff: 'Voice stopped. Tap the microphone to start again.',
  paused: 'Paused. Say resume or tap the microphone.',
  resumed: 'Listening.',
  slower: 'Speaking slower.',
  faster: 'Speaking faster.',
  nothingToRepeat: 'There is nothing to repeat yet.',
  newJourney: 'Starting a new journey. Where do you want to go?',
  back: 'Going back.',
  tourOpen: 'Opening the 3D tour of {station}.',
  tourUnavailable: 'The 3D tour is not available right now.',
  tourNeeds: 'Open the virtual tour first, then I can move the camera.',
  notSupported: 'I cannot do that yet.',
  micDenied: 'Microphone access was blocked. Allow the microphone in the browser, or type instead.',
  micUnsupported: 'This browser cannot listen. You can type instead.',
  micFailed: 'The microphone stopped working. Tap it to try again.',
  noVoice: 'No {lang} voice is installed on this device, so I will show the answer instead of speaking it.',
  llmDown: 'I could not use the smart language service, so I only understood the basic commands.',
  networkDown: 'I cannot reach the server. Check your connection and try again.',
  goalNeeds: 'I need a little more detail for the goal planner. {question}',
  sttFailed: 'Sorry, I could not process that. Please say it again.',
  sttSwitched: 'Speech recognition on the server is not working, so I switched to your browser. Please say that again.',
  sttNone: 'Speech recognition is not available right now. You can type instead.',
  planBrief: 'Your recommended plan: {train}, from {from} at {time}, reaching {to} at {arrival}, {duration}. {fare}. Say select the first to choose it, or ask for the cheapest.',
  searching: 'Searching trains now.',
  needMore: 'Before I search, I need a little more. {question}',
} as const

const TA: Record<keyof typeof EN, unknown> = {
  opening: '{screen} திறக்கிறேன்.',
  openFailed: '{screen} திறக்க முடியவில்லை.',
  screen: { home: 'முகப்பு', plan: 'பயண திட்டமிடல்', options: 'பரிந்துரைகள்', navigation: 'நிலைய வழிகாட்டி', details: 'பயண விவரங்கள்', help: 'உதவி',
    confirmation: 'உங்கள் பயணம்', trips: 'என் பயணங்கள்', alerts: 'நேரடி ரயில்கள் மற்றும் தாமதம்', profile: 'சுயவிவரம்', goal: 'இலக்கு திட்டமிடல்', ticketing: 'டிக்கெட் உதவி', tour: 'நிலைய சுற்றுப்பயணம்' },
  noJourney: 'நீங்கள் இன்னும் பயணத்தை உறுதி செய்யவில்லை.',
  askTrain: 'எந்த ரயில் எண்ணைச் சரிபார்க்க வேண்டும்?',
  askPlatform: 'எந்த நடைமேடை எண்?',
  didntCatch: 'மன்னிக்கவும், புரியவில்லை. மீண்டும் சொல்லுங்கள்.',
  nothingToConfirm: 'உறுதி செய்ய எதுவும் இல்லை. முதலில் ஒரு ரயிலைத் தேர்ந்தெடுங்கள்.',
  notConfirming: 'சரி, உறுதி செய்யவில்லை. எந்த ரயில் வேண்டும் என்று சொல்லுங்கள்.',
  noOptions: 'இன்னும் பரிந்துரைகள் இல்லை. எங்கே, எப்போது பயணம் செய்ய வேண்டும் என்று சொல்லுங்கள்.',
  noSuchOption: 'என்னிடம் {n} பரிந்துரைகள் மட்டுமே உள்ளன. எது வேண்டும்?',
  selected: '{train} தேர்ந்தெடுக்கப்பட்டது, புறப்பாடு {time}, {fare}. இந்தப் பயணத்தை உறுதி செய்யலாமா? உறுதி செய்ய ஆம் என்று சொல்லுங்கள்.',
  fare: 'கட்டணம் ஒரு பயணிக்கு {amount} ரூபாய்',
  fareUnknown: 'கட்டணத்தை IRCTC-யில் பாருங்கள்',
  confirmed: 'பயணம் உறுதியானது: {train}, {from} முதல் {to} வரை, புறப்பாடு {time}. என்னால் டிக்கெட் பதிவு செய்ய முடியாது. அதிகாரப்பூர்வ IRCTC வழியில் பதிவு செய்யுங்கள்.',
  foundOptions: '{n} வழிகள் கிடைத்தன. சிறந்தது: {train}, புறப்பாடு {time}, வருகை {arrival}. {reason} இரண்டாவதைத் தேர்ந்தெடு என்று சொல்லுங்கள்.',
  noFeasible: 'பொருத்தமான ரயில் கிடைக்கவில்லை. {message}',
  reassessAsk: 'உங்கள் ரயிலுக்கு அதிக தாமத அபாயம் உள்ளது. மாற்று வழிகளைப் பார்க்கலாமா? பார்க்க ஆம் என்று சொல்லுங்கள்.',
  reassessDone: 'வழிகளைப் புதுப்பித்துள்ளேன். பார்வையிடுங்கள். நீங்கள் உறுதி செய்யும் வரை எதுவும் மாறாது.',
  planFailed: 'திட்டமிடலைத் தொடர்பு கொள்ள முடியவில்லை. {message}',
  voiceOff: 'குரல் நிறுத்தப்பட்டது. மீண்டும் தொடங்க மைக்கைத் தட்டுங்கள்.',
  paused: 'இடைநிறுத்தப்பட்டது. தொடர என்று சொல்லுங்கள் அல்லது மைக்கைத் தட்டுங்கள்.',
  resumed: 'கேட்கிறேன்.',
  slower: 'மெதுவாகப் பேசுகிறேன்.',
  faster: 'வேகமாகப் பேசுகிறேன்.',
  nothingToRepeat: 'மீண்டும் சொல்ல எதுவும் இல்லை.',
  newJourney: 'புதிய பயணம் தொடங்குகிறேன். எங்கே செல்ல வேண்டும்?',
  back: 'பின்னால் செல்கிறேன்.',
  tourOpen: '{station} 3D சுற்றுப்பயணத்தைத் திறக்கிறேன்.',
  tourUnavailable: '3D சுற்றுப்பயணம் இப்போது கிடைக்கவில்லை.',
  tourNeeds: 'முதலில் மெய்நிகர் சுற்றுப்பயணத்தைத் திறக்கவும்.',
  notSupported: 'இதை இன்னும் என்னால் செய்ய முடியாது.',
  micDenied: 'மைக்ரோஃபோன் அனுமதி தடுக்கப்பட்டது. உலாவியில் அனுமதியுங்கள் அல்லது தட்டச்சு செய்யுங்கள்.',
  micUnsupported: 'இந்த உலாவியால் கேட்க முடியாது. தட்டச்சு செய்யலாம்.',
  micFailed: 'மைக்ரோஃபோன் நின்றுவிட்டது. மீண்டும் முயல தட்டுங்கள்.',
  noVoice: 'இந்தச் சாதனத்தில் {lang} குரல் இல்லை, எனவே பதிலைப் பேசாமல் காட்டுகிறேன்.',
  llmDown: 'மொழி சேவையைப் பயன்படுத்த முடியவில்லை, அடிப்படை கட்டளைகளை மட்டுமே புரிந்துகொண்டேன்.',
  networkDown: 'சேவையகத்தைத் தொடர்பு கொள்ள முடியவில்லை. இணைப்பைச் சரிபார்க்கவும்.',
  goalNeeds: 'இலக்கு திட்டமிடலுக்கு இன்னும் சில விவரங்கள் தேவை. {question}',
  sttFailed: 'மன்னிக்கவும், அதைச் செயல்படுத்த முடியவில்லை. மீண்டும் சொல்லுங்கள்.',
  sttSwitched: 'சேவையகக் குரல் அறிதல் வேலை செய்யவில்லை, எனவே உலாவிக்கு மாறினேன். மீண்டும் சொல்லுங்கள்.',
  sttNone: 'குரல் அறிதல் இப்போது கிடைக்கவில்லை. தட்டச்சு செய்யலாம்.',
  planBrief: 'பரிந்துரைக்கப்பட்ட பயணம்: {train}, {from} இலிருந்து {time} மணிக்கு, {to} {arrival} மணிக்கு, {duration}. {fare}. தேர்ந்தெடுக்க முதலாவதைத் தேர்ந்தெடு என்று சொல்லுங்கள்.',
  searching: 'ரயில்களைத் தேடுகிறேன்.',
  needMore: 'தேடுவதற்கு முன் இன்னும் கொஞ்சம் தேவை. {question}',
}

export type VoiceKey = Exclude<keyof typeof EN, 'screen'>

export function say(lang: Language, key: VoiceKey, vars?: Vars): string {
  const table = (lang === 'ta' ? TA : EN) as Record<string, unknown>
  const text = table[key]
  return f(typeof text === 'string' ? text : (EN[key] as string), vars)
}

export function screenName(lang: Language, screen: string): string {
  const names = (lang === 'ta' ? TA.screen : EN.screen) as Record<string, string>
  return names[screen] ?? screen
}

/** Speech locale for a UI language. */
export const speechLocale = (lang: Language) => (lang === 'ta' ? 'ta-IN' : 'en-IN')
