import fs from 'fs'
import path from 'path'
import { prisma } from './db'
import { logError, logMessage } from './logging'
import { isS3Mode, getTusUploadDir } from './storage'
import { s3AbortIncompleteMultipartUploadsOlderThan } from './s3-storage'

const LEGACY_TUS_UPLOAD_DIR = '/tmp/vitransfer-tus-uploads'
const MAX_AGE_HOURS = 24 // Remove files older than 24 hours
const INCOMPLETE_S3_MULTIPART_MAX_AGE_HOURS = 24

function cleanupTusDirectory(dir: string) {
  if (!fs.existsSync(dir)) {
    return
  }

  try {
    const files = fs.readdirSync(dir)
    const now = Date.now()

    for (const file of files) {
      // Sidecar files (.json/.info) are removed alongside their parent below
      if (file.endsWith('.json') || file.endsWith('.info')) {
        continue
      }
      try {
        const filePath = path.join(dir, file)
        if (!fs.existsSync(filePath)) continue
        const stats = fs.statSync(filePath)

        if (!stats.isFile()) {
          continue
        }

        const ageHours = (now - stats.mtimeMs) / (1000 * 60 * 60)

        if (ageHours > MAX_AGE_HOURS) {
          fs.unlinkSync(filePath)

          // @tus/file-store v2 writes .json sidecars; also clean legacy .info sidecars
          for (const sidecar of [`${filePath}.json`, `${filePath}.info`]) {
            if (fs.existsSync(sidecar)) {
              fs.unlinkSync(sidecar)
            }
          }
        }
      } catch (error) {
        logError(`[Upload Cleanup] Error processing file ${file}:`, error)
      }
    }
  } catch (error) {
    logError(`[Upload Cleanup] Error during cleanup in ${dir}:`, error)
  }
}

/**
 * Clean up orphaned upload files
 * This should be run periodically (e.g., via cron job)
 */
export async function cleanupOrphanedUploads() {
  const dirs = new Set([getTusUploadDir(), LEGACY_TUS_UPLOAD_DIR])
  for (const dir of dirs) {
    cleanupTusDirectory(dir)
  }
}

/**
 * Clean up failed/stuck uploads from database
 * Marks videos as ERROR if they've been in UPLOADING state for too long
 */
export async function cleanupStuckUploads() {
  try {
    const uploadCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const processingCutoff = new Date(Date.now() - 6 * 60 * 60 * 1000)

    const stuckUploading = await prisma.video.updateMany({
      where: {
        status: 'UPLOADING',
        createdAt: { lt: uploadCutoff },
      },
      data: {
        status: 'ERROR',
        processingError: 'Upload timed out before completion',
      },
    })
    if (stuckUploading.count > 0) {
      logMessage(`[Upload Cleanup] Marked ${stuckUploading.count} stuck UPLOADING video(s) as ERROR`)
    }

    // Recover videos permanently stuck in PROCESSING (e.g. worker OOM/SIGKILL or Redis reset)
    const stuckProcessing = await prisma.video.updateMany({
      where: {
        status: 'PROCESSING',
        updatedAt: { lt: processingCutoff },
      },
      data: {
        status: 'ERROR',
        processingError: 'Video processing timed out or was interrupted; please retry processing',
      },
    })
    if (stuckProcessing.count > 0) {
      logMessage(`[Upload Cleanup] Marked ${stuckProcessing.count} stuck PROCESSING video(s) as ERROR`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error during stuck upload cleanup:', error)
  }
}

/**
 * Run all cleanup tasks
 */
export async function runCleanup() {
  await cleanupOrphanedUploads()
  await cleanupStuckUploads()
  await cleanupIncompleteUploadRecords()
  await cleanupIncompleteS3MultipartUploads()
  await pruneOldNotificationQueue()
}

/**
 * Prune processed/failed NotificationQueue rows older than 30 days so the table cannot grow unbounded.
 */
export async function pruneOldNotificationQueue() {
  const cutoffDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  try {
    const deleted = await prisma.notificationQueue.deleteMany({
      where: {
        createdAt: { lt: cutoffDate },
        OR: [
          { sentToAdmins: true, sentToClients: true },
          { adminFailed: true, clientFailed: true },
          { sentToAdmins: true, clientFailed: true },
          { adminFailed: true, sentToClients: true },
        ],
      },
    })
    if (deleted.count > 0) {
      logMessage(`[Upload Cleanup] Pruned ${deleted.count} old NotificationQueue record(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error pruning old NotificationQueue records:', error)
  }
}

/**
 * Delete ProjectUpload and VideoAsset records that were never completed.
 * These are created when an upload is initiated but the transfer never finished
 * (e.g. client disconnect, session error). Records older than 24 hours are removed.
 */
export async function cleanupIncompleteUploadRecords() {
  const cutoffDate = new Date(Date.now() - 24 * 60 * 60 * 1000)

  try {
    const deletedUploads = await prisma.projectUpload.deleteMany({
      where: {
        uploadCompletedAt: null,
        createdAt: { lt: cutoffDate },
      },
    })
    if (deletedUploads.count > 0) {
      logMessage(`[Upload Cleanup] Deleted ${deletedUploads.count} incomplete ProjectUpload record(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up incomplete ProjectUpload records:', error)
  }

  try {
    const deletedAssets = await prisma.videoAsset.deleteMany({
      where: {
        uploadCompletedAt: null,
        createdAt: { lt: cutoffDate },
      },
    })
    if (deletedAssets.count > 0) {
      logMessage(`[Upload Cleanup] Deleted ${deletedAssets.count} incomplete VideoAsset record(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up incomplete VideoAsset records:', error)
  }

  try {
    const deletedPhotos = await prisma.photo.deleteMany({
      where: {
        uploadCompletedAt: null,
        createdAt: { lt: cutoffDate },
      },
    })
    if (deletedPhotos.count > 0) {
      logMessage(`[Upload Cleanup] Deleted ${deletedPhotos.count} incomplete Photo record(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up incomplete Photo records:', error)
  }
}

/**
 * In S3 mode, abort stale multipart uploads so orphaned parts do not accumulate.
 * This complements explicit abort calls and bucket lifecycle rules.
 */
export async function cleanupIncompleteS3MultipartUploads() {
  if (!isS3Mode()) {
    return
  }

  const cutoffDate = new Date(Date.now() - INCOMPLETE_S3_MULTIPART_MAX_AGE_HOURS * 60 * 60 * 1000)

  try {
    const abortedCount = await s3AbortIncompleteMultipartUploadsOlderThan(cutoffDate)
    if (abortedCount > 0) {
      logMessage(`[Upload Cleanup] Aborted ${abortedCount} stale S3 multipart upload(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up stale S3 multipart uploads:', error)
  }
}
