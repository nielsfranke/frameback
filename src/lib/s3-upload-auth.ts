import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { parseBearerToken, verifyAdminAccessToken, verifyShareToken } from '@/lib/auth'

interface S3UploadTarget {
  videoId?: string
  assetId?: string
  projectUploadId?: string
  photoId?: string
}

export type ResolvedUploadTarget =
  | { kind: 'video'; id: string }
  | { kind: 'asset'; id: string }
  | { kind: 'projectUpload'; id: string }
  | { kind: 'photo'; id: string }

interface S3AuthSuccess {
  isAdmin: true
  s3Key: string
  target: ResolvedUploadTarget
  errorResponse?: undefined
}

interface S3AuthShareSuccess {
  isAdmin: false
  s3Key: string
  target: ResolvedUploadTarget
  errorResponse?: undefined
}

interface S3AuthFailure {
  isAdmin?: undefined
  s3Key?: undefined
  target?: undefined
  errorResponse: NextResponse
}

export type S3AuthResult = S3AuthSuccess | S3AuthShareSuccess | S3AuthFailure

/**
 * Resolve and validate that exactly one upload target identifier was provided.
 */
export function resolveSingleUploadTarget(target: S3UploadTarget): ResolvedUploadTarget | null {
  const candidates: ResolvedUploadTarget[] = []
  if (target.videoId) candidates.push({ kind: 'video', id: target.videoId })
  if (target.assetId) candidates.push({ kind: 'asset', id: target.assetId })
  if (target.projectUploadId) candidates.push({ kind: 'projectUpload', id: target.projectUploadId })
  if (target.photoId) candidates.push({ kind: 'photo', id: target.photoId })
  if (candidates.length !== 1) return null
  return candidates[0]
}

/**
 * Authenticate the request and verify upload ownership.
 *
 * For non-abort operations, pass `requireUploadPermission: true` to enforce
 * comment permission, guest blocking, uncompleted state, and feature-flag checks
 * (allowReverseShare / allowClientAssetUpload).
 *
 * For abort operations, ownership is still verified but feature-flag checks
 * are skipped (you should always be able to abort your own upload).
 */
