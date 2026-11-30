import { afterEach, describe, expect, it } from 'vitest'
import { loadMessages, saveMessages } from '../mobile/persist'

describe('chat history persistence', () => {
  afterEach(() => { try { window.sessionStorage.clear() } catch { /* no storage */ } })

  it('keeps the conversation of the current session only', () => {
    saveMessages('s1', [{ id: 1, role: 'assistant', text: 'Hello', greeting: 'en' }, { id: 2, role: 'user', text: 'Agra to Jaipur' }])
    expect(loadMessages('s1').map((m) => m.text)).toEqual(['Hello', 'Agra to Jaipur'])
    expect(loadMessages('s1')[0].greeting).toBe('en')
    expect(loadMessages('other')).toEqual([])
  })

  it('caps the stored history and ignores corrupt data', () => {
    saveMessages('s1', Array.from({ length: 120 }, (_, i) => ({ id: i + 1, role: 'user' as const, text: `m${i}` })))
    const kept = loadMessages('s1')
    expect(kept).toHaveLength(80)
    expect(kept[kept.length - 1].text).toBe('m119')
    window.sessionStorage.setItem('railsaathi.chat.v1', '{not json')
    expect(loadMessages('s1')).toEqual([])
    window.sessionStorage.setItem('railsaathi.chat.v1', JSON.stringify({ sessionId: 's1', messages: [{ id: 'x', role: 'hacker', text: 1 }] }))
    expect(loadMessages('s1')).toEqual([])
  })
})
