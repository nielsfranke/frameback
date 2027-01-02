import { describe, it, expect, afterEach, vi } from 'vitest'

vi.hoisted(() => {
  process.env.SKIP_ENV_VALIDATION = '1'
})

import { resolveSingleUploadTarget } from '@/lib/s3-upload-auth'
import { validateAndSanitizeWatermarkText } from '@/lib/ffmpeg'
import { sanitizeFilename, validateAssetFile, validateUploadedFile } from '@/lib/file-validation'
import { getFilePath } from '@/lib/storage'
import { viewerCookieName } from '@/lib/comment-ownership'
import { replacePlaceholders } from '@/lib/email-template-system'
import { processTemplateContent, processButtonSyntax, sanitizeSubjectValues, getEmailBrand } from '@/lib/email'
import { isBlockedSsrfHost, isSafePushEndpoint, notificationUrlSchema } from '@/lib/validation'
import { generateICalFeed } from '@/lib/ical'
import { ACCENT_COLORS, isAccentColorKey } from '@/lib/accent-colors'
import { encrypt, decrypt } from '@/lib/encryption'
import { invalidateLocaleCache } from '@/i18n/locale'

describe('Paket 1: resolveSingleUploadTarget', () => {
  it('accepts exactly one target identifier', () => {
    expect(resolveSingleUploadTarget({ videoId: 'v1' })).toEqual({ kind: 'video', id: 'v1' })
    expect(resolveSingleUploadTarget({ assetId: 'a1' })).toEqual({ kind: 'asset', id: 'a1' })
    expect(resolveSingleUploadTarget({ projectUploadId: 'u1' })).toEqual({ kind: 'projectUpload', id: 'u1' })
    expect(resolveSingleUploadTarget({ photoId: 'p1' })).toEqual({ kind: 'photo', id: 'p1' })
  })

  it('rejects empty targets and mixed targets (IDOR precedence mismatch)', () => {
    expect(resolveSingleUploadTarget({})).toBeNull()
    expect(resolveSingleUploadTarget({ projectUploadId: 'u1', assetId: 'foreign-asset' })).toBeNull()
    expect(resolveSingleUploadTarget({ videoId: 'v1', assetId: 'a1' })).toBeNull()
    expect(resolveSingleUploadTarget({ photoId: 'p1', projectUploadId: 'u1' })).toBeNull()
  })
})

describe('Paket 2: viewerCookieName HTTPS_ENABLED parity', () => {
  const originalHttps = process.env.HTTPS_ENABLED
  afterEach(() => {
    if (originalHttps === undefined) delete process.env.HTTPS_ENABLED
    else process.env.HTTPS_ENABLED = originalHttps
  })

  it('uses __Host- prefix for both HTTPS_ENABLED=true and HTTPS_ENABLED=1', () => {
    process.env.HTTPS_ENABLED = 'true'
    expect(viewerCookieName()).toBe('__Host-vt_viewer')
    process.env.HTTPS_ENABLED = '1'
    expect(viewerCookieName()).toBe('__Host-vt_viewer')
    process.env.HTTPS_ENABLED = 'false'
    expect(viewerCookieName()).toBe('vt_viewer')
  })
})

describe('Paket 3: validateAndSanitizeWatermarkText', () => {
  it('allows German umlauts, punctuation, and truncates long titles instead of throwing', () => {
    const title = 'PREVIEW-Müller & Söhne: Frühjahr 2026 (Großaufnahme) – v1'
    expect(validateAndSanitizeWatermarkText(title)).toBe(title)

    const veryLong = 'PREVIEW-' + 'Ä'.repeat(150) + '-v1'
    const sanitized = validateAndSanitizeWatermarkText(veryLong)
    expect(sanitized.length).toBeLessThanOrEqual(100)
    expect(sanitized.startsWith('PREVIEW-Ä')).toBe(true)
  })

  it('strips control characters and newlines and falls back to PREVIEW if empty', () => {
    expect(validateAndSanitizeWatermarkText("Line1\nLine2\r\t\x00End")).toBe('Line1 Line2 End')
    expect(validateAndSanitizeWatermarkText('   \n\t  ')).toBe('PREVIEW')
  })
})

