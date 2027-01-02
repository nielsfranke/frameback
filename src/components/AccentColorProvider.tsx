'use client'

import { useEffect, useRef } from 'react'
import { applyAccentCssVars, isAccentColorKey, type AccentColorKey } from '@/lib/accent-colors'

interface AccentColorProviderProps {
  initialAccentColor?: AccentColorKey
  initialDefaultTheme?: string
}

function applyDefaultTheme(defaultTheme: string) {
  const root = document.documentElement
  if (defaultTheme === 'dark') {
    root.classList.add('dark')
  } else if (defaultTheme === 'light') {
    root.classList.remove('dark')
  } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
    root.classList.add('dark')
  } else {
    root.classList.remove('dark')
  }
}

/**
 * Keeps accent CSS variables synced with light/dark mode toggles and live admin
 * settings updates without firing redundant /api/settings/theme fetches on every mount.
 */
export function AccentColorProvider({
  initialAccentColor = 'blue',
  initialDefaultTheme = 'auto',
}: AccentColorProviderProps) {
  const currentAccentRef = useRef<AccentColorKey>(initialAccentColor)

  useEffect(() => {
    currentAccentRef.current = initialAccentColor
    const root = document.documentElement
    applyAccentCssVars(root, initialAccentColor)

    try {
      localStorage.setItem('adminAccentColor', initialAccentColor)
      localStorage.setItem('adminDefaultTheme', initialDefaultTheme)
      if (!localStorage.getItem('theme')) {
        applyDefaultTheme(initialDefaultTheme)
      }
    } catch {
      // ignore storage errors in restricted contexts
    }

    // Recompute primary/foreground whenever dark class toggles; properly disconnect on cleanup
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.attributeName === 'class') {
          applyAccentCssVars(root, currentAccentRef.current)
        }
      }
    })
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })

    // Allow Settings page to apply newly saved appearance immediately without hard reload
    const handleSettingsUpdate = (e: Event) => {
      const detail = (e as CustomEvent<{ accentColor?: string; defaultTheme?: string }>).detail
      if (detail?.accentColor && isAccentColorKey(detail.accentColor)) {
        currentAccentRef.current = detail.accentColor
        applyAccentCssVars(root, detail.accentColor)
        try { localStorage.setItem('adminAccentColor', detail.accentColor) } catch {}
      }
      if (detail?.defaultTheme) {
        try {
          localStorage.setItem('adminDefaultTheme', detail.defaultTheme)
          if (!localStorage.getItem('theme')) {
            applyDefaultTheme(detail.defaultTheme)
          }
        } catch {}
      }
    }
    window.addEventListener('appearance-settings-updated', handleSettingsUpdate)

    return () => {
      observer.disconnect()
      window.removeEventListener('appearance-settings-updated', handleSettingsUpdate)
    }
  }, [initialAccentColor, initialDefaultTheme])

  return null
}
