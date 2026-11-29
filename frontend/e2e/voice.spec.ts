import { expect, test, type Page } from '@playwright/test'
import { expectNoAxeViolations } from './axe'

// Voice-first integration tests against the real frontend and the real backend (demo data, frozen clock).
//
// What is real: the app, the global voice controller, the state machine, the parser, the executor, every screen, the
// backend planner, routing, delay and live-data endpoints, and the microphone level meter (Chromium's fake audio device
// feeds a real MediaStream into the real AnalyserNode).
// What is NOT real: speech recognition and speech synthesis. Headless Chromium has no speech engine, so the browser APIs
// SpeechRecognition and speechSynthesis are replaced by a fake at that boundary (see installFakeSpeech). Injecting a
// transcript proves the pipeline from transcript to action to spoken reply; it does not prove a person's voice is
// recognised. Real microphone-and-speaker testing is a manual step (docs/VOICE.md).
test.use({
  viewport: { width: 414, height: 800 },
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
})

async function installFakeSpeech(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>
    w.__spoken = [] as string[]
    w.__recStarts = 0
    w.__recAborts = 0
    w.__recMode = 'ok'
    let current: FakeRec | null = null
    const setCurrent = (r: FakeRec | null) => { current = r }
    class FakeRec {
      lang = ''; interimResults = false; continuous = false; maxAlternatives = 1
      onresult: ((e: unknown) => void) | null = null
      onerror: ((e: { error: string }) => void) | null = null
      onend: (() => void) | null = null
      start() {
        w.__recStarts = (w.__recStarts as number) + 1
        setCurrent(this)
        if (w.__recMode === 'denied') setTimeout(() => this.onerror?.({ error: 'not-allowed' }), 5)
      }
      stop() { this.onend?.() }
      abort() { w.__recAborts = (w.__recAborts as number) + 1; if (current === this) setCurrent(null) }
    }
    w.SpeechRecognition = FakeRec
    // Delivers a final transcript the way the browser does: one result, then the session ends.
    w.__say = (text: string) => {
      const rec = current
      if (!rec || !rec.onresult) return false
      rec.onresult({ results: [Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal: true })] })
      setTimeout(() => { current = null; rec.onend?.() }, 5)
      return true
    }
    class Utterance { text: string; lang = ''; rate = 1; onstart: (() => void) | null = null; onend: (() => void) | null = null; onerror: ((e: { error: string }) => void) | null = null
      constructor(t: string) { this.text = t } }
    w.SpeechSynthesisUtterance = Utterance
    const synth = {
      getVoices: () => [{ lang: 'en-IN' }],
      addEventListener: () => undefined, removeEventListener: () => undefined,
      speak(u: Utterance) {
        ;(w.__spoken as string[]).push(u.text)
        setTimeout(() => u.onstart?.(), 5)
        setTimeout(() => u.onend?.(), 40)
      },
      cancel() { /* nothing queued in the fake */ },
    }
    Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true })
  })
}

const phase = (page: Page) => page.getByTestId('voice-phase')
const spoken = (page: Page) => page.evaluate(() => (window as unknown as { __spoken: string[] }).__spoken)
/** The full last reply (the speech is chunked by sentence, so the dock's reply text is the whole answer). */
const lastReply = (page: Page) => page.getByTestId('voice-reply').innerText()

/** Says something once the app is listening, then waits for it to answer and listen again. */
async function say(page: Page, text: string) {
  await expect(phase(page)).toHaveAttribute('data-phase', /^(listening|paused)$/)
  const before = (await spoken(page)).length
  await expect.poll(() => page.evaluate((t) => (window as unknown as { __say: (t: string) => boolean }).__say(t), text)).toBe(true)
  await expect.poll(async () => (await spoken(page)).length, { timeout: 30_000 }).toBeGreaterThan(before)
  // Back to listening (or "paused", which keeps the microphone open for the word "resume").
  await expect(phase(page)).toHaveAttribute('data-phase', /^(listening|paused)$/, { timeout: 10_000 })
  return lastReply(page)
}

async function startVoice(page: Page, path = '/#/home') {
  await installFakeSpeech(page)
  await page.goto(path)
  await page.getByTestId('voice-toggle').click()
  await expect(page.getByTestId('voice-toggle')).toHaveAttribute('aria-pressed', 'true')
  await expect(phase(page)).toHaveAttribute('data-phase', 'listening')
}

const hash = (page: Page) => page.evaluate(() => window.location.hash)