export async function verifyS3UploadAccess(
  request: NextRequest,
  target: S3UploadTarget,
  options: { requireUploadPermission?: boolean } = {}
): Promise<S3AuthResult> {
  const requireUploadPermission = options.requireUploadPermission ?? false

  const resolved = resolveSingleUploadTarget(target)
  if (!resolved) {
    return {
      errorResponse: NextResponse.json(
        { error: 'Exactly one target is required: videoId, assetId, projectUploadId, or photoId' },
        { status: 400 }
      ),
    }
  }

  // ── Parse and verify bearer token ──────────────────────────────────────────
  const bearer = parseBearerToken(request)
  if (!bearer) {
    return { errorResponse: NextResponse.json({ error: 'Authentication required' }, { status: 401 }) }
  }

  let isAdmin = false
  const adminPayload = await verifyAdminAccessToken(bearer)
  if (adminPayload && adminPayload.role === 'ADMIN') {
    const dbUser = await prisma.user.findUnique({
      where: { id: adminPayload.userId },
      select: { role: true },
    })
    isAdmin = dbUser?.role === 'ADMIN'
  }

  if (!isAdmin) {
    const sharePayload = await verifyShareToken(bearer)
    if (!sharePayload) {
      return { errorResponse: NextResponse.json({ error: 'Access denied' }, { status: 403 }) }
    }

    // Share tokens cannot touch video or photo uploads (admin-only)
    if (resolved.kind === 'video' || resolved.kind === 'photo') {
      return { errorResponse: NextResponse.json({ error: 'Admin access required' }, { status: 403 }) }
    }

    // Non-abort paths require comment permission and block guests
    if (requireUploadPermission) {
      if (!sharePayload.permissions?.includes('comment')) {
        return { errorResponse: NextResponse.json({ error: 'Comment permission required' }, { status: 403 }) }
      }
      if (sharePayload.guest) {
        return { errorResponse: NextResponse.json({ error: 'Guest access cannot upload files' }, { status: 403 }) }
      }
    }

    // ── Verify ownership + feature flags for projectUploadId ─────────────────
    if (resolved.kind === 'projectUpload') {
      const projectUpload = await prisma.projectUpload.findUnique({
        where: { id: resolved.id },
        select: { storagePath: true, projectId: true, uploadedBySessionId: true, uploadCompletedAt: true },
      })
      if (!projectUpload) {
        return { errorResponse: NextResponse.json({ error: 'Upload record not found' }, { status: 404 }) }
      }
      if (projectUpload.projectId !== sharePayload.projectId) {
        return { errorResponse: NextResponse.json({ error: 'Upload does not belong to your project' }, { status: 403 }) }
      }
      if (projectUpload.uploadedBySessionId !== sharePayload.sessionId) {
        return { errorResponse: NextResponse.json({ error: 'Upload does not belong to your session' }, { status: 403 }) }
      }
      if (requireUploadPermission) {
        if (projectUpload.uploadCompletedAt !== null) {
          return { errorResponse: NextResponse.json({ error: 'Upload has already been completed' }, { status: 409 }) }
        }
        const project = await prisma.project.findUnique({
          where: { id: sharePayload.projectId },
          select: { allowReverseShare: true, status: true },
        })
        if (!project || project.status === 'ARCHIVED') {
          return { errorResponse: NextResponse.json({ error: 'Project is archived' }, { status: 403 }) }
        }
        if (!project.allowReverseShare) {
          return { errorResponse: NextResponse.json({ error: 'File submissions are not enabled for this project' }, { status: 403 }) }
        }
      }
      return { isAdmin: false, s3Key: projectUpload.storagePath, target: resolved }
    }

    // ── Verify ownership + feature flags for assetId ─────────────────────────
    const asset = await prisma.videoAsset.findUnique({
      where: { id: resolved.id },
      select: {
        storagePath: true,
        uploadedBy: true,
        uploadedBySessionId: true,
        uploadCompletedAt: true,
        video: { select: { projectId: true } },
      },
    })
    if (!asset) {
      return { errorResponse: NextResponse.json({ error: 'Asset record not found' }, { status: 404 }) }
    }
    if (asset.uploadedBy !== 'client') {
      return { errorResponse: NextResponse.json({ error: 'Access denied' }, { status: 403 }) }
    }
    if (asset.video.projectId !== sharePayload.projectId) {
      return { errorResponse: NextResponse.json({ error: 'Asset does not belong to your project' }, { status: 403 }) }
    }
    if (asset.uploadedBySessionId !== sharePayload.sessionId) {
      return { errorResponse: NextResponse.json({ error: 'Asset does not belong to your session' }, { status: 403 }) }
    }
    if (requireUploadPermission) {
      if (asset.uploadCompletedAt !== null) {
        return { errorResponse: NextResponse.json({ error: 'Asset upload has already been completed' }, { status: 409 }) }
      }
      const project = await prisma.project.findUnique({
        where: { id: sharePayload.projectId },
        select: { allowClientAssetUpload: true, photoOnlyShare: true, status: true },
      })
      if (!project || project.status === 'ARCHIVED') {
        return { errorResponse: NextResponse.json({ error: 'Project is archived' }, { status: 403 }) }
      }
      if (!project.allowClientAssetUpload || project.photoOnlyShare) {
        return { errorResponse: NextResponse.json({ error: 'File attachments are not enabled for this project' }, { status: 403 }) }
      }
    }
    return { isAdmin: false, s3Key: asset.storagePath, target: resolved }
  }

  // ── Admin path: resolve S3 key from DB ─────────────────────────────────────
  if (resolved.kind === 'video') {
    const video = await prisma.video.findUnique({
      where: { id: resolved.id },
      select: { originalStoragePath: true, status: true },
    })
    if (!video) return { errorResponse: NextResponse.json({ error: 'Video record not found' }, { status: 404 }) }
    if (requireUploadPermission && video.status !== 'UPLOADING') {
      return { errorResponse: NextResponse.json({ error: 'Video is not in UPLOADING state' }, { status: 409 }) }
    }
    return { isAdmin: true, s3Key: video.originalStoragePath, target: resolved }
  }

  if (resolved.kind === 'asset') {
    const asset = await prisma.videoAsset.findUnique({
      where: { id: resolved.id },
      select: { storagePath: true, uploadCompletedAt: true },
    })
    if (!asset) return { errorResponse: NextResponse.json({ error: 'Asset record not found' }, { status: 404 }) }
    if (requireUploadPermission && asset.uploadCompletedAt !== null) {
      return { errorResponse: NextResponse.json({ error: 'Asset upload has already been completed' }, { status: 409 }) }
    }
    return { isAdmin: true, s3Key: asset.storagePath, target: resolved }
  }

  if (resolved.kind === 'photo') {
    const photo = await prisma.photo.findUnique({
      where: { id: resolved.id },
      select: { storagePath: true, uploadCompletedAt: true },
    })
    if (!photo) return { errorResponse: NextResponse.json({ error: 'Photo record not found' }, { status: 404 }) }
    if (requireUploadPermission && photo.uploadCompletedAt !== null) {
      return { errorResponse: NextResponse.json({ error: 'Photo upload has already been completed' }, { status: 409 }) }
    }
    return { isAdmin: true, s3Key: photo.storagePath, target: resolved }
  }

  const projectUpload = await prisma.projectUpload.findUnique({
    where: { id: resolved.id },
    select: { storagePath: true, uploadCompletedAt: true },
  })
  if (!projectUpload) return { errorResponse: NextResponse.json({ error: 'Upload record not found' }, { status: 404 }) }
  if (requireUploadPermission && projectUpload.uploadCompletedAt !== null) {
    return { errorResponse: NextResponse.json({ error: 'Upload has already been completed' }, { status: 409 }) }
  }
  return { isAdmin: true, s3Key: projectUpload.storagePath, target: resolved }
}
