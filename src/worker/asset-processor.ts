import { Job, UnrecoverableError } from 'bullmq'
import type { Readable } from 'node:stream'
import { prisma } from '../lib/db'
import { downloadFile, deleteFile } from '../lib/storage'
import { ALLOWED_ASSET_TYPES } from '../lib/file-validation'
import { trackJob, untrackJob } from './cleanup'
import { logError, logMessage } from '../lib/logging'

const DEBUG = process.env.DEBUG_WORKER === 'true'
const MAGIC_HEADER_BYTES = 64 * 1024

export interface AssetProcessingJob {
  assetId: string
  storagePath: string
  expectedCategory?: string
}

/**
 * Read up to `maxBytes` from a readable stream without writing the whole asset
 * to disk. Destroys the underlying stream as soon as the header buffer is full.
 */
async function readHeaderBytes(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  let closedEarly = false

  return new Promise<Buffer>((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('close', onClose)
      stream.removeListener('error', onError)
    }

    const finish = () => {
      cleanup()
      const combined = Buffer.concat(chunks, Math.min(total, maxBytes))
      resolve(combined.length > maxBytes ? combined.subarray(0, maxBytes) : combined)
    }

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const needed = maxBytes - total
      if (buf.length >= needed) {
        chunks.push(buf.subarray(0, needed))
        total += needed
        closedEarly = true
        stream.destroy()
        finish()
      } else {
        chunks.push(buf)
        total += buf.length
      }
    }

    const onEnd = () => finish()
    const onClose = () => {
      if (!closedEarly) finish()
    }
    const onError = (err: Error) => {
      if (closedEarly) return
      cleanup()
      reject(err)
    }

    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('close', onClose)
    stream.on('error', onError)
  })
}

/**
 * Process uploaded asset - validate magic bytes
 * Called after TUS upload completes
 */
export async function processAsset(job: Job<AssetProcessingJob>) {
  const { assetId, storagePath, expectedCategory } = job.data

  logMessage(`[WORKER] Processing asset ${assetId}`)

  if (DEBUG) {
    logMessage(`[WORKER DEBUG] Asset job data: ${JSON.stringify(job.data, null, 2)}`)
  }

  trackJob(assetId)
  try {
    if (DEBUG) {
      logMessage(`[WORKER DEBUG] Streaming asset header from: ${storagePath}`)
    }

    // Read only the first 64 KB for magic-byte inspection instead of copying multi-GB files to /tmp
    const downloadStream = await downloadFile(storagePath)
    const headerBuffer = await readHeaderBytes(downloadStream, MAGIC_HEADER_BYTES)

    if (headerBuffer.length === 0) {
      throw new Error('Downloaded file is empty')
    }

    logMessage(`[WORKER] Read ${headerBuffer.length} header bytes for asset ${assetId}`)

    // Validate magic bytes
    if (DEBUG) {
      logMessage('[WORKER DEBUG] Validating asset magic bytes...')
    }

    const { fileTypeFromBuffer } = await import('file-type')
    const fileType = await fileTypeFromBuffer(headerBuffer)

    if (!fileType) {
      // Some files (like .prproj, .txt) don't have magic bytes
      logMessage(`[ASSET VALIDATION] Could not detect magic bytes for: ${storagePath}`)

      await prisma.videoAsset.update({
        where: { id: assetId },
        data: {
          fileType: 'unknown',
          category: expectedCategory || 'other'
        }
      })

      logMessage(`[WORKER] Asset ${assetId} processed (no magic bytes detected)`)
      return
    }

    // If expected category is provided, verify the MIME type is compatible with it
    let finalCategory: string

    if (expectedCategory && expectedCategory !== 'other') {
      // Check if the expected category supports this MIME type
      const expectedConfig = ALLOWED_ASSET_TYPES[expectedCategory as keyof typeof ALLOWED_ASSET_TYPES]

      if (expectedConfig && expectedConfig.mimeTypes.includes(fileType.mime)) {
        // Expected category is valid and compatible - use it (preserve manual selection)
        finalCategory = expectedCategory
        logMessage(`[WORKER] Asset MIME type ${fileType.mime} is compatible with expected category '${expectedCategory}'`)
      } else {
        // Expected category doesn't support this MIME type - validation failed
        logMessage(`[WORKER ERROR] File MIME type '${fileType.mime}' is not compatible with expected category '${expectedCategory}'`)

        await prisma.videoAsset.update({
          where: { id: assetId },
          data: {
            fileType: 'INVALID - ' + fileType.mime
          }
        })
        await deleteFile(storagePath).catch(() => {})

        throw new UnrecoverableError(`File MIME type '${fileType.mime}' is not compatible with expected category '${expectedCategory}'`)
      }
    } else {
      // No expected category - auto-detect from MIME type
      let detectedCategory: string | undefined

      for (const [cat, config] of Object.entries(ALLOWED_ASSET_TYPES)) {
        if (config.mimeTypes.includes(fileType.mime)) {
          detectedCategory = cat
          break
        }
      }

      if (!detectedCategory) {
        logMessage(`[WORKER ERROR] File content does not match any allowed asset type. Detected: ${fileType.mime}`)

        await prisma.videoAsset.update({
          where: { id: assetId },
          data: {
            fileType: 'INVALID - ' + fileType.mime
          }
        })
        await deleteFile(storagePath).catch(() => {})

        throw new UnrecoverableError(`File content does not match any allowed asset type. Detected: ${fileType.mime}`)
      }

      finalCategory = detectedCategory
    }

    logMessage(`[WORKER] Asset magic byte validation passed - type: ${fileType.mime}, category: ${finalCategory}`)

    // Update asset with detected file type and final category
    await prisma.videoAsset.update({
      where: { id: assetId },
      data: {
        fileType: fileType.mime,
        category: finalCategory
      }
    })

    logMessage(`[WORKER] Asset ${assetId} processed successfully`)

  } catch (error) {
    logError(`[WORKER ERROR] Asset processing failed for ${assetId}`, error)
    throw error
  } finally {
    untrackJob(assetId)
  }
}
