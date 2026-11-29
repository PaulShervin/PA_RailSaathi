// A real microphone level (not an animation): an AnalyserNode on the same microphone the recognition listens to.
// If the microphone cannot be opened the meter reports `unavailable` and the dock simply shows no level bar.
export interface LevelMeter { stop(): void }

export async function startLevelMeter(onLevel: (level: number) => void, onDenied: () => void): Promise<LevelMeter | null> {
  const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
  const Ctx = (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
  const AudioCtor = Ctx.AudioContext ?? Ctx.webkitAudioContext
  if (!media?.getUserMedia || !AudioCtor) return null
  let stream: MediaStream
  try {
    stream = await media.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
  } catch (e) {
    if ((e as { name?: string }).name === 'NotAllowedError' || (e as { name?: string }).name === 'SecurityError') onDenied()
    return null
  }
  const ctx = new AudioCtor()
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 512
  ctx.createMediaStreamSource(stream).connect(analyser)
  const buf = new Uint8Array(analyser.fftSize)
  const timer = setInterval(() => {
    analyser.getByteTimeDomainData(buf)
    let sum = 0
    for (const v of buf) { const x = (v - 128) / 128; sum += x * x }
    onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 4)) // RMS, scaled so ordinary speech reaches about 0.5 to 1
  }, 100)
  return {
    stop() {
      clearInterval(timer)
      stream.getTracks().forEach((t) => t.stop())
      void ctx.close().catch(() => undefined)
      onLevel(0)
    },
  }
}
