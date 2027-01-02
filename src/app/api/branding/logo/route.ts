import { NextResponse } from 'next/server'
import { getFilePath, isS3Mode } from '@/lib/storage'
import { s3DownloadFile, s3FileExists } from '@/lib/s3-storage'
import fs from 'fs/promises'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const STORAGE_PATH = 'branding/logo.svg'

const SVG_HEADERS = {
  'Content-Type': 'image/svg+xml',
  'Cache-Control': 'public, max-age=300, must-revalidate',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
}

async function streamToBuffer(stream: AsyncIterable<Buffer | Uint8Array | string>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export async function GET() {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}

  try {
    if (isS3Mode()) {
      const exists = await s3FileExists(STORAGE_PATH)
      if (!exists) {
        return NextResponse.json({ error: settingsMessages.logoNotFound || 'Logo not found' }, { status: 404 })
      }
      const stream = await s3DownloadFile(STORAGE_PATH)
      const data = await streamToBuffer(stream)
      return new NextResponse(new Uint8Array(data), { status: 200, headers: SVG_HEADERS })
    }

    const filePath = getFilePath(STORAGE_PATH)
    const data = await fs.readFile(filePath)
    return new NextResponse(new Uint8Array(data), { status: 200, headers: SVG_HEADERS })
  } catch {
    return NextResponse.json({ error: settingsMessages.logoNotFound || 'Logo not found' }, { status: 404 })
  }
}
