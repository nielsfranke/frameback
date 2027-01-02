import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import { adminUpdateVersion, ReviewError } from '@/lib/review'

export const runtime = 'nodejs'




export async function PATCH(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limiting: 60 requests per minute for batch operations
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 60,
    message: videoMessages.tooManyBatchOperations || 'Too many batch operations. Please slow down.'
  }, 'admin-batch-ops')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    const body = await request.json()
    const { videoIds, name } = body

    if (!Array.isArray(videoIds) || videoIds.length === 0) {
      return NextResponse.json(
        { error: videoMessages.invalidBatchRequest || 'Invalid request' },
        { status: 400 }
      )
    }

    // Batch size limit: max 100 items
    if (videoIds.length > 100) {
      return NextResponse.json(
        { error: videoMessages.batchSizeLimitExceeded || 'Batch size limit exceeded' },
        { status: 400 }
      )
    }

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return NextResponse.json(
        { error: videoMessages.invalidBatchName || 'name must be a non-empty string' },
        { status: 400 }
      )
    }

    // Update all videos atomically in ONE transaction so a VERSION_CONFLICT on item N
    // rolls back items 1..N-1 instead of splitting version groups in half.
    const trimmedName = name.trim()
    const uniqueIds = Array.from(new Set(videoIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
    let updatedCount = 0
    try {
      updatedCount = await prisma.$transaction(async (tx) => {
        let count = 0
        for (const id of uniqueIds) {
          try {
            await adminUpdateVersion({ videoId: id, name: trimmedName }, tx)
            count++
          } catch (err) {
            if (err instanceof ReviewError && err.code === 'VIDEO_NOT_FOUND') continue
            throw err
          }
        }
        return count
      })
    } catch (err) {
      if (err instanceof ReviewError && err.code === 'VERSION_CONFLICT') {
        return NextResponse.json({ error: err.message }, { status: 409 })
      }
      throw err
    }

    return NextResponse.json({
      success: true,
      updated: updatedCount
    })
  } catch (error) {
    logError('Error batch updating videos:', error)
    return NextResponse.json(
      { error: videoMessages.failedToUpdateVideosBatch || 'Failed to update videos' },
      { status: 500 }
    )
  }
}
