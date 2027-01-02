import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { isS3Mode } from '@/lib/storage'
import { s3CompleteMultipartUpload, s3DeleteFile, s3GetFileSize } from '@/lib/s3-storage'
import { verifyS3UploadAccess } from '@/lib/s3-upload-auth'
import { videoQueue, getAssetQueue, getProjectUploadQueue, getPhotoQueue } from '@/lib/queue'
import { getRedis } from '@/lib/redis'
import { logError, logMessage } from '@/lib/logging'
import { rateLimit } from '@/lib/rate-limit'
import { getRateLimitSettings } from '@/lib/settings'
import { handleReverseShareUploadNotification } from '@/lib/upload-notifications'
import type { CompletedPart } from '@aws-sdk/client-s3'

export const runtime = 'nodejs'

export async function POST(request: NextRequest) {
  if (!isS3Mode()) {
    return NextResponse.json({ error: 'S3 storage is not enabled' }, { status: 400 })
  }

  try {
    const body = await request.json()
    const {
      uploadId,
      videoId,
      assetId,
      projectUploadId,
      photoId,
      parts,
      fileSize,
      contentType,
    } = body as {
      uploadId: string
      videoId?: string
      assetId?: string
      projectUploadId?: string
      photoId?: string
      parts: Array<{ partNumber: number; etag: string }>
      fileSize: number
      contentType?: string
    }

    if (!videoId && !assetId && !projectUploadId && !photoId) {
      return NextResponse.json(
        { error: 'Missing required field: videoId, assetId, projectUploadId, or photoId' },
        { status: 400 }
      )
    }

    // ── Authentication & ownership ────────────────────────────────────────────
    const authResult = await verifyS3UploadAccess(request, { videoId, assetId, projectUploadId, photoId }, { requireUploadPermission: true })
    if (authResult.errorResponse) return authResult.errorResponse

    // ── Rate limit: configurable complete requests per minute per client ──────
    const { uploadRateLimit } = await getRateLimitSettings()
    const rateLimitResult = await rateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: uploadRateLimit,
      message: 'Too many upload requests. Please slow down.',
    }, 's3-complete')
    if (rateLimitResult) return rateLimitResult

    // ── Input validation ──────────────────────────────────────────────────────
    if (!uploadId || typeof uploadId !== 'string' || uploadId.length > 1024) {
      return NextResponse.json(
        { error: 'Missing or invalid field: uploadId' },
        { status: 400 }
      )
    }

    if (!parts?.length || parts.length > 10000) {
      return NextResponse.json(
        { error: 'Missing or invalid field: parts (must be 1–10000 items)' },
        { status: 400 }
      )
    }

    // Validate each part: number in 1–10000, ETag is a non-empty string
    for (const part of parts) {
      if (
        !Number.isInteger(part.partNumber) ||
        part.partNumber < 1 ||
        part.partNumber > 10000
      ) {
        return NextResponse.json({ error: 'Invalid part number' }, { status: 400 })
      }
      if (typeof part.etag !== 'string' || part.etag.length === 0 || part.etag.length > 256) {
        return NextResponse.json({ error: 'Invalid ETag in parts' }, { status: 400 })
      }
    }

    if (
      !fileSize ||
      !Number.isFinite(fileSize) ||
      !Number.isInteger(fileSize) ||
      fileSize <= 0
    ) {
      return NextResponse.json(
        { error: 'Missing or invalid field: fileSize (must be a positive integer)' },
        { status: 400 }
      )
    }

    // ── Derive S3 key from DB (never trust client-supplied key) ───────────────
    // Use the single validated target returned by verifyS3UploadAccess so auth
    // and completion can never diverge on target precedence.
    const target = authResult.target
    const s3Key = authResult.s3Key
    let dbVideo: { id: string; originalStoragePath: string; projectId: string; status: string } | null = null
    let dbAsset: { id: string; storagePath: string; category: string | null } | null = null
    let dbProjectUpload: { id: string; storagePath: string; projectId: string; fileName: string; uploadedByName: string | null; uploadedByEmail: string | null } | null = null
    let dbPhoto: { id: string; storagePath: string } | null = null

    if (target.kind === 'video') {
      const video = await prisma.video.findUnique({
        where: { id: target.id },
        select: { id: true, originalStoragePath: true, projectId: true, status: true },
      })
      if (!video) return NextResponse.json({ error: 'Video record not found' }, { status: 404 })
      if (video.status !== 'UPLOADING') {
        return NextResponse.json({ error: 'Video is no longer in UPLOADING state' }, { status: 409 })
      }
      dbVideo = video
    } else if (target.kind === 'asset') {
      const asset = await prisma.videoAsset.findUnique({
        where: { id: target.id },
        select: { id: true, storagePath: true, category: true, uploadCompletedAt: true },
      })
      if (!asset) return NextResponse.json({ error: 'Asset record not found' }, { status: 404 })
      if (asset.uploadCompletedAt !== null) {
        return NextResponse.json({ error: 'Asset upload has already been completed' }, { status: 409 })
      }
      dbAsset = asset
    } else if (target.kind === 'photo') {
      const photo = await prisma.photo.findUnique({
        where: { id: target.id },
        select: { id: true, storagePath: true, uploadCompletedAt: true },
      })
      if (!photo) return NextResponse.json({ error: 'Photo record not found' }, { status: 404 })
      if (photo.uploadCompletedAt !== null) {
        return NextResponse.json({ error: 'Photo upload has already been completed' }, { status: 409 })
      }
      dbPhoto = photo
    } else {
      const pu = await prisma.projectUpload.findUnique({
        where: { id: target.id },
        select: { id: true, storagePath: true, projectId: true, fileName: true, uploadedByName: true, uploadedByEmail: true, uploadCompletedAt: true },
      })
      if (!pu) return NextResponse.json({ error: 'Upload record not found' }, { status: 404 })
      if (pu.uploadCompletedAt !== null) {
        return NextResponse.json({ error: 'Upload has already been completed' }, { status: 409 })
      }
      dbProjectUpload = pu
    }

    // ── Serialize completion per target via Redis lock to prevent parallel S3 overwrites/deletes ──
    const redis = getRedis()
    const lockKey = `lock:s3_complete:${target.kind}:${target.id}`
    const locked = await redis.set(lockKey, '1', 'EX', 120, 'NX').catch(() => 'OK')
    if (locked !== 'OK') {
      return NextResponse.json({ error: 'Upload completion already in progress' }, { status: 409 })
    }

    try {
    // Re-check DB state inside the lock before touching S3
    if (dbVideo) {
      const fresh = await prisma.video.findUnique({ where: { id: dbVideo.id }, select: { status: true } })
      if (!fresh || fresh.status !== 'UPLOADING') {
        return NextResponse.json({ error: 'Video is no longer in UPLOADING state' }, { status: 409 })
      }
    } else if (dbAsset) {
      const fresh = await prisma.videoAsset.findUnique({ where: { id: dbAsset.id }, select: { uploadCompletedAt: true } })
      if (!fresh || fresh.uploadCompletedAt !== null) {
        return NextResponse.json({ error: 'Asset upload has already been completed' }, { status: 409 })
      }
    } else if (dbPhoto) {
      const fresh = await prisma.photo.findUnique({ where: { id: dbPhoto.id }, select: { uploadCompletedAt: true } })
      if (!fresh || fresh.uploadCompletedAt !== null) {
        return NextResponse.json({ error: 'Photo upload has already been completed' }, { status: 409 })
      }
    } else if (dbProjectUpload) {
      const fresh = await prisma.projectUpload.findUnique({ where: { id: dbProjectUpload.id }, select: { uploadCompletedAt: true } })
      if (!fresh || fresh.uploadCompletedAt !== null) {
        return NextResponse.json({ error: 'Upload has already been completed' }, { status: 409 })
      }
    }

    // ── Complete the multipart upload on S3 ────────────────────────────────────
    const completedParts: CompletedPart[] = parts
      .map((p) => ({
        PartNumber: p.partNumber,
        ETag: p.etag.startsWith('"') ? p.etag : `"${p.etag}"`,
      }))
      .sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0))

    await s3CompleteMultipartUpload(s3Key, uploadId, completedParts)

    // Verify actual uploaded object size against maxUploadSizeGB (never trust client fileSize)
    const appSettings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { maxUploadSizeGB: true },
    })
    const maxUploadSizeGB = appSettings?.maxUploadSizeGB ?? 1
    const maxUploadSizeBytes = maxUploadSizeGB * 1024 * 1024 * 1024
    const actualSize = await s3GetFileSize(s3Key)
    if (actualSize === null || actualSize <= 0) {
      await s3DeleteFile(s3Key).catch(() => {})
      return NextResponse.json({ error: 'Uploaded object not found or empty' }, { status: 400 })
    }
    if (actualSize > maxUploadSizeBytes) {
      await s3DeleteFile(s3Key).catch(() => {})
      return NextResponse.json(
        { error: `Upload exceeds maximum allowed size of ${maxUploadSizeGB} GB` },
        { status: 413 }
      )
    }

    logMessage(`[S3 COMPLETE] Multipart upload complete for key: ${s3Key} (${actualSize} bytes)`)

    // ── Update DB atomically and trigger worker (mirrors TUS onUploadFinish) ─
    // Never trust client-supplied contentType; keep application/octet-stream until worker verifies magic bytes.
    if (dbVideo) {
      const updated = await prisma.video.updateMany({
        where: { id: dbVideo.id, status: 'UPLOADING' },
        data: { status: 'PROCESSING', processingProgress: 0, originalFileSize: BigInt(actualSize) },
      })
      if (updated.count === 0) {
        return NextResponse.json({ error: 'Video is no longer in UPLOADING state' }, { status: 409 })
      }

      await videoQueue.add('process-video', {
        videoId: dbVideo.id,
        originalStoragePath: dbVideo.originalStoragePath,
        projectId: dbVideo.projectId,
      })

      logMessage(`[S3 COMPLETE] Video ${dbVideo.id} queued for processing`)
    } else if (dbAsset) {
      const updated = await prisma.videoAsset.updateMany({
        where: { id: dbAsset.id, uploadCompletedAt: null },
        data: {
          fileType: 'application/octet-stream',
          fileSize: BigInt(actualSize),
          uploadCompletedAt: new Date(),
        },
      })
      if (updated.count === 0) {
        return NextResponse.json({ error: 'Asset upload has already been completed' }, { status: 409 })
      }

      const assetQueue = getAssetQueue()
      await assetQueue.add('process-asset', {
        assetId: dbAsset.id,
        storagePath: dbAsset.storagePath,
        expectedCategory: dbAsset.category ?? undefined,
      })

      logMessage(`[S3 COMPLETE] Asset ${dbAsset.id} queued for processing`)
    } else if (dbPhoto) {
      const updated = await prisma.photo.updateMany({
        where: { id: dbPhoto.id, uploadCompletedAt: null },
        data: {
          fileType: 'application/octet-stream',
          fileSize: BigInt(actualSize),
          uploadCompletedAt: new Date(),
        },
      })
      if (updated.count === 0) {
        return NextResponse.json({ error: 'Photo upload has already been completed' }, { status: 409 })
      }

      const photoQueue = getPhotoQueue()
      await photoQueue.add('process-photo', {
        photoId: dbPhoto.id,
        storagePath: dbPhoto.storagePath,
      })

      logMessage(`[S3 COMPLETE] Photo ${dbPhoto.id} queued for processing`)
    } else if (dbProjectUpload) {
      const updated = await prisma.projectUpload.updateMany({
        where: { id: dbProjectUpload.id, uploadCompletedAt: null },
        data: {
          fileType: 'application/octet-stream',
          fileSize: BigInt(actualSize),
          uploadCompletedAt: new Date(),
        },
      })
      if (updated.count === 0) {
        return NextResponse.json({ error: 'Upload has already been completed' }, { status: 409 })
      }

      const projectUploadQueue = getProjectUploadQueue()
      await projectUploadQueue.add('process-upload', {
        uploadId: dbProjectUpload.id,
        storagePath: dbProjectUpload.storagePath,
        projectId: dbProjectUpload.projectId,
      })

      logMessage(`[S3 COMPLETE] ProjectUpload ${dbProjectUpload.id} complete`)

      // Fire-and-forget notification to admins
      void handleReverseShareUploadNotification({
        projectId: dbProjectUpload.projectId,
        fileName: dbProjectUpload.fileName,
        uploaderName: dbProjectUpload.uploadedByName,
        uploaderEmail: dbProjectUpload.uploadedByEmail,
      })
    }

    return NextResponse.json({ ok: true })
    } finally {
      await redis.del(lockKey).catch(() => {})
    }
  } catch (error) {
    logError('[S3 COMPLETE] Error:', error)
    return NextResponse.json({ error: 'Failed to complete upload' }, { status: 500 })
  }
}
