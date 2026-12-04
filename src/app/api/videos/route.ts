import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { createVersion } from '@/lib/review'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { sanitizeFilename, validateUploadedFile } from '@/lib/file-validation'
import { getRateLimitSettings } from '@/lib/settings'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'




// Prevent static generation for this route
export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  // SECURITY: Require admin authentication
  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limiting: configurable video uploads per hour
  const { videoUploadRateLimit } = await getRateLimitSettings()
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 60 * 1000, // 1 hour
    maxRequests: videoUploadRateLimit,
    message: videoMessages.tooManyVideoUploads || 'Too many video uploads. Please try again later.'
  }, 'upload-video')
  if (rateLimitResult) return rateLimitResult

  try {
    const body = await request.json()
    const { projectId, versionLabel, originalFileName, originalFileSize, name, mimeType } = body

    // Validate required fields
    if (!name || !name.trim()) {
  return NextResponse.json({ error: videoMessages.videoNameRequired || 'Video name is required' }, { status: 400 })
    }

    const videoName = name.trim()

    // Validate uploaded file
    const fileValidation = validateUploadedFile(
      originalFileName || 'upload.mp4',
      mimeType || 'video/mp4',
      originalFileSize || 0
    )

    if (!fileValidation.valid) {
      return NextResponse.json(
        { error: fileValidation.error || 'Invalid file' },
        { status: 400 }
      )
    }

    if (!Number.isSafeInteger(originalFileSize) || originalFileSize <= 0) {
      return NextResponse.json(
        { error: videoMessages.invalidFileSize || 'Invalid file size' },
        { status: 400 }
      )
    }

    const sanitizedOriginalFileName = fileValidation.sanitizedFilename || sanitizeFilename(originalFileName || 'upload.mp4')

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        enableRevisions: true,
        maxRevisions: true,
      },
    })

    if (!project) {
      return NextResponse.json({ error: videoMessages.projectNotFoundApi || 'Project not found' }, { status: 404 })
    }

    // Check if revisions are enabled and validate (per-video tracking)
    if (project.enableRevisions && project.maxRevisions > 0) {
      const existingVersionCount = await prisma.video.count({
        where: { projectId, name: videoName },
      })

      if (existingVersionCount >= project.maxRevisions) {
        return NextResponse.json(
          { error: (videoMessages.maxRevisionsExceeded || 'Maximum revisions ({maxRevisions}) exceeded for this video').replace('{maxRevisions}', String(project.maxRevisions)) },
          { status: 400 }
        )
      }
    }

    // Create video record (Frameback: version number allocated under the group lock, so
    // concurrent uploads of the same video never get the same number).
    const video = await createVersion({
      projectId,
      name: videoName,
      versionLabel: versionLabel || null,
      data: {
        originalFileName,
        originalFileSize: BigInt(originalFileSize),
        originalStoragePath: `projects/${projectId}/videos/original-${Date.now()}-${sanitizedOriginalFileName}`,
        status: 'UPLOADING',
        duration: 0,
        width: 0,
        height: 0,
      },
    })

    // Return videoId - TUS will handle upload directly
    return NextResponse.json({
      videoId: video.id,
    })
  } catch (error) {
    logError('Error creating video:', error)
    return NextResponse.json({ error: videoMessages.failedToCreateVideo || 'Failed to create video' }, { status: 500 })
  }
}
