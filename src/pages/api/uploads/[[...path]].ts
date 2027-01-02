import { Server } from '@tus/server'
import { FileStore } from '@tus/file-store'
import { prisma } from '@/lib/db'
import { videoQueue, getAssetQueue, getProjectUploadQueue, getPhotoQueue } from '@/lib/queue'
import { ALL_ALLOWED_EXTENSIONS } from '@/lib/asset-validation'
import { ALLOWED_PHOTO_TYPES } from '@/lib/file-validation'
import { initStorage, moveFile, isS3Mode, getTusUploadDir } from '@/lib/storage'
import path from 'path'
import fs from 'fs'
import { Readable } from 'stream'
import type { NextApiRequest, NextApiResponse } from 'next'
import { logError, logMessage } from '@/lib/logging'
import { parseBearerToken, verifyAdminAccessToken, verifyShareToken } from '@/lib/auth'
import { resolveSingleUploadTarget } from '@/lib/s3-upload-auth'
import { handleReverseShareUploadNotification } from '@/lib/upload-notifications'
import { rateLimit } from '@/lib/rate-limit'
import { getRateLimitSettings } from '@/lib/settings'

const TUS_UPLOAD_DIR = getTusUploadDir()
const ABSOLUTE_MAX_UPLOAD_SIZE_BYTES = 1000 * 1024 * 1024 * 1024 // 1000 GB hard safety cap

function ensureTusUploadDir() {
  if (!fs.existsSync(TUS_UPLOAD_DIR)) {
    fs.mkdirSync(TUS_UPLOAD_DIR, { recursive: true })
  }
}

ensureTusUploadDir()

type TusCaller =
  | { kind: 'admin'; userId: string }
  | { kind: 'share'; projectId: string; sessionId: string; permissions: string[]; guest: boolean }

async function authenticateTusRequest(req: Request | NextApiRequest): Promise<TusCaller | null> {
  const bearer = parseBearerToken(req as any)
  if (!bearer) return null

  const adminPayload = await verifyAdminAccessToken(bearer)
  if (adminPayload && adminPayload.role === 'ADMIN') {
    const dbUser = await prisma.user.findUnique({
      where: { id: adminPayload.userId },
      select: { role: true },
    })
    if (dbUser?.role === 'ADMIN') {
      return { kind: 'admin', userId: adminPayload.userId }
    }
  }

  const sharePayload = await verifyShareToken(bearer)
  if (sharePayload) {
    return {
      kind: 'share',
      projectId: sharePayload.projectId,
      sessionId: sharePayload.sessionId,
      permissions: sharePayload.permissions ?? [],
      guest: !!sharePayload.guest,
    }
  }

  return null
}

function ownerTagForCaller(caller: TusCaller): string {
  return caller.kind === 'admin'
    ? `admin:${caller.userId}`
    : `share:${caller.projectId}:${caller.sessionId}`
}

function readTusSidecarOwner(uploadId: string): string | null {
  if (!uploadId || uploadId.includes('/') || uploadId.includes('\\') || uploadId.includes('..')) {
    return null
  }
  const metaPath = path.join(TUS_UPLOAD_DIR, `${uploadId}.json`)
  try {
    if (!fs.existsSync(metaPath)) return null
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    const owner = parsed?.metadata?._owner
    return typeof owner === 'string' ? owner : null
  } catch {
    return null
  }
}

