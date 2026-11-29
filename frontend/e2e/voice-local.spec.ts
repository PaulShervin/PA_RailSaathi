import { expect, test } from '@playwright/test'

// REAL local speech, end to end: nothing about speech is faked in this file.
//   Chromium plays a real recording of a spoken sentence into the microphone (--use-file-for-fake-audio-capture),
//   the app records it with the real MediaRecorder, the backend transcribes it with the real Faster Whisper model, the
//   utterance runs the real orchestrator and screens, and the reply is synthesised by real eSpeak NG and played back.
// It needs the speech model, eSpeak NG and a WAV, so it only runs when you provide them (it is skipped otherwise):
//   E2E_VOICE_WAV=<wav: ~3 s silence, "take me to platform nine", ~6 s silence, 16 kHz mono>
//   backend started with VOICE_STT_MODEL_DIR=<dir with model.bin> VOICE_TTS_ENGINE=<espeak-ng> VOICE_TTS_ORDER=local,browser
//   (and ESPEAK_DATA_PATH if eSpeak is not installed system-wide), then:  E2E_VOICE_WAV=... npx playwright test e2e/voice-local.spec.ts
// This proves the local pipeline with a synthetic (text-to-speech) voice. It does not measure accuracy for real speakers.
const WAV = process.env.E2E_VOICE_WAV ?? ''

test.skip(!WAV, 'set E2E_VOICE_WAV (and start the backend with the speech model) to run the real local speech test')
test.use({
  viewport: { width: 414, height: 800 },
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${WAV}%noloop`, '--autoplay-policy=no-user-gesture-required'] },
})

test('real microphone recording -> Faster Whisper -> action -> eSpeak NG reply', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (r) => { if (r.url().includes('/api/voice/')) requests.push(`${r.method()} ${new URL(r.url()).pathname}`) })
  const failures: string[] = []
  page.on('response', (r) => { if (r.url().includes('/api/voice/') && r.status() >= 400) failures.push(`${r.status()} ${r.url()}`) })

  await page.goto('/#/home')
  await page.getByTestId('voice-toggle').click()
  await expect(page.getByTestId('voice-toggle')).toHaveAttribute('aria-pressed', 'true')
  // The server provider is in use for listening (the browser engine is only the fallback).
  await expect(page.getByTestId('voice-providers')).toHaveAttribute('data-stt', 'local')

  // The recording is uploaded and transcribed by the real model; the transcript is what Whisper heard.
  await expect(page.getByTestId('voice-transcript')).toContainText(/platform/i, { timeout: 45_000 })
  const heard = await page.getByTestId('voice-transcript').innerText()
  expect(heard.toLowerCase()).toMatch(/platform (9|nine)/)

  // The existing orchestrator acted on it: the real route to platform 9, spoken back by eSpeak NG.
  await expect(page.getByTestId('voice-reply')).toContainText(/Route to Platform 9/i, { timeout: 45_000 })
  expect(await page.evaluate(() => window.location.hash)).toContain('navigation')
  await expect(page.getByTestId('voice-providers')).toHaveAttribute('data-tts', 'local', { timeout: 45_000 })

  expect(requests).toContain('POST /api/voice/transcribe')
  expect(requests).toContain('POST /api/voice/synthesize')
  expect(failures).toEqual([])

  // Ending the conversation releases the microphone.
  await page.getByTestId('voice-toggle').click()
  await expect(page.getByTestId('voice-toggle')).toHaveAttribute('aria-pressed', 'false')
})
