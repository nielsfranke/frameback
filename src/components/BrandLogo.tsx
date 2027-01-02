'use client'

import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { APP_NAME } from '@/lib/app-brand'
import LogoMark from './LogoMark'

type BrandLogoProps = {
  size?: number // legacy square size
  height?: number // preferred height; width auto for custom SVGs
  maxWidth?: number | string // caps wide logos; defaults to 3x the height
  className?: string
  ariaHidden?: boolean
}

/**
 * Displays custom uploaded SVG logo when configured, otherwise falls back to LogoMark.
 * Fetches brandingLogoPath from /api/settings/theme (cached in localStorage).
 */
function BrandLogo({ size = 64, height, maxWidth, className, ariaHidden = false }: BrandLogoProps) {
  const [logoUrl, setLogoUrl] = useState<string | null>(null)
  const resolvedHeight = height || size
  const resolvedMaxWidth = typeof maxWidth === 'number' ? `${maxWidth}px` : maxWidth || `${resolvedHeight * 3}px`

  useEffect(() => {
    try {
      const cached = typeof window !== 'undefined' ? localStorage.getItem('brandingLogoUrl') : null
      if (cached) setLogoUrl(cached)
    } catch {
      // Ignore storage errors
    }

    const controller = new AbortController()
    fetch('/api/settings/theme', { signal: controller.signal })
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (!data) return
        if (data.brandingLogoPath) {
          const url = '/api/branding/logo'
          setLogoUrl(url)
          try { localStorage.setItem('brandingLogoUrl', url) } catch {}
        } else {
          setLogoUrl(null)
          try { localStorage.removeItem('brandingLogoUrl') } catch {}
        }
      })
      .catch(() => {})

    return () => controller.abort()
  }, [])

  if (logoUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={logoUrl}
        alt={ariaHidden ? '' : APP_NAME}
        height={resolvedHeight}
        // object-contain keeps the aspect ratio when maxWidth clamps a wide logo.
        style={{ height: `${resolvedHeight}px`, width: 'auto', maxWidth: resolvedMaxWidth, objectFit: 'contain' }}
        className={cn('shrink-0', className)}
        aria-hidden={ariaHidden}
      />
    )
  }

  return <LogoMark size={resolvedHeight} className={className} ariaHidden={ariaHidden} />
}

export default BrandLogo