const tusServer: Server = new Server({
  path: '/api/uploads',
  datastore: new FileStore({
    directory: TUS_UPLOAD_DIR,
  }),

  maxSize: ABSOLUTE_MAX_UPLOAD_SIZE_BYTES,
  respectForwardedHeaders: true,
  relativeLocation: true,

  async onIncomingRequest(req, uploadId) {
    if (req.method === 'OPTIONS') return

    const caller = await authenticateTusRequest(req)
    if (!caller) {
      throw { status_code: 401, body: 'Authentication required' }
    }

    // For existing upload operations (PATCH, HEAD, DELETE), verify ownership for non-admins
    if (uploadId && caller.kind !== 'admin') {
      const owner = readTusSidecarOwner(uploadId)
      if (!owner || owner !== ownerTagForCaller(caller)) {
        throw { status_code: 403, body: 'Access denied' }
      }
    }
  },

  async onUploadCreate(req, upload) {
    try {
      ensureTusUploadDir()

      const caller = await authenticateTusRequest(req)
      if (!caller) {
        throw { status_code: 401, body: 'Authentication required' }
      }

      const isAdmin = caller.kind === 'admin'

      const target = resolveSingleUploadTarget({
        videoId: upload.metadata?.videoId as string | undefined,
        assetId: upload.metadata?.assetId as string | undefined,
        projectUploadId: upload.metadata?.projectUploadId as string | undefined,
        photoId: upload.metadata?.photoId as string | undefined,
      })

      if (!target) {
        throw {
          status_code: 400,
          body: 'Exactly one metadata target is required: videoId, assetId, projectUploadId, or photoId',
        }
      }

      if (!isAdmin) {
        // Share tokens can only upload assets or project uploads (not videos or photos)
        if (target.kind !== 'asset' && target.kind !== 'projectUpload') {
          throw { status_code: 403, body: 'Share tokens can only upload assets or project files' }
        }

        if (!caller.permissions.includes('comment')) {
          throw { status_code: 403, body: 'Comment permission required' }
        }

        if (caller.guest) {
          throw { status_code: 403, body: 'Guest access cannot upload files' }
        }

        if (target.kind === 'projectUpload') {
          const projectUpload = await prisma.projectUpload.findUnique({
            where: { id: target.id },
            select: { projectId: true, uploadedBySessionId: true, uploadCompletedAt: true },
          })

          if (!projectUpload) {
            throw { status_code: 404, body: 'Upload record not found' }
          }
          if (projectUpload.projectId !== caller.projectId) {
            throw { status_code: 403, body: 'Upload does not belong to your project' }
          }
          if (projectUpload.uploadedBySessionId !== caller.sessionId) {
            throw { status_code: 403, body: 'Upload does not belong to your session' }
          }
          if (projectUpload.uploadCompletedAt !== null) {
            throw { status_code: 409, body: 'Upload has already been completed' }
          }

          const project = await prisma.project.findUnique({
            where: { id: caller.projectId },
            select: { allowReverseShare: true, status: true },
          })

          if (!project || project.status === 'ARCHIVED') {
            throw { status_code: 403, body: 'Project is archived' }
          }
          if (!project.allowReverseShare) {
            throw { status_code: 403, body: 'File submissions are not enabled for this project' }
          }
        } else {
          const asset = await prisma.videoAsset.findUnique({
            where: { id: target.id },
            select: {
              uploadedBy: true,
              uploadedBySessionId: true,
              uploadCompletedAt: true,
              video: { select: { projectId: true } },
            },
          })

          if (!asset) {
            throw { status_code: 404, body: 'Asset record not found' }
          }
          if (asset.uploadedBy !== 'client') {
            throw { status_code: 403, body: 'Access denied' }
          }
          if (asset.video.projectId !== caller.projectId) {
            throw { status_code: 403, body: 'Asset does not belong to your project' }
          }
          if (asset.uploadedBySessionId !== caller.sessionId) {
            throw { status_code: 403, body: 'Asset does not belong to your session' }
          }
          if (asset.uploadCompletedAt !== null) {
            throw { status_code: 409, body: 'Asset upload has already been completed' }
          }

          const project = await prisma.project.findUnique({
            where: { id: caller.projectId },
            select: { allowClientAssetUpload: true, photoOnlyShare: true, status: true },
          })

          if (!project || project.status === 'ARCHIVED') {
            throw { status_code: 403, body: 'Project is archived' }
          }
          if (!project.allowClientAssetUpload || project.photoOnlyShare) {
            throw { status_code: 403, body: 'File attachments are not enabled for this project' }
          }
        }
      }

      const appSettings = await prisma.settings.findUnique({
        where: { id: 'default' },
        select: { maxUploadSizeGB: true },
      })
      const maxUploadSizeGB = appSettings?.maxUploadSizeGB ?? 1
      const maxUploadSizeBytes = maxUploadSizeGB * 1024 * 1024 * 1024
      const requestedSize = Number(upload.size || 0)

      if (!Number.isFinite(requestedSize) || requestedSize <= 0) {
        throw { status_code: 400, body: 'Invalid upload size metadata' }
      }

      if (requestedSize > maxUploadSizeBytes) {
        throw {
          status_code: 413,
          body: `Upload exceeds maximum allowed size of ${maxUploadSizeGB} GB`,
        }
      }

      if (requestedSize > ABSOLUTE_MAX_UPLOAD_SIZE_BYTES) {
        throw { status_code: 413, body: 'Upload exceeds maximum allowed size' }
      }

      if (target.kind === 'video') {
        if (isS3Mode()) {
          throw { status_code: 400, body: 'Video uploads must use the S3 multipart upload path in S3 mode' }
        }
        if (!isAdmin) {
          throw { status_code: 403, body: 'Admin access required for video uploads' }
        }

        const video = await prisma.video.findUnique({
          where: { id: target.id },
          select: { id: true, status: true },
        })
        if (!video) {
          throw { status_code: 404, body: 'Video record not found' }
        }
        if (video.status !== 'UPLOADING') {
          throw { status_code: 409, body: 'Video is not in UPLOADING state' }
        }
      } else if (target.kind === 'asset' && isAdmin) {
        const asset = await prisma.videoAsset.findUnique({
          where: { id: target.id },
          select: { id: true, uploadCompletedAt: true },
        })
        if (!asset) {
          throw { status_code: 404, body: 'Asset record not found' }
        }
        if (asset.uploadCompletedAt !== null) {
          throw { status_code: 409, body: 'Asset upload has already been completed' }
        }
      } else if (target.kind === 'projectUpload' && isAdmin) {
        const projectUpload = await prisma.projectUpload.findUnique({
          where: { id: target.id },
          select: { id: true, uploadCompletedAt: true },
        })
        if (!projectUpload) {
          throw { status_code: 404, body: 'Upload record not found' }
        }
        if (projectUpload.uploadCompletedAt !== null) {
          throw { status_code: 409, body: 'Upload has already been completed' }
        }
      } else if (target.kind === 'photo') {
        if (!isAdmin) {
          throw { status_code: 403, body: 'Admin access required for photo uploads' }
        }
        const photo = await prisma.photo.findUnique({
          where: { id: target.id },
          select: { id: true, uploadCompletedAt: true },
        })
        if (!photo) {
          throw { status_code: 404, body: 'Photo record not found' }
        }
        if (photo.uploadCompletedAt !== null) {
          throw { status_code: 409, body: 'Photo upload has already been completed' }
        }
      }

      // Persist only the single validated target + server-assigned owner tag
      const cleanMetadata: Record<string, string | null> = {
        ...(upload.metadata?.filename ? { filename: String(upload.metadata.filename) } : {}),
        ...(upload.metadata?.filetype ? { filetype: String(upload.metadata.filetype) } : {}),
        _owner: ownerTagForCaller(caller),
      }
      if (target.kind === 'video') cleanMetadata.videoId = target.id
      else if (target.kind === 'asset') cleanMetadata.assetId = target.id
      else if (target.kind === 'projectUpload') cleanMetadata.projectUploadId = target.id
      else if (target.kind === 'photo') cleanMetadata.photoId = target.id

      return { metadata: cleanMetadata }
    } catch (error) {
      logError('[UPLOAD] Error in onUploadCreate:', error)
      throw error
    }
  },

  async onUploadFinish(_req, upload) {
    const tusFilePath = path.join(TUS_UPLOAD_DIR, upload.id)
    const videoId = upload.metadata?.videoId as string
    const assetId = upload.metadata?.assetId as string
    const projectUploadId = upload.metadata?.projectUploadId as string
    const photoId = upload.metadata?.photoId as string

    try {
      if (videoId) {
        return await handleVideoUploadFinish(tusFilePath, upload, videoId, tusServer)
      } else if (assetId) {
        return await handleAssetUploadFinish(tusFilePath, upload, assetId, tusServer)
      } else if (projectUploadId) {
        return await handleProjectUploadFinish(tusFilePath, upload, projectUploadId, tusServer)
      } else if (photoId) {
        return await handlePhotoUploadFinish(tusFilePath, upload, photoId)
      } else {
        logMessage('[UPLOAD] No videoId, assetId, projectUploadId, or photoId in upload metadata')
        return {}
      }
    } catch (error) {
      logError('[UPLOAD] Error in onUploadFinish:', error)
      await cleanupTUSFile(tusFilePath)

      // Only mark the video as ERROR if it is still in UPLOADING state so a late/duplicate
      // upload request can never corrupt an already PROCESSING or READY video.
      if (videoId) {
        const stillUploading = await prisma.video.findFirst({
          where: { id: videoId, status: 'UPLOADING' },
          select: { id: true },
        }).catch(() => null)
        if (stillUploading) {
          await markVideoAsError(videoId, error)
        }
      }

      throw error
    }
  }
})

