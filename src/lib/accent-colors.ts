export type AccentColorKey =
  | 'blue'
  | 'purple'
  | 'green'
  | 'orange'
  | 'red'
  | 'pink'
  | 'teal'
  | 'amber'
  | 'stone'
  | 'gold'

export interface AccentColorPreset {
  name: string
  /** Light-mode HSL (calibrated for >= 4.5:1 WCAG AA contrast with lightFg and on white cards) */
  light: string
  lightFg: string
  /** Dark-mode HSL (calibrated for >= 4.5:1 WCAG AA contrast with darkFg and on dark cards) */
  dark: string
  darkFg: string
  /** Preview hex swatch (also used for email branding) */
  preview: string
}

export const ACCENT_COLORS: Record<AccentColorKey, AccentColorPreset> = {
  blue: {
    name: 'Blue',
    light: '211 100% 42%',
    lightFg: '0 0% 100%',
    dark: '209 100% 62%',
    darkFg: '220 17% 7%',
    preview: '#0067D6',
  },
  purple: {
    name: 'Purple',
    light: '262 76% 52%',
    lightFg: '0 0% 100%',
    dark: '262 83% 70%',
    darkFg: '220 17% 7%',
    preview: '#6D28D9',
  },
  green: {
    name: 'Green',
    light: '145 68% 30%',
    lightFg: '0 0% 100%',
    dark: '145 63% 52%',
    darkFg: '220 17% 7%',
    preview: '#188042',
  },
  orange: {
    name: 'Orange',
    light: '24 95% 38%',
    lightFg: '0 0% 100%',
    dark: '25 95% 60%',
    darkFg: '220 17% 7%',
    preview: '#BE4B05',
  },
  red: {
    name: 'Red',
    light: '0 76% 46%',
    lightFg: '0 0% 100%',
    dark: '0 84% 66%',
    darkFg: '220 17% 7%',
    preview: '#CF1C1C',
  },
  pink: {
    name: 'Pink',
    light: '330 78% 43%',
    lightFg: '0 0% 100%',
    dark: '330 81% 67%',
    darkFg: '220 17% 7%',
    preview: '#C3186D',
  },
  teal: {
    name: 'Teal',
    light: '173 80% 27%',
    lightFg: '0 0% 100%',
    dark: '173 76% 50%',
    darkFg: '220 17% 7%',
    preview: '#0E7C70',
  },
  amber: {
    name: 'Amber',
    light: '36 96% 33%',
    lightFg: '0 0% 100%',
    dark: '38 92% 58%',
    darkFg: '220 17% 7%',
    preview: '#A66203',
  },
  stone: {
    name: 'Stone',
    light: '30 14% 40%',
    lightFg: '0 0% 100%',
    dark: '30 14% 64%',
    darkFg: '220 17% 7%',
    preview: '#756657',
  },
  gold: {
    name: 'Gold',
    light: '37 64% 36%',
    lightFg: '0 0% 100%',
    dark: '37 56% 70%',
    darkFg: '220 17% 7%',
    preview: '#966A22',
  },
}

export function isAccentColorKey(value: string): value is AccentColorKey {
  return value in ACCENT_COLORS
}

export function applyAccentCssVars(root: HTMLElement, colorKey: AccentColorKey) {
  const color = ACCENT_COLORS[colorKey] || ACCENT_COLORS.blue
  const isDark = root.classList.contains('dark')
  const hslValue = isDark ? color.dark : color.light
  const fgValue = isDark ? color.darkFg : color.lightFg
  const [h, s] = hslValue.split(' ')

  root.style.setProperty('--primary', hslValue)
  root.style.setProperty('--primary-foreground', fgValue)
  root.style.setProperty('--ring', hslValue)
  root.style.setProperty('--accent-foreground', hslValue)
  root.style.setProperty('--primary-visible', isDark ? `${h} ${s} 20%` : `${h} ${s} 94%`)
}
