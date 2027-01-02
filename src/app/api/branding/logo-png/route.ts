import { NextResponse } from 'next/server'
import { getFilePath, isS3Mode } from '@/lib/storage'
import { s3DownloadFile, s3FileExists } from '@/lib/s3-storage'
import { LOGO_BUBBLE_PATH, LOGO_CORNERS_PATH } from '@/lib/app-brand'
import { prisma } from '@/lib/db'
import fs from 'fs/promises'
import sharp from 'sharp'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'


export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const STORAGE_PATH = 'branding/logo.svg'
const CACHE_PATH = 'branding/logo.png'
const DEFAULT_CACHE_PREFIX = 'branding/default-logo-'

// Accent color hex values (must match email.ts)
const ACCENT_COLOR_HEX: Record<string, string> = {
  blue: '#007AFF',
  purple: '#8B5CF6',
  green: '#22C55E',
  orange: '#F97316',
  red: '#EF4444',
  pink: '#EC4899',
  teal: '#14B8A6',
  amber: '#F59E0B',
  stone: '#9d9487',
  gold: '#DEC091',
}

/**
 * Generate default Frameback logo SVG with accent color for email clients (no CSS variables)
 */
function buildDefaultLogoSvg(accentHex: string, size: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0f1012"/>
  <g transform="translate(6.4 6.4) scale(0.8)">
    <path d="${LOGO_CORNERS_PATH}" fill="none" stroke="#ffffff" stroke-width="6" stroke-linecap="square"/>
    <path d="${LOGO_BUBBLE_PATH}" fill="${accentHex}"/>
  </g>
</svg>`
}

async function readCustomLogoSvg(): Promise<Buffer | null> {
  if (isS3Mode()) {
    try {
      if (!(await s3FileExists(STORAGE_PATH))) return null
      const stream = await s3DownloadFile(STORAGE_PATH)
      const chunks: Buffer[] = []
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      return Buffer.concat(chunks)
    } catch {
      return null
    }
  }
  try {
    return await fs.readFile(getFilePath(STORAGE_PATH))
  } catch {
    return null
  }
}

/**
 * Serve logo as PNG for email clients
 * Uses custom uploaded logo if available, otherwise generates default logo with accent color
 */
export async function GET() {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}

  try {
    if (!isS3Mode()) {
      const customLogoPath = getFilePath(STORAGE_PATH)
      let hasCustomLogo = false
      try {
        await fs.access(customLogoPath)
        hasCustomLogo = true
      } catch {
        // File doesn't exist
      }
      if (hasCustomLogo) {
        const pngPath = getFilePath(CACHE_PATH)
        try {
          const cachedPng = await fs.readFile(pngPath)
          return new NextResponse(new Uint8Array(cachedPng), {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Cache-Control': 'public, max-age=3600, must-revalidate',
            },
          })
        } catch {
          // No cached PNG
        }
      }
    }

    const customSvgData = await readCustomLogoSvg()
    if (customSvgData) {
      const pngBuffer = await sharp(customSvgData)
        .resize({ height: 88, withoutEnlargement: false })
        .png()
        .toBuffer()

      if (!isS3Mode()) {
        try {
          await fs.writeFile(getFilePath(CACHE_PATH), pngBuffer)
        } catch {
          // Ignore cache write errors
        }
      }

      return new NextResponse(new Uint8Array(pngBuffer), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=3600, must-revalidate',
        },
      })
    }

    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { accentColor: true },
    })
    const accentKey = settings?.accentColor || 'blue'
    const accentHex = ACCENT_COLOR_HEX[accentKey] || ACCENT_COLOR_HEX.blue
    
    const defaultCachePath = getFilePath(`${DEFAULT_CACHE_PREFIX}${accentKey}.png`)
    try {
      const cachedPng = await fs.readFile(defaultCachePath)
      return new NextResponse(new Uint8Array(cachedPng), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=3600, must-revalidate',
        },
      })
    } catch {
      // No cached PNG
    }

    const svgString = buildDefaultLogoSvg(accentHex, 88)
    const pngBuffer = await sharp(Buffer.from(svgString))
      .png()
      .toBuffer()

    try {
      await fs.writeFile(defaultCachePath, pngBuffer)
    } catch {
      // Ignore cache write errors
    }

    return new NextResponse(new Uint8Array(pngBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=3600, must-revalidate',
      },
    })
  } catch (error) {
    logError('[BRANDING:LOGO-PNG] Error:', error)
    return NextResponse.json({ error: settingsMessages.failedToGenerateLogo || 'Failed to generate logo' }, { status: 500 })
  }
}
