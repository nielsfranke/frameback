import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { ReviewError, adminUpdateVersion } from '@/lib/review'
import { deleteFile } from '@/lib/storage'
import { requireApiAdmin } from '@/lib/auth'
import { getAutoApproveProject } from '@/lib/settings'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError, logMessage } from '@/lib/logging'

export const runtime = 'nodejs'




// GET /api/videos/[id] - Get video status (for polling during processing)
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 120, // Allow 2 requests per second for polling
    message: videoMessages.tooManyVideoStatusRequests || 'Too many video status requests. Please slow down.',
  }, 'video-status')
  if (rateLimitResult) return rateLimitResult

  try {
    const { id } = await params
    
    const video = await prisma.video.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        status: true,
        processingProgress: true,
        processingError: true,
        duration: true,
        width: true,
        height: true,
      }
    })

    if (!video) {
  return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    return NextResponse.json(video)
  } catch (error) {
    logError('Error fetching video status:', error)
    return NextResponse.json(
      { error: videoMessages.failedToFetchVideoStatus || 'Failed to fetch video status' },
      { status: 500 }
    )
  }
}

async function checkAllVideosApproved(projectId: string): Promise<boolean> {
  const allVideos = await prisma.video.findMany({
    where: { projectId },
    select: { approved: true, name: true }
  })

  const videosByName = allVideos.reduce((acc: Record<string, any[]>, video) => {
    if (!acc[video.name]) acc[video.name] = []
    acc[video.name].push(video)
    return acc
  }, {})

  return Object.values(videosByName).every((versions: any[]) =>
    versions.some(v => v.approved)
  )
}

