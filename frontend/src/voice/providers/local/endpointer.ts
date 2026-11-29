// End-of-speech detection from the microphone level, because MediaRecorder (unlike SpeechRecognition) does not know
// when the passenger has finished. Pure: feed it (rms, time) and it says what happened. The noise floor is measured over
// the first moments of each recording so a noisy station does not look like constant speech.
export type EndpointEvent = 'speech_start' | 'utterance_end' | 'max_length' | 'idle_timeout' | null

export interface EndpointConfig {
  /** Length of the noise-floor calibration at the start of a recording. */
  calibrateMs: number
  /** Cumulative time above the threshold that counts as speech (a click or a cough is shorter). */
  minSpeechMs: number
  /** Silence after speech that ends the utterance. */
  endSilenceMs: number
  /** Hard cap on one utterance (the server also caps duration). */
  maxUtteranceMs: number
  /** Nothing said for this long: the recording is discarded and restarted so it never grows without bound. */
  idleMs: number
  /** Floor for the speech threshold (RMS 0..1). */
  minThreshold: number
  noiseMultiplier: number
}

export const DEFAULT_ENDPOINT: EndpointConfig = {
  calibrateMs: 300, minSpeechMs: 250, endSilenceMs: 1000, maxUtteranceMs: 20_000, idleMs: 8000, minThreshold: 0.015, noiseMultiplier: 3,
}

export class Endpointer {
  private startedAt: number | null = null
  private lastT = 0
  private floorSum = 0
  private floorN = 0
  private threshold = 0
  private speechMs = 0
  private speechStartedAt = 0
  private lastLoudAt = 0
  private announced = false

  constructor(private cfg: EndpointConfig = DEFAULT_ENDPOINT) {}

  /** True once enough speech was heard that the recording is worth transcribing. */
  get heardSpeech(): boolean { return this.speechMs >= this.cfg.minSpeechMs }

  feed(rms: number, now: number): EndpointEvent {
    if (this.startedAt === null) { this.startedAt = now; this.lastT = now; this.lastLoudAt = now }
    const dt = Math.max(0, now - this.lastT)
    this.lastT = now
    const elapsed = now - this.startedAt

    if (elapsed < this.cfg.calibrateMs) { // measuring the noise floor
      this.floorSum += rms
      this.floorN += 1
      return null
    }
    if (this.threshold === 0) {
      const floor = this.floorN > 0 ? this.floorSum / this.floorN : 0
      this.threshold = Math.max(this.cfg.minThreshold, floor * this.cfg.noiseMultiplier)
    }

    if (rms > this.threshold) {
      if (this.speechMs === 0) this.speechStartedAt = now
      this.speechMs += dt
      this.lastLoudAt = now
    }
    let ev: EndpointEvent = null
    if (this.heardSpeech && !this.announced) { this.announced = true; ev = 'speech_start' }

    if (this.heardSpeech) {
      if (now - this.speechStartedAt >= this.cfg.maxUtteranceMs) return 'max_length'
      if (now - this.lastLoudAt >= this.cfg.endSilenceMs) return 'utterance_end'
      return ev
    }
    if (elapsed >= this.cfg.idleMs) return 'idle_timeout'
    return ev
  }
}
