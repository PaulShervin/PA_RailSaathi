// The device shell. On a phone the app fills the screen; on a wider screen (tablet, laptop) it is shown inside a phone
// frame, centred on the page, so it looks and behaves like the phone app: the header stays at the top, the bottom bar
// and footer actions stay at the bottom, and only the content in between scrolls.
// `#phone-screen` is the positioning root for everything that floats (voice dock, dialogs): on wide screens it has a
// transform, so `position: fixed` children are placed inside the phone instead of the browser window (styles in
// index.css, "Phone frame").
import { useEffect, useState, type ReactNode } from 'react'

export const PHONE_SCREEN_ID = 'phone-screen'

/** The element dialogs portal into, so they open inside the phone frame (falls back to <body>). */
export function overlayRoot(): HTMLElement {
  return (typeof document !== 'undefined' && document.getElementById(PHONE_SCREEN_ID)) || document.body
}

function clock(): string {
  const d = new Date()
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Decorative status bar shown only inside the desktop frame (hidden from screen readers). */
function StatusBar() {
  const [time, setTime] = useState(clock)
  useEffect(() => {
    const id = setInterval(() => setTime(clock()), 30_000)
    return () => clearInterval(id)
  }, [])
  return (
    <div className="phone-status" aria-hidden="true">
      <span className="phone-status-time">{time}</span>
      <span className="phone-island" />
      <span className="phone-status-icons">
        <svg width="17" height="11" viewBox="0 0 17 11"><g fill="currentColor"><rect x="0" y="7" width="3" height="4" rx="1" /><rect x="4.5" y="5" width="3" height="6" rx="1" /><rect x="9" y="2.5" width="3" height="8.5" rx="1" /><rect x="13.5" y="0" width="3" height="11" rx="1" /></g></svg>
        <svg width="15" height="11" viewBox="0 0 15 11"><path fill="currentColor" d="M7.5 2.2c2.2 0 4.2.9 5.7 2.3l1.1-1.1A9.6 9.6 0 0 0 7.5.6 9.6 9.6 0 0 0 .7 3.4l1.1 1.1a8 8 0 0 1 5.7-2.3Zm0 3.2c1.3 0 2.5.5 3.4 1.4l1.1-1.1a6.4 6.4 0 0 0-9 0l1.1 1.1c.9-.9 2.1-1.4 3.4-1.4Zm0 3.2c-.5 0-1 .2-1.3.6L7.5 11l1.3-1.8c-.3-.4-.8-.6-1.3-.6Z" /></svg>
        <span className="phone-battery"><span /></span>
      </span>
    </div>
  )
}

export function PhoneFrame({ children }: { children: ReactNode }) {
  return (
    <div className="phone-stage">
      <div className="phone-device">
        <div id={PHONE_SCREEN_ID} className="phone-screen">
          <StatusBar />
          <div className="phone-app">{children}</div>
          <div className="phone-home-indicator" aria-hidden="true" />
        </div>
      </div>
    </div>
  )
}