describe('Paket 3: file-validation and storage path guards', () => {
  it('bounds sanitizeFilename length to <= 255 even without dots or with huge extension', () => {
    expect(sanitizeFilename('a'.repeat(400)).length).toBeLessThanOrEqual(255)
    expect(sanitizeFilename('file.' + 'x'.repeat(300)).length).toBeLessThanOrEqual(255)
    const normalLong = 'a'.repeat(300) + '.mp4'
    const safe = sanitizeFilename(normalLong)
    expect(safe.length).toBe(255)
    expect(safe.endsWith('.mp4')).toBe(true)
  })

  it('blocks unknown extensions sent as application/octet-stream while allowing synced formats', () => {
    expect(validateAssetFile('payload.py', 'application/octet-stream').valid).toBe(false)
    expect(validateAssetFile('library.dll', 'application/octet-stream').valid).toBe(false)
    expect(validateAssetFile('artwork.psd', 'application/octet-stream').valid).toBe(true)
    expect(validateAssetFile('timeline.fcpxml', 'application/octet-stream').valid).toBe(true)
  })

  it('rejects storage root, traversal, encoded traversal, and reserved .tus-tmp paths', () => {
    expect(() => getFilePath('')).toThrow()
    expect(() => getFilePath('.')).toThrow()
    expect(() => getFilePath('../etc/passwd')).toThrow()
    expect(() => getFilePath('projects/%2e%2e/secret')).toThrow()
    expect(() => getFilePath('.tus-tmp/abc')).toThrow()
    expect(getFilePath('projects/p1/video_100%25.mp4')).toContain('projects/p1/video_100%25.mp4')
  })
})

describe('Paket A: file-type v22 MIME compatibility', () => {
  it('accepts file-type v22 MIME types for video and asset formats', () => {
    expect(validateUploadedFile('clip.mkv', 'video/matroska', 1024).valid).toBe(true)
    expect(validateUploadedFile('clip.avi', 'video/vnd.avi', 1024).valid).toBe(true)
    expect(validateAssetFile('clip.mkv', 'video/matroska', 'video').valid).toBe(true)
    expect(validateAssetFile('clip.mxf', 'application/mxf', 'video').valid).toBe(true)
    expect(validateAssetFile('voice.m4a', 'audio/x-m4a', 'audio').valid).toBe(true)
    expect(validateAssetFile('track.wma', 'audio/x-ms-asf', 'audio').valid).toBe(true)
    expect(validateAssetFile('logo.eps', 'application/eps', 'image').valid).toBe(true)
    expect(validateAssetFile('brief.doc', 'application/x-cfb', 'document').valid).toBe(true)
  })
})

describe('Paket A: Email injection, $-pattern corruption & subject sanitization', () => {
  it('replaces placeholders in a single pass without expanding secondary tokens or $-patterns', () => {
    const out = replacePlaceholders('Comment: {{COMMENT_CONTENT}} | Pass: {{PASSWORD}}', {
      '{{COMMENT_CONTENT}}': 'Look at {{PASSWORD}}',
      '{{PASSWORD}}': 'p$&a$$w$0rd',
    })
    expect(out).toBe('Comment: Look at {{PASSWORD}} | Pass: p$&a$$w$0rd')
  })

  it('blocks {{BUTTON:...}} injection from user comments and blocks javascript: URLs', () => {
    const brand = getEmailBrand('blue')
    const template = '<p>{{COMMENT_CONTENT}}</p>{{BUTTON:Open:{{SHARE_URL}}}}'
    const html = processTemplateContent(
      template,
      {
        '{{COMMENT_CONTENT}}': 'Click {{BUTTON:Reset:https://evil.example}} now',
        '{{SHARE_URL}}': 'https://review.example.com/share/abc',
      },
      brand
    )
    expect(html).not.toContain('href="https://evil.example"')
    expect(html).toContain('href="https://review.example.com/share/abc"')

    const jsButton = processButtonSyntax('{{BUTTON:Click:javascript:alert(1)}}', brand)
    expect(jsButton).not.toContain('javascript:')
    expect(jsButton).toContain('href="#"')
  })

  it('preserves &, quotes in subject values while stripping CRLF', () => {
    const sanitized = sanitizeSubjectValues({
      '{{PROJECT_TITLE}}': "Müller & Söhne's \"Cut\"\r\nBcc: evil@example.com",
    })
    expect(sanitized['{{PROJECT_TITLE}}']).toBe('Müller & Söhne\'s "Cut" Bcc: evil@example.com')
  })
})