async function handleVideoUploadFinish(tusFilePath: string, upload: any, videoId: string, tusServer: any) {
  const video = await prisma.video.findUnique({
    where: { id: videoId }
  })

  if (!video) {
    logMessage(`[UPLOAD] Video not found: ${videoId}`)
    await cleanupTUSFile(tusFilePath)
    return {}
  }

  if (video.status !== 'UPLOADING') {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Video is no longer in UPLOADING state: ${videoId}`)
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await validateVideoFile(tusFilePath, (upload.metadata?.filename as string) || video.originalFileName)

  // Atomically claim the UPLOADING -> PROCESSING transition BEFORE moving/overwriting storage
  const updated = await prisma.video.updateMany({
    where: { id: videoId, status: 'UPLOADING' },
    data: {
      status: 'PROCESSING',
      processingProgress: 0,
      originalFileSize: BigInt(fileSize),
    },
  })
  if (updated.count === 0) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Video is no longer in UPLOADING state: ${videoId}`)
  }

  await initStorage()

  try {
    await moveFile(
      tusFilePath,
      video.originalStoragePath,
      fileSize,
      'application/octet-stream'
    )
  } catch (moveErr) {
    await markVideoAsError(videoId, moveErr)
    throw moveErr
  }

  logMessage(`[UPLOAD] Video ${videoId} upload complete, status updated to PROCESSING`)

  await videoQueue.add('process-video', {
    videoId: video.id,
    originalStoragePath: video.originalStoragePath,
    projectId: video.projectId,
  })

  logMessage(`[UPLOAD] Video ${videoId} queued for worker processing`)

  // moveFile already removed the temp data file; clean the .json sidecar
  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function handleAssetUploadFinish(tusFilePath: string, upload: any, assetId: string, tusServer: any) {
  const asset = await prisma.videoAsset.findUnique({
    where: { id: assetId }
  })

  if (!asset) {
    logMessage(`[UPLOAD] Asset not found: ${assetId}`)
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Asset record not found for upload completion: ${assetId}`)
  }

  if (asset.uploadCompletedAt !== null) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Asset upload already completed: ${assetId}`)
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await validateUploadedAssetFile(tusFilePath, (upload.metadata?.filename as string) || asset.fileName)

  // Atomically claim completion BEFORE overwriting storage
  const updated = await prisma.videoAsset.updateMany({
    where: { id: assetId, uploadCompletedAt: null },
    data: {
      fileType: 'application/octet-stream',
      fileSize: BigInt(fileSize),
      uploadCompletedAt: new Date(),
    },
  })
  if (updated.count === 0) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Asset upload already completed: ${assetId}`)
  }

  await initStorage()

  try {
    await moveFile(tusFilePath, asset.storagePath, fileSize, 'application/octet-stream')
  } catch (moveErr) {
    await prisma.videoAsset.update({ where: { id: assetId }, data: { uploadCompletedAt: null } }).catch(() => {})
    throw moveErr
  }

  const assetQueue = getAssetQueue()

  await assetQueue.add('process-asset', {
    assetId: asset.id,
    storagePath: asset.storagePath,
    expectedCategory: asset.category ?? undefined,
  })

  logMessage(`[UPLOAD] Asset uploaded and queued for processing: ${assetId}`)

  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function handleProjectUploadFinish(tusFilePath: string, upload: any, projectUploadId: string, tusServer: any) {
  const projectUpload = await prisma.projectUpload.findUnique({
    where: { id: projectUploadId }
  })

  if (!projectUpload) {
    logMessage(`[UPLOAD] ProjectUpload not found: ${projectUploadId}`)
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Upload record not found: ${projectUploadId}`)
  }

  if (projectUpload.uploadCompletedAt !== null) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Upload already completed: ${projectUploadId}`)
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await validateUploadedAssetFile(tusFilePath, (upload.metadata?.filename as string) || projectUpload.fileName)

  // Atomically claim completion BEFORE overwriting storage
  const updated = await prisma.projectUpload.updateMany({
    where: { id: projectUploadId, uploadCompletedAt: null },
    data: {
      fileType: 'application/octet-stream',
      fileSize: BigInt(fileSize),
      uploadCompletedAt: new Date(),
    },
  })
  if (updated.count === 0) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Upload already completed: ${projectUploadId}`)
  }

  await initStorage()

  try {
    await moveFile(tusFilePath, projectUpload.storagePath, fileSize, 'application/octet-stream')
  } catch (moveErr) {
    await prisma.projectUpload.update({ where: { id: projectUploadId }, data: { uploadCompletedAt: null } }).catch(() => {})
    throw moveErr
  }

  // Queue project upload for magic byte MIME detection in worker
  const projectUploadQueue = getProjectUploadQueue()
  await projectUploadQueue.add('process-upload', {
    uploadId: projectUpload.id,
    storagePath: projectUpload.storagePath,
    projectId: projectUpload.projectId,
  })

  logMessage(`[UPLOAD] ProjectUpload complete: ${projectUploadId}`)

  // Fire-and-forget notification to admins
  void handleReverseShareUploadNotification({
    projectId: projectUpload.projectId,
    fileName: projectUpload.fileName,
    uploaderName: projectUpload.uploadedByName,
    uploaderEmail: projectUpload.uploadedByEmail,
  })

  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function handlePhotoUploadFinish(tusFilePath: string, upload: any, photoId: string) {
  const photo = await prisma.photo.findUnique({
    where: { id: photoId }
  })

  if (!photo) {
    logMessage(`[UPLOAD] Photo not found: ${photoId}`)
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Photo record not found for upload completion: ${photoId}`)
  }

  if (photo.uploadCompletedAt !== null) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Photo upload already completed: ${photoId}`)
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await validateUploadedPhotoFile(tusFilePath, (upload.metadata?.filename as string) || photo.fileName)

  // Atomically claim completion BEFORE overwriting storage
  const updated = await prisma.photo.updateMany({
    where: { id: photoId, uploadCompletedAt: null },
    data: {
      fileType: 'application/octet-stream',
      fileSize: BigInt(fileSize),
      uploadCompletedAt: new Date(),
    },
  })
  if (updated.count === 0) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Photo upload already completed: ${photoId}`)
  }

  await initStorage()

  try {
    await moveFile(tusFilePath, photo.storagePath, fileSize, 'application/octet-stream')
  } catch (moveErr) {
    await prisma.photo.update({ where: { id: photoId }, data: { uploadCompletedAt: null } }).catch(() => {})
    throw moveErr
  }

  const photoQueue = getPhotoQueue()
  await photoQueue.add('process-photo', {
    photoId: photo.id,
    storagePath: photo.storagePath,
  })

  logMessage(`[UPLOAD] Photo uploaded and queued for processing: ${photoId}`)

  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function verifyUploadedFile(tusFilePath: string, expectedSize?: number): Promise<number> {
  if (!fs.existsSync(tusFilePath)) {
    throw new Error('Uploaded file not found on disk')
  }

  const fileStats = fs.statSync(tusFilePath)
  const fileSize = fileStats.size

  if (expectedSize && fileSize !== expectedSize) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(
      `File size mismatch: expected ${expectedSize} bytes, got ${fileSize} bytes. ` +
      `Upload may have been interrupted.`
    )
  }

  return fileSize
}

async function validateVideoFile(tusFilePath: string, filename?: string) {
  const dotIdx = filename ? filename.lastIndexOf('.') : -1
  const ext = filename && dotIdx > 0 ? filename.toLowerCase().slice(dotIdx) : ''
  const allowedExtensions = ['.mp4', '.mov', '.avi', '.webm', '.mkv']

  if (!ext || !allowedExtensions.includes(ext)) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(
      `Invalid file extension: ${ext || '(none)'}. Allowed video formats: ${allowedExtensions.join(', ')}`
    )
  }

  logMessage(`[UPLOAD] File extension validation passed, magic byte check will run in worker`)
}

async function validateUploadedAssetFile(tusFilePath: string, filename?: string) {
  const dotIdx = filename ? filename.lastIndexOf('.') : -1
  const ext = filename && dotIdx > 0 ? filename.toLowerCase().slice(dotIdx) : ''

  if (!ext || !ALL_ALLOWED_EXTENSIONS.includes(ext)) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(
      `Invalid file extension: ${ext || '(none)'}. Allowed: ${ALL_ALLOWED_EXTENSIONS.join(', ')}`
    )
  }

  logMessage(`[UPLOAD] Asset extension validation passed, magic byte check will run in worker`)
}

async function validateUploadedPhotoFile(tusFilePath: string, filename?: string) {
  const dotIdx = filename ? filename.lastIndexOf('.') : -1
  const ext = filename && dotIdx > 0 ? filename.toLowerCase().slice(dotIdx) : ''

  if (!ext || !ALLOWED_PHOTO_TYPES.extensions.includes(ext)) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(
      `Invalid file extension: ${ext || '(none)'}. Allowed: ${ALLOWED_PHOTO_TYPES.extensions.join(', ')}`
    )
  }

  logMessage(`[UPLOAD] Photo extension validation passed, magic byte check will run in worker`)
}

async function cleanupTUSFile(tusFilePath: string) {
  // Used on error paths where the temp file may still exist.
  try {
    if (fs.existsSync(tusFilePath)) {
      fs.unlinkSync(tusFilePath)
    }
    const metadataPath = `${tusFilePath}.json`
    if (fs.existsSync(metadataPath)) {
      fs.unlinkSync(metadataPath)
    }
  } catch (cleanupErr) {
    logError('[UPLOAD] Failed to cleanup TUS files:', cleanupErr)
  }
}

async function cleanupTUSMetadata(tusFilePath: string) {
  // Used on success paths after moveFile() has already moved/uploaded the
  // data file. Only the .json sidecar (TUS bookkeeping) remains.
  try {
    const metadataPath = `${tusFilePath}.json`
    if (fs.existsSync(metadataPath)) {
      fs.unlinkSync(metadataPath)
    }
  } catch (cleanupErr) {
    logError('[UPLOAD] Failed to cleanup TUS metadata:', cleanupErr)
  }
}

async function markVideoAsError(videoId: string, error: any) {
  try {
    await prisma.video.update({
      where: { id: videoId },
      data: {
        status: 'ERROR',
        processingError: error instanceof Error ? error.message : 'Unknown upload error'
      }
    })
  } catch (dbError) {
    logError('[UPLOAD] Failed to mark video as ERROR:', dbError)
  }
}

export const config = {
  api: {
    bodyParser: false,
    sizeLimit: '1000mb',
    responseLimit: false,
  },
  maxDuration: 3600,
}

function toWebRequest(req: NextApiRequest): Request {
  const rawProto = Array.isArray(req.headers['x-forwarded-proto'])
    ? req.headers['x-forwarded-proto'][0]
    : req.headers['x-forwarded-proto']
  const protocol = (rawProto || 'http').split(',')[0].trim() || 'http'
  const rawHost = Array.isArray(req.headers['x-forwarded-host'])
    ? req.headers['x-forwarded-host'][0]
    : (req.headers['x-forwarded-host'] || req.headers.host || 'localhost')
  const host = String(rawHost).split(',')[0].trim() || 'localhost'
  const url = `${protocol}://${host}${req.url}`

  const headers = new Headers()
  Object.entries(req.headers).forEach(([key, value]) => {
    if (value) {
      headers.set(key, Array.isArray(value) ? value[0] : value)
    }
  })

  let body: ReadableStream | undefined
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // @ts-ignore
    body = Readable.toWeb(req)
  }

  return new Request(url, {
    method: req.method || 'GET',
    headers,
    body,
    // @ts-ignore
    duplex: 'half',
  })
}

async function fromWebResponse(webRes: Response, res: NextApiResponse): Promise<void> {
  res.status(webRes.status)

  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value)
  })

  if (webRes.body) {
    const reader = webRes.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(value)
      }
    } finally {
      reader.releaseLock()
    }
  }

  res.end()
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const webRequest = toWebRequest(req)

    if (req.method === 'POST') {
      const { uploadRateLimit } = await getRateLimitSettings()
      const limited = await rateLimit(webRequest as any, {
        windowMs: 60 * 1000,
        maxRequests: uploadRateLimit,
        message: 'Too many upload requests. Please slow down.',
      }, 'tus-upload-create')
      if (limited) {
        await fromWebResponse(limited, res)
        return
      }
    }

    const webResponse = await tusServer.handleWeb(webRequest)
    await fromWebResponse(webResponse, res)
  } catch (error) {
    logError('[UPLOAD] Pages Router Error:', error)
    res.status(500).json({
      error: 'Internal server error',
    })
  }
}