async function updateProjectStatus(
  projectId: string,
  videoId: string,
  approved: boolean,
  currentStatus: string
): Promise<void> {
  const autoApprove = await getAutoApproveProject()

  if (approved && autoApprove) {
    // Only auto-approve projects currently IN_REVIEW (never reactivate ARCHIVED or SHARE_ONLY)
    const allApproved = await checkAllVideosApproved(projectId)
    if (allApproved) {
      await prisma.project.updateMany({
        where: { id: projectId, status: 'IN_REVIEW' },
        data: {
          status: 'APPROVED',
          approvedAt: new Date(),
          approvedVideoId: videoId
        }
      })
    }
  } else if (!approved && currentStatus === 'APPROVED') {
    await prisma.project.updateMany({
      where: { id: projectId, status: 'APPROVED' },
      data: {
        status: 'IN_REVIEW',
        approvedAt: null,
        approvedVideoId: null
      }
    })
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 60,
    message: videoMessages.tooManyVideoUpdateRequests || 'Too many video update requests. Please slow down.',
  }, 'video-update')
  if (rateLimitResult) return rateLimitResult

  try {
    const { id } = await params
    const body = await request.json()
    const { approved, name, versionLabel } = body

    if (approved !== undefined && typeof approved !== 'boolean') {
      return NextResponse.json(
        { error: videoMessages.invalidApprovedBoolean || 'Invalid request: approved must be a boolean' },
        { status: 400 }
      )
    }

    if (name !== undefined && (!name || typeof name !== 'string' || name.trim().length === 0)) {
      return NextResponse.json(
        { error: videoMessages.invalidName || 'Invalid request: name must be a non-empty string' },
        { status: 400 }
      )
    }

    if (versionLabel !== undefined && (!versionLabel || typeof versionLabel !== 'string' || versionLabel.trim().length === 0)) {
      return NextResponse.json(
        { error: videoMessages.invalidVersionLabel || 'Invalid request: versionLabel must be a non-empty string' },
        { status: 400 }
      )
    }

    if (approved === undefined && name === undefined && versionLabel === undefined) {
      return NextResponse.json(
        { error: videoMessages.invalidUpdateRequest || 'Invalid request: at least one field must be provided' },
        { status: 400 }
      )
    }

    const video = await prisma.video.findUnique({
      where: { id },
      include: { project: true }
    })

    if (!video) {
  return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    // Frameback: rename (moves THIS version to the group of the new name, like the old
    // name-based grouping the Resolve MCP relies on), label and approval override are
    // applied atomically under the group lock. Approval stays exclusive, never notifies.
    let result: Awaited<ReturnType<typeof adminUpdateVersion>>
    try {
      result = await adminUpdateVersion({
        videoId: id,
        name: name !== undefined ? name.trim() : undefined,
        versionLabel: versionLabel !== undefined ? versionLabel.trim() : undefined,
        approved,
        adminUserId: authResult.id,
        actorName: authResult.name || authResult.email || 'Admin',
      })
    } catch (error) {
      if (error instanceof ReviewError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: 409 })
      }
      throw error
    }

    if (approved !== undefined) {
      logMessage(`[VIDEO-APPROVAL] Admin toggled approval for video ${id} to ${approved}`)
      await updateProjectStatus(video.projectId, id, approved, video.project.status)

      // Admin-toggled approvals don't send email notifications (only client-initiated ones do)
      logMessage('[VIDEO-APPROVAL] Admin approval - emails NOT sent (by design)')
    }

    // `approved` = final state of this version; `unapproved` = other versions that lost their
    // approval through this request (approval is exclusive per video). Additive to `success`.
    return NextResponse.json({ success: true, approved: result.approved, unapproved: result.unapproved })
  } catch (error) {
    return NextResponse.json(
      { error: videoMessages.failedToUpdateVideoApproval || 'Failed to update video approval' },
      { status: 500 }
    )
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 30,
    message: videoMessages.tooManyVideoDeleteRequests || 'Too many video delete requests. Please slow down.',
  }, 'video-delete')
  if (rateLimitResult) return rateLimitResult

  try {
    const { id } = await params
    const video = await prisma.video.findUnique({
      where: { id },
      include: {
        assets: true,
      }
    })

    if (!video) {
      return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    // Isolate each file deletion so a single missing/failed file never leaves the rest orphaned
    const safeDeleteFile = async (p: string) => {
      try {
        await deleteFile(p)
      } catch (err) {
        logError(`Failed to delete file ${p} for video ${video.id}:`, err)
      }
    }

    for (const asset of video.assets) {
      try {
        const sharedCount = await prisma.videoAsset.count({
          where: {
            storagePath: asset.storagePath,
            id: { not: asset.id },
          },
        })
        if (sharedCount === 0) {
          await safeDeleteFile(asset.storagePath)
        }
      } catch (err) {
        logError(`Failed to check/delete asset ${asset.id} for video ${video.id}:`, err)
      }
    }

    for (const p of [
      video.originalStoragePath,
      video.preview2160Path,
      video.preview1080Path,
      video.preview720Path,
      video.cleanPreview2160Path,
      video.cleanPreview1080Path,
      video.cleanPreview720Path,
    ]) {
      if (p) {
        await safeDeleteFile(p)
      }
    }

    if (video.thumbnailPath) {
      try {
        const thumbnailSharedAssets = await prisma.videoAsset.count({
          where: {
            storagePath: video.thumbnailPath,
            videoId: { not: id },
          },
        })
        const thumbnailSharedVideos = await prisma.video.count({
          where: {
            thumbnailPath: video.thumbnailPath,
            id: { not: id },
          },
        })

        if (thumbnailSharedAssets === 0 && thumbnailSharedVideos === 0) {
          await safeDeleteFile(video.thumbnailPath)
        }
      } catch (err) {
        logError(`Failed to check/delete thumbnail for video ${video.id}:`, err)
      }
    }

    // Delete video and prune empty VideoGroup so PUT /api/projects/[id]/video-order never fails with ORDER_MISMATCH
    await prisma.$transaction(async (tx) => {
      await tx.video.delete({ where: { id } })
      if (video.groupId) {
        const remaining = await tx.video.count({ where: { groupId: video.groupId } })
        if (remaining === 0) {
          await tx.videoGroup.delete({ where: { id: video.groupId } }).catch(() => {})
        }
      }
    })

    return NextResponse.json({
      success: true,
      message: videoMessages.videoDeletedSuccessfully || 'Video and all related files deleted successfully',
    })
  } catch (error) {
    return NextResponse.json(
      { error: videoMessages.failedToDeleteVideoApi || 'Failed to delete video' },
      { status: 500 }
    )
  }
}
