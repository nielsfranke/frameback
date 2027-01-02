import { prisma } from '@/lib/db'

// Frameback: English and German only (Dutch removed; a stored 'nl' falls back to 'en')
export const SUPPORTED_LOCALES = ['en', 'de'] as const

export const LOCALE_NAMES: Record<string, string> = {
  en: 'English',
  de: 'Deutsch',
}

const LOCALE_CACHE_TTL_MS = 60_000
let cachedLocale: string | null = null
let cachedLocaleExpiresAt = 0

/** Clear the in-memory locale cache (called when admin updates language in settings). */
export function invalidateLocaleCache(): void {
  cachedLocale = null
  cachedLocaleExpiresAt = 0
}

/**
 * Get the configured language from the database (cached for 60s to avoid hitting
 * PostgreSQL on every single API request, thumbnail, and video range chunk).
 * Falls back to 'en' if not set or on error.
 */
export async function getConfiguredLocale(): Promise<string> {
  const now = Date.now()
  if (cachedLocale && now < cachedLocaleExpiresAt) {
    return cachedLocale
  }
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { language: true },
    })
    const lang = settings?.language
    const resolved = lang && (SUPPORTED_LOCALES as readonly string[]).includes(lang) ? lang : 'en'
    cachedLocale = resolved
    cachedLocaleExpiresAt = now + LOCALE_CACHE_TTL_MS
    return resolved
  } catch {
    return cachedLocale || 'en'
  }
}

/**
 * Load locale messages for server-side use (e.g., email templates).
 * Returns the full messages object for the given locale.
 */
export async function loadLocaleMessages(locale: string): Promise<Record<string, any>> {
  if (!(SUPPORTED_LOCALES as readonly string[]).includes(locale)) locale = 'en'
  try {
    return (await import(`../locales/${locale}.json`)).default
  } catch {
    return (await import('../locales/en.json')).default
  }
}

