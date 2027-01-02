import { prisma } from '@/lib/db'
import { LOGO_BUBBLE_PATH, LOGO_CORNERS_PATH } from '@/lib/app-brand'
import { ACCENT_COLORS, isAccentColorKey } from '@/lib/accent-colors'

export async function getAccentColor(): Promise<string> {
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { accentColor: true },
    })
    const key = settings?.accentColor
    const preset = key && isAccentColorKey(key) ? ACCENT_COLORS[key] : ACCENT_COLORS.blue
    return `hsl(${preset.light})`
  } catch {
    return `hsl(${ACCENT_COLORS.blue.light})`
  }
}

export function buildLogoSvg(accentColor: string, size: number): string {
  // Frameback logo (concept 1): frame corners + speech bubble on a rounded tile
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">
  <style>
    :root { --logo-bg: #0f1012; --logo-fg: #ffffff; }
    @media (prefers-color-scheme: dark) { :root { --logo-bg: #f5f7fb; --logo-fg: #0f1012; } }
  </style>
  <rect width="64" height="64" rx="14" fill="var(--logo-bg)"/>
  <g transform="translate(6.4 6.4) scale(0.8)">
    <path d="${LOGO_CORNERS_PATH}" fill="none" stroke="var(--logo-fg)" stroke-width="6" stroke-linecap="square"/>
    <path d="${LOGO_BUBBLE_PATH}" fill="${accentColor}"/>
  </g>
</svg>`
}