describe('Paket A: SSRF host & push endpoint validation', () => {
  it('blocks metadata IPs including IPv4-mapped IPv6 and integer encodings', () => {
    expect(isBlockedSsrfHost('169.254.169.254')).toBe(true)
    expect(isBlockedSsrfHost('[::ffff:169.254.169.254]')).toBe(true)
    expect(isBlockedSsrfHost('[::ffff:a9fe:a9fe]')).toBe(true)
    expect(isBlockedSsrfHost('2852039166')).toBe(true)
    expect(isBlockedSsrfHost('100.100.100.200')).toBe(true)
    expect(isBlockedSsrfHost('fd00:ec2::254')).toBe(true)
    // Self-hosted LAN notification servers stay allowed for Gotify/NTFY
    expect(notificationUrlSchema.safeParse('http://192.168.1.10:8080').success).toBe(true)
    expect(notificationUrlSchema.safeParse('http://[::ffff:169.254.169.254]/latest').success).toBe(false)
  })

  it('requires public HTTPS endpoints for Web Push subscriptions', () => {
    expect(isSafePushEndpoint('https://fcm.googleapis.com/fcm/send/abc123')).toBe(true)
    expect(isSafePushEndpoint('http://fcm.googleapis.com/fcm/send/abc123')).toBe(false)
    expect(isSafePushEndpoint('https://127.0.0.1/push')).toBe(false)
    expect(isSafePushEndpoint('https://192.168.1.5/push')).toBe(false)
    expect(isSafePushEndpoint('https://169.254.169.254/latest')).toBe(false)
    expect(isSafePushEndpoint('https://[::ffff:169.254.169.254]/latest')).toBe(false)
  })
})

describe('Paket B: iCal feed escaping & UTC DTEND', () => {
  it('escapes CR/LF in titles and advances DTEND by 1 UTC day', () => {
    const ics = generateICalFeed(
      [
        {
          id: 'p1',
          title: 'Line1\r\nSUMMARY:Injected',
          dueDate: new Date('2026-03-28T00:00:00.000Z'),
          status: 'IN_REVIEW',
          updatedAt: new Date('2026-03-20T12:00:00.000Z'),
        },
      ],
      'https://frameback.example.com'
    )
    expect(ics).toContain('SUMMARY:Line1\\nSUMMARY:Injected')
    expect(ics).not.toContain('\r\nSUMMARY:Injected')
    expect(ics).toContain('DTSTART;VALUE=DATE:20260328')
    expect(ics).toContain('DTEND;VALUE=DATE:20260329')
  })
})

function hslToRelativeLuminance(hsl: string): number {
  const [hStr, sStr, lStr] = hsl.trim().split(/\s+/)
  const h = Number.parseFloat(hStr) / 360
  const s = Number.parseFloat(sStr) / 100
  const l = Number.parseFloat(lStr) / 100

  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t
    if (tt < 0) tt += 1
    if (tt > 1) tt -= 1
    if (tt < 1 / 6) return p + (q - p) * 6 * tt
    if (tt < 1 / 2) return q
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6
    return p
  }

  let r: number
  let g: number
  let b: number
  if (s === 0) {
    r = g = b = l
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s
    const p = 2 * l - q
    r = hue2rgb(p, q, h + 1 / 3)
    g = hue2rgb(p, q, h)
    b = hue2rgb(p, q, h - 1 / 3)
  }

  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

function contrastRatio(hslA: string, hslB: string): number {
  const l1 = hslToRelativeLuminance(hslA)
  const l2 = hslToRelativeLuminance(hslB)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

describe('Paket D & E: Accent palette WCAG AA contrast & centralization', () => {
  it('ensures every accent preset meets WCAG AA (>= 4.5:1) in both light and dark modes', () => {
    for (const [key, preset] of Object.entries(ACCENT_COLORS)) {
      expect(isAccentColorKey(key)).toBe(true)
      const lightButtonContrast = contrastRatio(preset.light, preset.lightFg)
      const darkButtonContrast = contrastRatio(preset.dark, preset.darkFg)
      const darkCardContrast = contrastRatio(preset.dark, '0 0% 12%')
      expect(lightButtonContrast, `${key} light button contrast`).toBeGreaterThanOrEqual(4.5)
      expect(darkButtonContrast, `${key} dark button contrast`).toBeGreaterThanOrEqual(4.5)
      expect(darkCardContrast, `${key} dark card contrast`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('uses centralized ACCENT_COLORS hex in email branding', () => {
    expect(getEmailBrand('gold').accent).toBe(ACCENT_COLORS.gold.preview)
    expect(getEmailBrand('nonexistent').accent).toBe(ACCENT_COLORS.blue.preview)
  })
})

describe('Paket D: Cached scrypt encryption & locale cache invalidation', () => {
  const originalKey = process.env.ENCRYPTION_KEY
  afterEach(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = originalKey
  })

  it('round-trips encrypt/decrypt cleanly using the cached derived key', () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(32)
    const c1 = encrypt('super-secret-value')
    const c2 = encrypt('super-secret-value')
    expect(c1).not.toBe(c2) // unique random IVs
    expect(decrypt(c1)).toBe('super-secret-value')
    expect(decrypt(c2)).toBe('super-secret-value')
    expect(() => invalidateLocaleCache()).not.toThrow()
  })
})
