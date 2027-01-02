import { getRedis } from './redis'
import { prisma } from './db'
import { revokeAllUserTokens } from './token-revocation'
import { logError, logMessage } from '@/lib/logging'

async function scanAndDeleteKeys(
  pattern: string
): Promise<number> {
  const redis = getRedis()
  const stream = redis.scanStream({ match: pattern, count: 100 })
  const keysToDelete: string[] = []

  for await (const keys of stream) {
    keysToDelete.push(...keys)
  }

  if (keysToDelete.length > 0) {
    const pipeline = redis.pipeline()
    keysToDelete.forEach(key => pipeline.del(key))
    await pipeline.exec()
  }

  return keysToDelete.length
}

/**
 * Clear all rate limit counters (password attempts, etc.)
 *
 * Use when:
 * - Password attempt limit changes
 * - Rate limit configuration changes
 * - Admin wants to reset all lockouts
 *
 * @returns Number of rate limit entries cleared
 */
export async function clearAllRateLimits(): Promise<number> {
  try {
    const clearedCount = await scanAndDeleteKeys('ratelimit:*')

    logMessage(`[SESSION_INVALIDATION] Cleared ${clearedCount} rate limit counters`)
    return clearedCount
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error clearing rate limits:', error)
    throw error
  }
}

/**
 * Invalidate all share token sessions for a specific project
 * by revoking their sessionIds in Redis
 *
 * Use when:
 * - Project auth mode changes
 * - Project password changes
 * - Project security settings change
 *
 * @param projectId - The project ID to invalidate sessions for
 * @returns Number of sessions invalidated
 */
const REVOCATION_TTL_SECONDS = 30 * 24 * 60 * 60 // 30 days
const TOKEN_REV_VERSION_KEY = 'video_token_rev_version'

export async function invalidateShareTokensByProject(projectId: string): Promise<number> {
  try {
    const redis = getRedis()
    await redis.setex(`revoked:share_project:${projectId}`, REVOCATION_TTL_SECONDS, Date.now().toString())
    await redis.incr(TOKEN_REV_VERSION_KEY)

    const sessions = await prisma.sharePageAccess.findMany({
      where: { projectId },
      select: { sessionId: true },
      distinct: ['sessionId']
    })

    const invalidated = await revokeShareSessions(sessions.map((session) => session.sessionId))
    logMessage(`[SESSION_INVALIDATION] Invalidated share tokens for project ${projectId} (${invalidated} tracked sessions)`)
    return invalidated
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating share sessions:', error)
    throw error
  }
}

/**
 * Invalidate all known share sessions globally.
 *
 * Use when:
 * - Session timeout duration changes
 * - Hotlink protection becomes more restrictive
 * - Global security policy changes
 *
 * @returns Number of share sessions invalidated
 */
export async function invalidateAllShareSessions(): Promise<number> {
  try {
    const redis = getRedis()
    await redis.setex('revoked:share_global', REVOCATION_TTL_SECONDS, Date.now().toString())
    await redis.incr(TOKEN_REV_VERSION_KEY)

    const sessions = await prisma.sharePageAccess.findMany({
      select: { sessionId: true },
      distinct: ['sessionId']
    })

    const invalidated = await revokeShareSessions(sessions.map((session) => session.sessionId))
    logMessage(`[SESSION_INVALIDATION] Invalidated ALL share sessions globally (${invalidated} tracked sessions)`)
    return invalidated
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating all share sessions:', error)
    throw error
  }
}

/**
 * Check if a share session is revoked
 * @param sessionId - The session ID to check
 * @returns true if session is revoked
 */
export async function isShareSessionRevoked(sessionId: string): Promise<boolean> {
  try {
    const redis = getRedis()
    const exists = await redis.exists(`revoked:share_session:${sessionId}`)
    return exists === 1
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error checking session revocation:', error)
    return true // Fail closed: deny access if Redis is unavailable
  }
}

/**
 * Check session, project, global and optional email revocation timestamps in one Redis round-trip.
 * Works reliably even when analytics tracking (`SharePageAccess`) is disabled.
 */