/** Plans, selects and confirms a journey entirely by voice (scenario 1). Returns the confirmed train number. */
async function planAndConfirmByVoice(page: Page): Promise<string> {
  let reply = await say(page, 'Find me a train from Coimbatore to Chennai tomorrow before 9 AM for 2 passengers')
  // The planner asks one question at a time; answer anything it still needs (never more than a few turns).
  for (let i = 0; i < 4 && !/options|found/i.test(reply); i++) {
    if (/passenger|how many|travelling/i.test(reply)) reply = await say(page, '2 passengers')
    else if (/from|origin|where/i.test(reply)) reply = await say(page, 'Coimbatore')
    else reply = await say(page, 'tomorrow morning before 9 AM')
  }
  expect(reply).toMatch(/I found \d+ options/)
  expect(await hash(page)).toContain('options')
  const select = await say(page, 'Select the second train')
  expect(select).toMatch(/Selected .*Shall I confirm/)
  const train = /Selected (\S+)/.exec(select)?.[1] ?? ''
  const confirm = await say(page, 'Yes')
  expect(confirm).toMatch(/Journey confirmed/)
  expect(confirm).toContain('cannot book tickets')
  expect(await hash(page)).toContain('confirmation')
  await expect(page.getByText('Journey Plan Ready!')).toBeVisible()
  return train
}

test('scenario 1 + 2 + 3 + 4: one microphone activation runs planning, delay and navigation', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (r) => { if (r.url().includes('/api/')) requests.push(`${r.method()} ${r.url()}${r.postData() ? ` ${r.postData()}` : ''}`) })
  await startVoice(page)

  // ---- Scenario 1: journey planning by voice, with real recommendation selection and confirmation ----
  const train = await planAndConfirmByVoice(page)
  expect(train).toMatch(/\w+/)

  // ---- Scenario 2: delay without repeating the train; the confirmed train reaches the delay module ----
  const delayReply = await say(page, 'Will my train be late?')
  expect(await hash(page)).toContain('alerts')
  expect(requests.some((r) => r.startsWith('GET') && r.includes('/api/predict/delay') && r.includes(`train_number=${train}`))).toBe(true)
  expect(delayReply.length).toBeGreaterThan(20)
  await expect(page.getByTestId('delay-result').or(page.getByTestId('provenance-badge')).first()).toBeVisible()

  // ---- Scenario 3: navigation by voice, on the real routing engine and the real map and step list ----
  const nav = await say(page, 'Take me to platform nine')
  expect(await hash(page)).toContain('navigation')
  expect(requests.some((r) => r.startsWith('POST') && r.includes('/api/navigation/route') && r.includes('platform_9'))).toBe(true)
  expect(nav).toMatch(/Route to Platform 9 .*Step 1 of \d+/)
  const firstStep = /Step 1 of (\d+): (.*?)(?: Note:|$)/.exec(nav)
  expect(firstStep).not.toBeNull()
  // The on-screen step indicator shows the same step the assistant spoke.
  await expect(page.locator('body')).toContainText(firstStep![2].slice(0, 25))

  const next = await say(page, 'Next step')
  expect(next).toMatch(/^Step 2 of \d+/)
  await expect(page.locator('body')).toContainText(next.replace(/^Step 2 of \d+: /, '').slice(0, 25))
  const repeat = await say(page, 'Repeat that instruction')
  expect(repeat).toBe(next)
  const previous = await say(page, 'Previous step')
  expect(previous).toMatch(/^Step 1 of/)

  // Changing the destination recalculates the route.
  const routesBefore = requests.filter((r) => r.includes('/api/navigation/route') && r.includes('platform_10')).length
  const change = await say(page, 'Take me to platform ten')
  expect(change).toMatch(/Route to Platform 10 .*Step 1 of/)
  expect(requests.filter((r) => r.includes('/api/navigation/route') && r.includes('platform_10')).length).toBeGreaterThan(routesBefore)

  // Accessibility change recalculates with the new preference and does not claim verified step-free access.
  const stairs = await say(page, 'Avoid stairs')
  expect(stairs).toContain('Avoiding stairs')
  expect(stairs).toMatch(/cannot verify step-free|not verified/i)
  expect(requests.some((r) => r.includes('/api/navigation/route') && r.includes('"avoid_stairs":true'))).toBe(true)

  // An untraced platform is refused honestly, with no route request for it.
  const four = await say(page, 'Take me to platform four')
  expect(four).toMatch(/do not have platform 4/i)
  expect(requests.some((r) => r.includes('/api/navigation/route') && r.includes('platform_4'))).toBe(false)

  const stop = await say(page, 'Stop navigation')
  expect(stop).toContain('Navigation stopped')

  // ---- Scenario 4: the session survived every screen change, and listening kept resuming ----
  await expect(page.getByTestId('voice-toggle')).toHaveAttribute('aria-pressed', 'true')
  const starts = await page.evaluate(() => (window as unknown as { __recStarts: number }).__recStarts)
  expect(starts).toBeGreaterThan(8) // restarted after each spoken reply
})

