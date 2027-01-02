'use client'

import { Moon, Sun } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

type ThemeToggleProps = {
  variant?: 'button' | 'sidebar'
  collapsed?: boolean
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Ignore storage errors (e.g., private browsing / disabled storage)
  }
}

export default function ThemeToggle({ variant = 'button', collapsed = false }: ThemeToggleProps) {
  const t = useTranslations('controls')
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  const [mounted, setMounted] = useState(false)

  const applyTheme = (themeToApply: 'light' | 'dark') => {
    if (themeToApply === 'dark') {
      document.documentElement.classList.add('dark')
    } else {
      document.documentElement.classList.remove('dark')
    }
  }

  useEffect(() => {
    setMounted(true)

    const savedTheme = readStorage('theme') as 'light' | 'dark' | null
    if (savedTheme === 'light' || savedTheme === 'dark') {
      setTheme(savedTheme)
      applyTheme(savedTheme)
    } else {
      // Root layout's inline SSR script already applied the server default theme
      const initialTheme: 'light' | 'dark' = document.documentElement.classList.contains('dark') ? 'dark' : 'light'
      setTheme(initialTheme)
    }

    // Listen for system preference changes (when user hasn't set manual override and admin default is 'auto')
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    const handleMediaChange = (e: MediaQueryListEvent) => {
      if (!readStorage('theme')) {
        const adminDefault = readStorage('adminDefaultTheme')
        if (!adminDefault || adminDefault === 'auto') {
          const newTheme = e.matches ? 'dark' : 'light'
          setTheme(newTheme)
          applyTheme(newTheme)
        }
      }
    }

    // Sync if admin updates appearance settings live
    const handleAppearanceUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ defaultTheme?: string }>).detail
      if (!detail?.defaultTheme || readStorage('theme')) return
      const resolved: 'light' | 'dark' = detail.defaultTheme === 'auto'
        ? (mediaQuery.matches ? 'dark' : 'light')
        : (detail.defaultTheme === 'dark' ? 'dark' : 'light')
      setTheme(resolved)
      applyTheme(resolved)
    }

    mediaQuery.addEventListener('change', handleMediaChange)
    window.addEventListener('appearance-settings-updated', handleAppearanceUpdate)
    return () => {
      mediaQuery.removeEventListener('change', handleMediaChange)
      window.removeEventListener('appearance-settings-updated', handleAppearanceUpdate)
    }
  }, [])

  const toggleTheme = () => {
    const newTheme = theme === 'light' ? 'dark' : 'light'
    setTheme(newTheme)
    writeStorage('theme', newTheme)
    applyTheme(newTheme)
  }

  const label = theme === 'light' ? t('switchToDark') : t('switchToLight')

  if (variant === 'sidebar') {
    const sidebarClass = `flex items-center gap-3 rounded-lg py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
      collapsed ? 'justify-center px-2' : 'w-full px-3'
    }`

    if (!mounted) {
      return (
        <button type="button" className={sidebarClass} aria-label={t('toggleTheme')}>
          <div className="h-5 w-5 shrink-0" />
        </button>
      )
    }

    return (
      <button
        type="button"
        onClick={toggleTheme}
        className={sidebarClass}
        aria-label={t('toggleTheme')}
        title={collapsed ? label : undefined}
      >
        {theme === 'light' ? (
          <Moon className="h-5 w-5 shrink-0" />
        ) : (
          <Sun className="h-5 w-5 shrink-0" />
        )}
        {!collapsed && <span className="truncate">{label}</span>}
      </button>
    )
  }

  const buttonClass = 'p-2 rounded-lg border border-border bg-background hover:bg-accent transition-colors shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'
  const iconClass = 'h-5 w-5 text-foreground'

  if (!mounted) {
    return (
      <button
        type="button"
        className={buttonClass}
        aria-label={t('toggleTheme')}
      >
        <div className="h-5 w-5" />
      </button>
    )
  }

  return (
    <button
      type="button"
      onClick={toggleTheme}
      className={buttonClass}
      aria-label={t('toggleTheme')}
      title={label}
    >
      {theme === 'light' ? (
        <Moon className={iconClass} />
      ) : (
        <Sun className={iconClass} />
      )}
    </button>
  )
}
