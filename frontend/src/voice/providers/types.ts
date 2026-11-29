// The speech-provider contract. The voice controller (VoiceProvider) talks only to these two shapes, so a provider is
// added by implementing one and registering it in `registry.ts`; the orchestrator, parser, executor and screens never change.
//   P1 gateway (hosted API gateway)  not implemented: see providers/gateway/README.md and docs/VOICE_GATEWAY_HANDOFF.md
//   P2 local   (Faster Whisper + eSpeak NG on the backend)
//   P3 browser (Web Speech API)
import type { MicErrorCode } from '../../hooks/useSpeech'
import type { SpeechProviderId } from '../../api/types'
import type { SpeakOutcome } from '../speaker'

export type ProviderId = SpeechProviderId

export interface RecognizerHandlers {
  onInterim: (text: string) => void
  /** One final transcript for one utterance. */
  onFinal: (text: string) => void
  /** The microphone itself cannot be used (denied, missing, insecure). Never a reason to switch providers. */
  onFatal: (code: MicErrorCode) => void
  /** Live microphone level 0..1 while this provider is listening (so one microphone stream serves both recognition and the meter). */
  onLevel?: (level: number) => void
  /** An utterance was recorded and is being transcribed (server STT); the dock shows "Transcribing". */
  onBusy?: (busy: boolean) => void
  /** One utterance failed but the provider is healthy: ask the passenger to repeat. Silence is not a failure. */
  onUtteranceFailed?: () => void
  /** The provider has failed repeatedly and has stopped itself; the chain moves to the next one. */
  onProviderFailed?: (reason: string) => void
}

/** Speech-to-text for one utterance at a time. start/stop open and close listening (stop is also "mic closed while speaking"). */
export interface Recognizer {
  start(): void
  stop(): void
  setLang(lang: string): void
  /** End of the conversation: release the microphone. */
  dispose(): void
}

export interface RecognizerProvider {
  id: ProviderId
  /** Can this browser use the provider at all (APIs present)? */
  supported(): boolean
  create(lang: string, handlers: RecognizerHandlers): Recognizer
}

/** Text-to-speech with the same contract as the existing browser `Speaker`. */
export interface SpeechOutput {
  rate: number
  /** Can this provider speak this language now? (Unknown counts as yes.) */
  canSpeak(locale: string): boolean
  slower(): number
  faster(): number
  cancel(): void
  speak(text: string, locale: string, onStart?: () => void): Promise<SpeakOutcome>
}

export interface SpeechOutputProvider {
  id: ProviderId
  output: SpeechOutput
}
