// Per-tab persistence of the planner session and the UI language, so a reload does not lose the plan.
// sessionStorage (not localStorage): it is cleared when the tab closes and never shared between tabs. It holds only
// the session id, the signed session token (useless without the server's key and the session TTL) and the language.
// Every access is wrapped: storage can be blocked or throw (private windows, sandboxed frames), and the app works
// without it.
import type { Language } from '../api/types'

const KEY = 'railsaathi.session.v1'

export interface StoredSession {
  sessionId: string
  token: string | null
}

export interface StoredState {
  language: Language
  session: StoredSession | null
}

const isLanguage = (v: unknown): v is Language => v === 'en' || v === 'ta'

export function loadState(): StoredState {
  const empty: StoredState = { language: 'en', session: null }
  try {
    const raw = window.sessionStorage.getItem(KEY)
    if (!raw) return empty
    const v = JSON.parse(raw) as { language?: unknown; session?: { sessionId?: unknown; token?: unknown } | null }
    const s = v.session
    return {
      language: isLanguage(v.language) ? v.language : 'en',
      session: s && typeof s.sessionId === 'string' && s.sessionId
        ? { sessionId: s.sessionId, token: typeof s.token === 'string' ? s.token : null }
        : null,
    }
  } catch {
    return empty
  }
}

/** Merges `patch` into the stored state. `session: null` forgets the session. */
export function saveState(patch: Partial<StoredState>): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ ...loadState(), ...patch }))
  } catch {
    // storage unavailable: nothing is persisted, the app keeps working in memory
  }
}

// ---- Chat history of the current planning session (same tab, same rules) ------------------------------------------
// The planner chat (typed and spoken turns) is kept per session so moving between screens or reloading the tab shows
// the whole conversation again. Only the last MAX_MESSAGES are kept; the backend session stays the source of truth.
const CHAT_KEY = 'railsaathi.chat.v1'
const MAX_MESSAGES = 80

export interface StoredMessage {
  id: number
  role: 'user' | 'assistant' | 'system'
  text: string
  greeting?: Language
}

const isMessage = (m: unknown): m is StoredMessage => {
  const v = m as StoredMessage
  return Boolean(v) && typeof v.id === 'number' && typeof v.text === 'string' && ['user', 'assistant', 'system'].includes(v.role)
}

export function loadMessages(sessionId: string): StoredMessage[] {
  try {
    const raw = window.sessionStorage.getItem(CHAT_KEY)
    if (!raw) return []
    const v = JSON.parse(raw) as { sessionId?: unknown; messages?: unknown }
    if (v.sessionId !== sessionId || !Array.isArray(v.messages)) return []
    return v.messages.filter(isMessage).map((m) => ({ id: m.id, role: m.role, text: m.text, ...(isLanguage(m.greeting) ? { greeting: m.greeting } : {}) }))
  } catch {
    return []
  }
}

export function saveMessages(sessionId: string, messages: StoredMessage[]): void {
  try {
    if (!sessionId) return
    window.sessionStorage.setItem(CHAT_KEY, JSON.stringify({ sessionId, messages: messages.slice(-MAX_MESSAGES) }))
  } catch {
    // storage unavailable or full: the conversation stays in memory only
  }
}