export async function isShareAccessRevoked(params: {
  sessionId?: string
  projectId?: string
  issuedAtMs?: number
  email?: string
}): Promise<boolean> {
  try {
    const redis = getRedis()
    const keys: string[] = []
    const kinds: Array<'session' | 'ts'> = []

    if (params.sessionId) {
      keys.push(`revoked:share_session:${params.sessionId}`)
      kinds.push('session')
    }
    if (params.projectId) {
      keys.push(`revoked:share_project:${params.projectId}`)
      kinds.push('ts')
    }
    keys.push('revoked:share_global')
    kinds.push('ts')

    if (params.email) {
      keys.push(`revoked:email:${params.email.trim().toLowerCase()}`)
      kinds.push('ts')
    }

    const values = await redis.mget(...keys)
    for (let i = 0; i < values.length; i++) {
      const val = values[i]
      if (!val) continue
      if (kinds[i] === 'session') return true
      const revokedAtMs = parseInt(val, 10)
      if (!Number.isFinite(revokedAtMs)) return true
      // JWT iat has 1-second resolution; compare whole seconds so a fresh token
      // issued in the same second right after revocation is not falsely rejected.
      const revokedSec = Math.floor(revokedAtMs / 1000)
      if (params.issuedAtMs === undefined || Math.floor(params.issuedAtMs / 1000) < revokedSec) {
        return true
      }
    }
    return false
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error checking share access revocation:', error)
    return true // Fail closed
  }
}

/**
 * Check whether an email's sessions (e.g. client portal) were revoked after `issuedAtMs`.
 */
export async function isEmailSessionRevoked(email: string, issuedAtMs?: number): Promise<boolean> {
  try {
    const redis = getRedis()
    const val = await redis.get(`revoked:email:${email.trim().toLowerCase()}`)
    if (!val) return false
    const revokedAtMs = parseInt(val, 10)
    if (!Number.isFinite(revokedAtMs)) return true
    if (issuedAtMs === undefined) return true
    return Math.floor(issuedAtMs / 1000) < Math.floor(revokedAtMs / 1000)
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error checking email revocation:', error)
    return true // Fail closed
  }
}

/**
 * Invalidate all admin sessions for a specific user
 *
 * Use when:
 * - Admin user is deleted
 * - Admin passkey is deleted (security measure)
 * - Admin account is compromised
 * - Security-sensitive changes to admin account
 *
 * @param userId - The admin user ID to invalidate sessions for
 */
export async function invalidateAdminSessions(userId: string): Promise<void> {
  try {
    await revokeAllUserTokens(userId)
    logMessage(`[SESSION_INVALIDATION] Invalidated all admin sessions for user ${userId}`)
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating admin sessions:', error)
    throw error
  }
}

/**
 * Invalidate share sessions for a specific email across all projects
 *
 * Use when:
 * - Email-based security concern (email compromised, etc.)
 *
 * @param email - The email address whose sessions should be invalidated
 * @returns Number of sessions invalidated
 */
export async function invalidateSessionsByEmail(email: string): Promise<number> {
  try {
    const redis = getRedis()
    await redis.setex(`revoked:email:${email.trim().toLowerCase()}`, REVOCATION_TTL_SECONDS, Date.now().toString())
    await redis.incr(TOKEN_REV_VERSION_KEY)

    const sessions = await prisma.sharePageAccess.findMany({
      where: {
        email: {
          equals: email,
          mode: 'insensitive'
        }
      },
      select: { sessionId: true },
      distinct: ['sessionId']
    })

    const invalidated = await revokeShareSessions(sessions.map((session) => session.sessionId))
    logMessage(`[SESSION_INVALIDATION] Invalidated sessions for email ${email} (${invalidated} tracked sessions)`)
    return invalidated
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating sessions by email:', error)
    throw error
  }
}

async function revokeShareSessions(sessionIds: string[]): Promise<number> {
  if (sessionIds.length === 0) return 0

  const redis = getRedis()
  const ttl = 7 * 24 * 60 * 60 // 7 days in seconds
  const pipeline = redis.pipeline()

  for (const sessionId of sessionIds) {
    pipeline.setex(`revoked:share_session:${sessionId}`, ttl, '1')
  }

  await pipeline.exec()
  return sessionIds.length
}

/**
 * Clear pending passkey challenges for a user
 *
 * Use when:
 * - User's passkey is deleted (prevent pending registrations)
 * - Security concern with user's passkeys
 *
 * @param userId - The user ID whose challenges should be cleared
 */
export async function clearPasskeyChallenges(userId: string): Promise<void> {
  try {
    const redis = getRedis()
    const pipeline = redis.pipeline()

    // Clear both registration and authentication challenges
    pipeline.del(`passkey:challenge:register:${userId}`)
    pipeline.del(`passkey:challenge:auth:${userId}`)

    await pipeline.exec()

    logMessage(`[SESSION_INVALIDATION] Cleared passkey challenges for user ${userId}`)
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error clearing passkey challenges:', error)
    throw error
  }
}
