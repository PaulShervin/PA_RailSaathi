// MediaRecorder format negotiation. Chrome and Edge record WebM/Opus, Firefox records Ogg/Opus (newer versions also WebM),
// Safari records MP4/AAC. Nothing assumes one format: the first supported candidate is used and the server decodes any.
const CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4']

export function pickMimeType(isSupported: (type: string) => boolean): string | undefined {
  return CANDIDATES.find((t) => { try { return isSupported(t) } catch { return false } })
}

/** File name for the upload, so the server (and its logs) can tell the container. The decoder sniffs the real format. */
export function extensionFor(mime: string): string {
  const m = mime.toLowerCase()
  if (m.includes('webm')) return 'webm'
  if (m.includes('ogg')) return 'ogg'
  if (m.includes('mp4') || m.includes('aac')) return 'm4a'
  if (m.includes('wav')) return 'wav'
  return 'bin'
}

export interface MediaRecorderLike {
  state: string
  mimeType: string
  ondataavailable: ((e: { data: Blob }) => void) | null
  onstop: (() => void) | null
  onerror: ((e: unknown) => void) | null
  start(timeslice?: number): void
  stop(): void
}
export type MediaRecorderCtor = (new (stream: MediaStream, options?: { mimeType?: string }) => MediaRecorderLike) & {
  isTypeSupported?: (type: string) => boolean
}

export const getMediaRecorderCtor = (): MediaRecorderCtor | null =>
  (globalThis as unknown as { MediaRecorder?: MediaRecorderCtor }).MediaRecorder ?? null

/** Can this browser record audio at all (the local provider's requirement)? */
export const canRecord = (): boolean =>
  typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && getMediaRecorderCtor() !== null
