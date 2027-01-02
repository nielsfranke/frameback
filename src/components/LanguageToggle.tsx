'use client'

import { Globe } from 'lucide-react'
import { useEffect, useState, useCallback, useRef } from 'react'
import { useLocale } from 'next-intl'

interface LocaleOption {
  code: string
  name: string
}

interface LanguageToggleProps {
  onChange?: (locale: string) => void

}

export default function LanguageToggle({ onChange }: LanguageToggleProps) {
  const activeLocale = useLocale()
  const [locale, setLocale] = useState<string>(activeLocale || 'en')
  const [availableLocales, setAvailableLocales] = useState<LocaleOption[]>([])
  const [mounted, setMounted] = useState(false)
  const activeLocaleRef = useRef(activeLocale)
  useEffect(() => {
    activeLocaleRef.current = activeLocale
  }, [activeLocale])

  const fetchLanguageSettings = useCallback(async (): Promise<{ defaultLanguage: string; locales: LocaleOption[] }> => {
    try {
      const response = await fetch('/api/settings/language')
      if (response.ok) {
        const data = await response.json()
        const locales: LocaleOption[] = data.availableLocales || []
        setAvailableLocales(locales)
        return { defaultLanguage: data.defaultLanguage || 'en', locales }
      }
    } catch {
      // Fallback
    }
    return { defaultLanguage: 'en', locales: [] }
  }, [])

  useEffect(() => {
    setMounted(true)

    async function init() {
      const { defaultLanguage, locales } = await fetchLanguageSettings()

      const applyInitial = (target: string) => {
        setLocale(target)
        onChange?.(target)
        if (target !== activeLocaleRef.current) {
          window.dispatchEvent(new CustomEvent('shareLocaleChange', { detail: target }))
        }
      }

      // Priority: localStorage > browser language > admin default
      let saved: string | null = null
      try { saved = localStorage.getItem('shareLanguage') } catch {}
      if (saved && locales.some(l => l.code === saved)) {
        applyInitial(saved)
        return
      }

      // Auto-detect from browser language
      const browserLang = navigator.language?.split('-')[0] || 'en'
      if (locales.some(l => l.code === browserLang)) {
        applyInitial(browserLang)
        return
      }

      // Fall back to admin default
      applyInitial(defaultLanguage)
    }

    init()
  }, [fetchLanguageSettings, onChange])

  const cycleLanguage = () => {
    if (availableLocales.length <= 1) return

    const currentIndex = availableLocales.findIndex(l => l.code === locale)
    const nextIndex = (currentIndex + 1) % availableLocales.length
    const nextLocale = availableLocales[nextIndex].code

    setLocale(nextLocale)
    try { localStorage.setItem('shareLanguage', nextLocale) } catch {}
    onChange?.(nextLocale)

    // Dispatch event for ShareLocaleProvider to pick up
    window.dispatchEvent(new CustomEvent('shareLocaleChange', { detail: nextLocale }))
  }

  // Don't render if only one locale available
  if (!mounted || availableLocales.length <= 1) {
    return null
  }

  const currentLocale = availableLocales.find(l => l.code === locale)
  const label = currentLocale?.code?.toUpperCase() || 'EN'

  return (
    <button
      type="button"
      onClick={cycleLanguage}
      className="p-2 rounded-lg border border-border bg-background hover:bg-accent hover:text-accent-foreground transition-colors shadow-sm flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      aria-label={currentLocale?.name || label}
      title={currentLocale?.name || label}
    >
      <Globe className="h-5 w-5 text-foreground" aria-hidden="true" />
      <span className="text-xs font-medium text-foreground">{label}</span>
    </button>
  )
}
