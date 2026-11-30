// The persistent voice control: a microphone button on every screen, with the live state (listening, understanding,
// processing, speaking, paused, error), the real microphone level, the last transcript and the last reply. Pressing the
// microphone once starts the conversation; pressing it again ends it. Typed controls on every screen stay available.
import type { Language } from '../api/types'
import { MicIcon, StopIcon } from '../mobile/icons'
import { useApp } from '../mobile/PlannerContext'
import { say } from './strings'
import { LISTEN_LANGS, useVoiceOptional, type ListenLang } from './VoiceProvider'
import type { VoicePhase } from './machine'

const LABELS: Record<Language, Record<VoicePhase | 'paused' | 'transcribing', string>> = {
  en: { idle: 'Voice off', listening: 'Listening', understanding: 'Understanding', processing: 'Working on it', speaking: 'Speaking', error: 'Voice problem', paused: 'Paused: say resume', transcribing: 'Transcribing' },
  ta: { idle: 'குரல் நிறுத்தம்', listening: 'கேட்கிறேன்', understanding: 'புரிந்துகொள்கிறேன்', processing: 'செய்கிறேன்', speaking: 'பேசுகிறேன்', error: 'குரல் சிக்கல்', paused: 'இடைநிறுத்தம்: தொடர என்று சொல்லுங்கள்', transcribing: 'எழுத்தாக்குகிறேன்' },
}
const UI: Record<Language, { start: string; end: string; stop: string; lang: string; unsupported: string; engines: string; brief: string }> = {
  en: { start: 'Start voice control', end: 'End voice control', stop: 'Stop speaking', lang: 'Speak in', unsupported: 'This browser cannot listen. You can type instead.', engines: 'Listening / speaking', brief: 'Speak plan summary' },
  ta: { start: 'குரல் கட்டுப்பாட்டைத் தொடங்கு', end: 'குரல் கட்டுப்பாட்டை முடி', stop: 'பேசுவதை நிறுத்து', lang: 'மொழி', unsupported: 'இந்த உலாவியால் கேட்க முடியாது. தட்டச்சு செய்யலாம்.', engines: 'கேட்க / பேச', brief: 'பயணச் சுருக்கத்தைப் பேசு' },
}
const PROVIDER_LABEL: Record<Language, Record<string, string>> = {
  en: { local: 'server', browser: 'browser', gateway: 'gateway' },
  ta: { local: 'சேவையகம்', browser: 'உலாவி', gateway: 'நுழைவாயில்' },
}
const BUTTON_TONE: Record<VoicePhase, string> = {
  idle: 'bg-brand-600', listening: 'bg-match-700', understanding: 'bg-brand-800', processing: 'bg-brand-800', speaking: 'bg-fast-700', error: 'bg-red-700',
}

export function VoiceDock() {
  const voice = useVoiceOptional()
  const { planner } = useApp()
  if (!voice) return null
  const lang = planner.language
  const ui = UI[lang]
  const phase: VoicePhase | 'paused' | 'transcribing' = voice.paused && voice.active && voice.phase === 'listening' ? 'paused'
    : voice.transcribing && voice.active && voice.phase === 'listening' ? 'transcribing' : voice.phase
  const label = LABELS[lang][phase]
  const errorKey = voice.engineMissing ? 'sttNone' : voice.error === 'not_allowed' || voice.error === 'service_unavailable' || voice.error === 'insecure' ? 'micDenied'
    : !voice.supported ? 'micUnsupported' : 'micFailed'
  const busy = voice.phase === 'understanding' || voice.phase === 'processing'

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-24 z-40 flex justify-center" data-testid="voice-dock">
      <div className="flex w-full max-w-[440px] flex-col items-end gap-2 px-4">
        {(voice.active || voice.error) && (
          <section aria-label={ui.start} className="pointer-events-auto w-full max-w-[320px] rounded-2xl bg-white p-3 text-sm shadow-card ring-1 ring-ink-100">
            <div role="status" aria-live="polite" className="flex items-center justify-between gap-2">
              <span className="font-bold text-brand-900" data-testid="voice-phase" data-phase={phase}>{label}</span>
              {voice.phase === 'speaking' && (
                <button type="button" onClick={voice.interrupt} className="inline-flex min-h-11 items-center gap-1 rounded-full border border-ink-300 px-3 text-xs font-semibold text-brand-700">
                  <StopIcon size={14} /> {ui.stop}
                </button>
              )}
            </div>
            {voice.active && voice.levelAvailable && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-ink-100" aria-hidden="true">
                <div className="h-full rounded-full bg-match-700 transition-[width] duration-100" style={{ width: `${Math.round(voice.level * 100)}%` }} data-testid="voice-level" />
              </div>
            )}
            {voice.transcript && voice.active && <p className="mt-2 text-xs text-ink-500" data-testid="voice-transcript">“{voice.transcript}”</p>}
            {voice.reply && voice.active && <p className="mt-1 line-clamp-3 text-xs text-ink-900" data-testid="voice-reply">{voice.reply}</p>}
            {voice.active && (voice.activeStt || voice.activeTts) && (
              <p className="mt-1 text-[10px] text-ink-500" data-testid="voice-providers" data-stt={voice.activeStt ?? ''} data-tts={voice.activeTts ?? ''}>
                {ui.engines}: {voice.activeStt ? PROVIDER_LABEL[lang][voice.activeStt] : '-'} / {voice.activeTts ? PROVIDER_LABEL[lang][voice.activeTts] : '-'}
              </p>
            )}
            {voice.error && <p role="alert" className="mt-1 text-xs text-red-900">{say(lang, errorKey)}</p>}
            {voice.active && (
              <label className="mt-2 flex min-h-11 items-center gap-2 text-[11px] text-ink-700">
                <input type="checkbox" checked={voice.briefOn} onChange={(e) => voice.setBriefOn(e.target.checked)} data-testid="voice-brief-toggle"
                  className="h-4 w-4 rounded border-ink-300 text-brand-600 focus:ring-brand-600/30" />
                {ui.brief}
              </label>
            )}
            {voice.supported && (
              <label className="mt-2 flex items-center gap-2 text-[11px] text-ink-500">
                {ui.lang}
                <select value={voice.listenLang} onChange={(e) => voice.setListenLang(e.target.value as ListenLang)}
                  className="min-h-11 rounded-lg border border-ink-300 bg-white px-2 text-xs text-ink-900 focus:outline-none focus:ring-2 focus:ring-brand-600/30">
                  {LISTEN_LANGS.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
                </select>
              </label>
            )}
          </section>
        )}
        <button type="button" onClick={voice.toggle} aria-pressed={voice.active} disabled={!voice.supported}
          aria-label={voice.active ? ui.end : voice.supported ? ui.start : `${ui.start}. ${ui.unsupported}`} title={voice.supported ? (voice.active ? ui.end : ui.start) : ui.unsupported} data-testid="voice-toggle"
          className={`pointer-events-auto grid h-14 w-14 place-items-center rounded-full text-white shadow-card ring-4 ring-white disabled:opacity-50 ${BUTTON_TONE[voice.phase]} ${voice.phase === 'listening' ? 'motion-safe:animate-pulse' : ''}`}>
          {voice.active ? <StopIcon size={22} /> : <MicIcon size={26} />}
          {busy && <span className="sr-only">{label}</span>}
        </button>
      </div>
    </div>
  )
}
