import { describe, it, expect, afterEach, vi } from 'vitest'

vi.hoisted(() => {
  process.env.SKIP_ENV_VALIDATION = '1'
})

import { resolveSingleUploadTarget } from '@/lib/s3-upload-auth'
import { validateAndSanitizeWatermarkText } from '@/lib/ffmpeg'
import { sanitizeFilename, validateAssetFile } from '@/lib/file-validation'
import { getFilePath } from '@/lib/storage'
import { viewerCookieName } from '@/lib/comment-ownership'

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
