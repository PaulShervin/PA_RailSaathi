import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

// Firefox has no SpeechRecognition, so before the local provider voice input was impossible there. This test runs in
// real Firefox (Playwright's build) and checks that the dock is enabled anyway, that listening uses the local provider
// (the real MediaRecorder, recording Ogg/Opus, then the real Faster Whisper model on the backend), and that the spoken
// command is acted on and answered.
// The microphone SOURCE is a Web Audio graph playing a real recording of the spoken sentence (Firefox's built-in fake
// microphone is a constant tone and cannot play a file). Everything after the source is real: MediaStream, MediaRecorder,
// upload, model, orchestrator, screens, eSpeak NG reply. It does not measure accuracy for real speakers or real hardware.
// Runs only when asked (needs the speech model on the backend and a WAV, see voice-local.spec.ts):
//   E2E_VOICE_FIREFOX=1 E2E_VOICE_WAV=<padded wav> npx playwright test e2e/voice-firefox.spec.ts
const WAV = process.env.E2E_VOICE_WAV ?? ''
test.skip(!process.env.E2E_VOICE_FIREFOX || !WAV, 'set E2E_VOICE_FIREFOX=1 and E2E_VOICE_WAV (backend started with the speech model) to run the Firefox test')
test.use({
  browserName: 'firefox',
  viewport: { width: 414, height: 800 },
  launchOptions: { firefoxUserPrefs: { 'media.navigator.permission.disabled': true, 'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0 } },
})

test('Firefox: no SpeechRecognition, yet a spoken command works through the local provider', async ({ page }) => {
  const wavBase64 = readFileSync(WAV).toString('base64')
  await page.addInitScript((b64: string) => {
    // A real MediaStream carrying the recording, in place of a hardware microphone.
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext()
      await ctx.resume()
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const buffer = await ctx.decodeAudioData(bytes.buffer)
      const dest = ctx.createMediaStreamDestination()
      const src = ctx.createBufferSource()
      src.buffer = buffer
      src.connect(dest)
      src.start()
      return dest.stream
    }
  }, wavBase64)

  const posts: string[] = []
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/voice/')) posts.push(new URL(r.url()).pathname) })

  await page.goto('/#/home')
  expect(await page.evaluate(() => 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window)).toBe(false)
  expect(await page.evaluate(() => typeof MediaRecorder)).toBe('function')

  const toggle = page.getByTestId('voice-toggle')
  await expect(toggle).toBeEnabled() // before: disabled in Firefox
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('voice-providers')).toHaveAttribute('data-stt', 'local')
  await expect(page.getByTestId('voice-level')).toBeVisible()

  await expect(page.getByTestId('voice-transcript')).toContainText(/platform/i, { timeout: 60_000 })
  await expect(page.getByTestId('voice-reply')).toContainText(/Route to Platform 9/i, { timeout: 60_000 })
  expect(posts).toContain('/api/voice/transcribe')

  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
})
