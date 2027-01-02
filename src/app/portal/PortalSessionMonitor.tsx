'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

const CHECK_INTERVAL = 15 * 1000
const WARNING_TICK_INTERVAL = 1_000
const WARNING_WINDOW_MS = 2 * 60 * 1000
const DEFAULT_INACTIVITY_MS = 15 * 60 * 1000

interface Props {
  inactivityTimeoutMs?: number
  expiresAtMs?: number
  onTimeout: () => void
}

export default function PortalSessionMonitor({ inactivityTimeoutMs, expiresAtMs, onTimeout }: Props) {
  const t = useTranslations('session')
  const [warningReason, setWarningReason] = useState<'inactivity' | 'absolute' | null>(null)
  const [timeRemaining, setTimeRemaining] = useState(0)
  const lastActivityRef = useRef<number>(0)
  const onTimeoutRef = useRef(onTimeout)

  useEffect(() => {
    lastActivityRef.current = Date.now()
  }, [])

  useEffect(() => {
    onTimeoutRef.current = onTimeout
  }, [onTimeout])

  const handleTimeout = useCallback(() => {
    onTimeoutRef.current()
  }, [])

  useEffect(() => {
    const onActivity = () => {
      lastActivityRef.current = Date.now()
      if (!expiresAtMs || expiresAtMs - Date.now() > WARNING_WINDOW_MS) {
        setWarningReason(null)
      }
    }
    const events = ['mousedown', 'mousemove', 'keydown', 'scroll', 'touchstart', 'click']
    events.forEach((e) => document.addEventListener(e, onActivity, { passive: true, capture: true }))

    const timeoutMs = inactivityTimeoutMs && inactivityTimeoutMs > 0 ? inactivityTimeoutMs : DEFAULT_INACTIVITY_MS
    let timer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false

    const tick = () => {
      if (cancelled) return
      const now = Date.now()
      const sinceActivity = now - lastActivityRef.current
      const untilInactivity = timeoutMs - sinceActivity
      const untilAbsolute = expiresAtMs ? expiresAtMs - now : Infinity
      const untilLogout = Math.min(untilInactivity, untilAbsolute)

      if (untilLogout <= 0) {
        handleTimeout()
        return
      }
      if (untilLogout <= WARNING_WINDOW_MS) {
        setWarningReason(untilAbsolute <= untilInactivity ? 'absolute' : 'inactivity')
        setTimeRemaining(Math.ceil(untilLogout / 1000))
        timer = setTimeout(tick, WARNING_TICK_INTERVAL)
      } else {
        setWarningReason(null)
        const nextDelay = Math.min(CHECK_INTERVAL, Math.max(WARNING_TICK_INTERVAL, untilLogout - WARNING_WINDOW_MS))
        timer = setTimeout(tick, nextDelay)
      }
    }

    // Run immediately on mount so an already-near-expiry session warns/logs out without a 15s delay
    if (lastActivityRef.current === 0) lastActivityRef.current = Date.now()
    tick()

    return () => {
      cancelled = true
      events.forEach((e) => document.removeEventListener(e, onActivity, { capture: true } as any))
      if (timer) clearTimeout(timer)
    }
  }, [inactivityTimeoutMs, expiresAtMs, handleTimeout])

  if (!warningReason) return null

  const minutes = Math.floor(timeRemaining / 60)
  const seconds = timeRemaining % 60

  return (
    <div role="alert" aria-live="assertive" className="fixed bottom-4 right-4 z-50 animate-in slide-in-from-bottom-5">
      <div className="bg-warning-visible border-2 border-warning-visible rounded-lg shadow-lg p-4 max-w-sm">
        <div className="flex items-start gap-3">
          <div className="flex-shrink-0">
            <svg
              aria-hidden="true"
              className="w-6 h-6 text-warning"
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
          </div>
          <div className="flex-1">
            <h3 className="text-sm font-semibold text-warning">{t('inactivityWarning')}</h3>
            <p className="text-sm text-warning font-medium mt-1 tabular-nums">
              {t('logoutCountdown', { time: `${minutes}:${seconds.toString().padStart(2, '0')}` })}
            </p>
            {warningReason === 'inactivity' && (
              <p className="text-xs text-warning font-medium mt-2">{t('stayLoggedIn')}</p>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
