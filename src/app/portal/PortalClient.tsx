'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useSearchParams } from 'next/navigation'
import { LogOut } from 'lucide-react'
import BrandLogo from '@/components/BrandLogo'
import ThemeToggle from '@/components/ThemeToggle'
import LanguageToggle from '@/components/LanguageToggle'
import PortalLogin from './PortalLogin'
import PortalCheckEmail from './PortalCheckEmail'
import PortalDashboard from './PortalDashboard'
import PortalSessionMonitor from './PortalSessionMonitor'
import {
  loadPortalSession,
  savePortalSession,
  getPortalSessionExpSeconds,
} from './portalSession'

type View = 'loading' | 'login' | 'check-email' | 'dashboard'

export default function PortalClient() {
  const t = useTranslations('portal')
  const searchParams = useSearchParams()
  const [view, setView] = useState<View>('loading')
  const [token, setToken] = useState<string | null>(null)
  const [submittedEmail, setSubmittedEmail] = useState('')
  const [expiredNotice, setExpiredNotice] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const noticeShownRef = useRef(false)

  // Initial load: hydrate token from sessionStorage; honor ?expired=1
  useEffect(() => {
    if (searchParams?.get('expired') === '1' && !noticeShownRef.current) {
      noticeShownRef.current = true
      setExpiredNotice(true)
    }
    const stored = loadPortalSession()
    if (stored) {
      setToken(stored)
      setView('dashboard')
    } else {
      setView('login')
    }
  }, [searchParams])

  const handleUnauthorized = useCallback(() => {
    savePortalSession(null)
    setToken(null)
    setView('login')
  }, [])

  const handleLogout = useCallback(async () => {
    if (loggingOut) return
    setLoggingOut(true)
    const current = token
    try {
      if (current) {
        await fetch('/api/portal/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${current}` },
        })
      }
    } catch {
      // ignore — local cleanup happens regardless
    } finally {
      savePortalSession(null)
      setToken(null)
      setExpiredNotice(false)
      setView('login')
      setLoggingOut(false)
    }
  }, [token, loggingOut])

  const handleSessionTimeout = useCallback(() => {
    savePortalSession(null)
    setToken(null)
    setExpiredNotice(true)
    setView('login')
  }, [])

  const handleSubmitted = useCallback((email: string) => {
    setSubmittedEmail(email)
    setView('check-email')
  }, [])

  // Session expiration & inactivity TTL derived from JWT exp.
  const [inactivityMs, setInactivityMs] = useState<number | undefined>(undefined)
  const [expiresAtMs, setExpiresAtMs] = useState<number | undefined>(undefined)
  useEffect(() => {
    if (!token) {
      setInactivityMs(undefined)
      setExpiresAtMs(undefined)
      return
    }
    const exp = getPortalSessionExpSeconds(token)
    if (!exp) {
      setInactivityMs(undefined)
      setExpiresAtMs(undefined)
      return
    }
    const expMs = exp * 1000
    const remainingMs = expMs - Date.now()
    setExpiresAtMs(expMs)
    setInactivityMs(remainingMs > 0 ? remainingMs : undefined)
  }, [token])

  return (
    <div className="flex-1 min-h-dvh flex flex-col bg-background">
      <header className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-border/60 bg-background/90 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center min-w-0">
          {view === 'dashboard' && <BrandLogo height={32} />}
        </div>
        <div className="flex items-center gap-2">
          <LanguageToggle />
          <ThemeToggle />
          {view === 'dashboard' && token && (
            <button
              type="button"
              onClick={handleLogout}
              disabled={loggingOut}
              className="p-2 rounded-lg border border-border bg-background hover:bg-accent transition-colors shadow-sm flex items-center gap-1.5 disabled:opacity-50"
              aria-label={t('logout')}
              title={t('logout')}
            >
              <LogOut className="h-5 w-5 text-foreground" />
              <span className="text-xs font-medium text-foreground">{t('logout')}</span>
            </button>
          )}
        </div>
      </header>

      <div className={view === 'dashboard' ? 'flex-1 flex flex-col items-center gap-8 px-4 pb-16 pt-8' : 'flex-1 flex flex-col items-center justify-center p-4 gap-6'}>
        {view !== 'dashboard' && <BrandLogo height={56} className="mx-auto" />}

        {expiredNotice && view === 'login' && (
          <div role="status" className="w-full max-w-md rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
            {t('sessionExpired')}
          </div>
        )}

        {view === 'loading' && (
          <p className="text-muted-foreground text-sm">{t('loading')}</p>
        )}

        {view === 'login' && (
          <div className="w-full max-w-md">
            <PortalLogin onSubmitted={handleSubmitted} />
          </div>
        )}

        {view === 'check-email' && (
          <div className="w-full max-w-md">
            <PortalCheckEmail
              email={submittedEmail}
              onBack={() => setView('login')}
            />
          </div>
        )}

        {view === 'dashboard' && token && (
          <PortalDashboard token={token} onUnauthorized={handleUnauthorized} />
        )}
      </div>

      {view === 'dashboard' && token && (
        <PortalSessionMonitor
          inactivityTimeoutMs={inactivityMs}
          expiresAtMs={expiresAtMs}
          onTimeout={handleSessionTimeout}
        />
      )}
    </div>
  )
}