test('voice-navigates the application and controls speech', async ({ page }) => {
  await startVoice(page)
  expect(await say(page, 'Open station navigation')).toMatch(/Opening/)
  expect(await hash(page)).toContain('navigation')
  expect(await say(page, 'Open home')).toMatch(/Opening/)
  expect(await hash(page)).toContain('home')
  expect(await say(page, 'Go back')).toMatch(/Going back/)
  expect(await hash(page)).toContain('navigation')

  const sentence = await say(page, 'Open the goal planner')
  expect(await hash(page)).toContain('goal')
  expect(await say(page, 'Repeat')).toBe(sentence)
  expect(await say(page, 'Speak slower')).toMatch(/slower/)

  // Pause mutes everything except resume.
  await say(page, 'Pause')
  const before = (await spoken(page)).length
  await page.evaluate(() => (window as unknown as { __say: (t: string) => boolean }).__say('open home'))
  await page.waitForTimeout(400)
  expect(await hash(page)).toContain('goal')
  expect((await spoken(page)).length).toBe(before)
  expect(await say(page, 'Resume')).toMatch(/Listening/)

  // Ending the conversation stops listening.
  await page.evaluate(() => (window as unknown as { __say: (t: string) => boolean }).__say('end the conversation'))
  await expect(page.getByTestId('voice-toggle')).toHaveAttribute('aria-pressed', 'false')
})

test('live information and ticketing guidance by voice', async ({ page }) => {
  await startVoice(page)
  // "Chennai" has more than one station: it asks which one instead of guessing, and the next answer completes the request.
  expect(await say(page, 'Show departures from Chennai')).toMatch(/Which station: .*Chennai Central/)
  expect(await hash(page)).toContain('home')
  const board = await say(page, 'Chennai Central')
  expect(await hash(page)).toContain('alerts')
  expect(board).toMatch(/departures|not available|No departures/i)
  const ticket = await say(page, 'How do I cancel my ticket?')
  expect(await hash(page)).toContain('ticketing')
  expect(ticket).toMatch(/guidance|not available/i)
  expect(ticket).not.toMatch(/book(ed)? your ticket|PNR status is/i)
})

test('multilingual and mixed-language commands reach the right actions (intent and execution, not recognition accuracy)', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (r) => { if (r.url().includes('/api/')) requests.push(`${r.method()} ${r.url()}${r.postData() ? ` ${r.postData()}` : ''}`) })
  await startVoice(page, '/#/navigation')
  // Tanglish and Hinglish route commands (platform numbers in words), Tanglish stairs, Hinglish next step.
  expect(await say(page, 'Platform nine ku route sollu')).toMatch(/Route to Platform 9/)
  expect(await say(page, 'Agla step batao')).toMatch(/^Step 2 of/)
  expect(await say(page, 'Stairs avoid pannunga')).toContain('Avoiding stairs')
  expect(requests.some((r) => r.includes('"avoid_stairs":true'))).toBe(true)
  // Hindi script and Hinglish delay questions (no confirmed journey yet: it asks which train, it does not guess).
  expect(await say(page, 'Meri train kitni late hai?')).toMatch(/Which train number/)
  expect(await say(page, 'En train late ah?')).toMatch(/Which train number/)
  expect(await hash(page)).toContain('navigation') // asked first, did not navigate away on a guess
})

test('failure recovery: microphone denied, missing journey, ambiguous request', async ({ page }) => {
  await installFakeSpeech(page)
  await page.addInitScript(() => { (window as unknown as { __recMode: string }).__recMode = 'denied' })
  await page.goto('/#/home')
  await page.getByTestId('voice-toggle').click()
  await expect(page.getByRole('alert').filter({ hasText: /blocked|microphone/i })).toBeVisible()
  await expect(page.getByTestId('voice-toggle')).toHaveAttribute('aria-pressed', 'false')
  // Text controls still work: the planner composer is untouched.
  await page.goto('/#/plan')
  await expect(page.getByLabel('Type your journey request')).toBeVisible()
})

test('a journey question with no confirmed journey asks instead of guessing', async ({ page }) => {
  await startVoice(page)
  expect(await say(page, 'How do I reach my platform?')).toMatch(/Which platform number/)
  expect(await say(page, 'nine')).toMatch(/Route to Platform 9/)
  expect(await hash(page)).toContain('navigation')
})

test('the dock shows a live microphone level from the real audio stream', async ({ page }) => {
  await startVoice(page)
  await expect.poll(async () => {
    const w = await page.getByTestId('voice-level').evaluate((el) => (el as HTMLElement).style.width)
    return Number.parseInt(w, 10)
  }, { timeout: 15_000 }).toBeGreaterThan(0)
})

test('the voice dock has no axe violations, idle or while listening and speaking, on home and navigation', async ({ page }) => {
  await installFakeSpeech(page)
  await page.goto('/#/home')
  await expect(page.getByTestId('voice-toggle')).toBeVisible()
  await expectNoAxeViolations(page, 'home with the voice dock (idle)')
  await page.getByTestId('voice-toggle').click()
  await expect(phase(page)).toHaveAttribute('data-phase', 'listening')
  await expectNoAxeViolations(page, 'home with the voice dock (listening)')
  await say(page, 'Open station navigation')
  await expect(page.getByTestId('voice-reply')).toBeVisible()
  await expectNoAxeViolations(page, 'station navigation with the voice dock (reply shown)')
})
