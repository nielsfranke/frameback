/**
 * Frameback: email a client when the studio replies to one of their comments.
 *
 * No spam, by design:
 *  - opt-in only: the client entered an email with the comment (Comment.notifyReplies)
 *  - at most ONE mail per person and project per window; the window follows the project's
 *    client notification schedule (IMMEDIATE 15 min, HOURLY 1 h, DAILY 24 h, WEEKLY 7 d).
 *    Further replies in the window send nothing – the client sees them all via the link.
 *  - nothing extra for regular project recipients with notifications on (they already get
 *    the normal comment mails)
 *  - every mail carries an unsubscribe link (signed, per project + email); opt-outs are
 *    durable (ReplyMailOptOut) and checked right before sending
 *  - project-wide cap: at most PROJECT_DAILY_CAP reply mails per project and day, so an
 *    address typed in by mistake (or on purpose) cannot turn into a mailing list
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { prisma } from './db'
import { getRedis } from './redis'
import { isSmtpConfigured } from './settings'
import { getRecipientLocale, sendCommentNotificationEmail } from './email'
import { generateShareUrl } from './url'
import { logError, logMessage } from './logging'

export const PROJECT_DAILY_CAP = 20
const WINDOW_SECONDS: Record<string, number> = { IMMEDIATE: 15 * 60, HOURLY: 3600, DAILY: 86400, WEEKLY: 7 * 86400 }
export const replyMailWindow = (schedule?: string | null) => WINDOW_SECONDS[schedule ?? 'HOURLY'] ?? 3600

function secret() {
  const s = process.env.ENCRYPTION_KEY
  if (!s) throw new Error('ENCRYPTION_KEY missing')
  return s
}

export function replyUnsubscribeToken(projectId: string, email: string) {
  const payload = Buffer.from(JSON.stringify({ p: projectId, e: email.toLowerCase() })).toString('base64url')
  const sig = createHmac('sha256', secret()).update(`reply-unsub:${payload}`).digest('base64url').slice(0, 32)
  return `${payload}.${sig}`
}

export function readReplyUnsubscribeToken(token: string): { projectId: string; email: string } | null {
  const [payload, sig] = token.split('.')
  if (!payload || !sig) return null
  const expected = Buffer.from(createHmac('sha256', secret()).update(`reply-unsub:${payload}`).digest('base64url').slice(0, 32))
  const given = Buffer.from(sig)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
  try {
    const { p, e } = JSON.parse(Buffer.from(payload, 'base64url').toString())
    return typeof p === 'string' && typeof e === 'string' ? { projectId: p, email: e } : null
  } catch {
    return null
  }
}

export async function notifyReplyAuthor(params: {
  parentId: string
  reply: { id: string; content: string; authorName?: string | null; timecode?: string | null }
  project: { id: string; title: string; slug: string; clientNotificationSchedule?: string | null; photoOnlyShare?: boolean }
  video: { name: string; versionLabel: string; fps?: number | null } | null
}) {
  if (params.project.photoOnlyShare) return
  const parent = await prisma.comment.findUnique({
    where: { id: params.parentId },
    select: {
      authorEmail: true,
      authorName: true,
      notifyReplies: true,
      isInternal: true,
      deletedAt: true,
      projectId: true,
      project: { select: { photoOnlyShare: true } },
    },
  })
  if (!parent || parent.isInternal || parent.deletedAt || !parent.notifyReplies || !parent.authorEmail) return
  if (parent.projectId !== params.project.id || parent.project.photoOnlyShare) return
  const email = parent.authorEmail.toLowerCase()

  // Regular recipients with notifications already get the normal comment mail
  const recipient = await prisma.projectRecipient.findFirst({
    where: { projectId: params.project.id, email: { equals: email, mode: 'insensitive' }, receiveNotifications: true },
    select: { id: true },
  })
  if (recipient) return
  if (await isOptedOut(params.project.id, email)) return
  if (!(await isSmtpConfigured())) return

  // One mail per person, project and window
  const redis = getRedis()
  const throttleKey = `reply_mail:${params.project.id}:${email}`
  const first = await redis.set(throttleKey, '1', 'EX', replyMailWindow(params.project.clientNotificationSchedule), 'NX')
  if (first !== 'OK') {
    logMessage(`[REPLY-MAIL] throttled for ${params.project.title}`)
    return
  }
  // Project-wide daily cap
  const capKey = `reply_mail_cap:${params.project.id}:${new Date().toISOString().slice(0, 10)}`
  const count = await redis.incr(capKey)
  if (count === 1) await redis.expire(capKey, 2 * 86400)
  if (count > PROJECT_DAILY_CAP) {
    // Release throttle and decrement cap so a capped-out attempt never locks the recipient for days
    await redis.del(throttleKey).catch(() => {})
    await redis.decr(capKey).catch(() => {})
    logMessage(`[REPLY-MAIL] daily cap reached for ${params.project.title}`)
    return
  }

  try {
    const shareUrl = await generateShareUrl(params.project.slug)
    const unsubscribeUrl = `${new URL(shareUrl).origin}/api/share/replies-unsubscribe?t=${encodeURIComponent(replyUnsubscribeToken(params.project.id, email))}`
    const result = await sendCommentNotificationEmail({
      clientEmail: email,
      clientName: parent.authorName || 'Client',
      projectTitle: params.project.title,
      videoName: params.video?.name || '',
      versionLabel: params.video?.versionLabel || '',
      authorName: params.reply.authorName || 'Studio',
      commentContent: params.reply.content,
      timecode: params.reply.timecode,
      fps: params.video?.fps,
      commentId: params.reply.id,
      shareUrl,
      unsubscribeUrl,
      locale: await getRecipientLocale(email),
    })
    if (!result.success) {
      logError('[REPLY-MAIL] send failed:', result.error)
      await redis.del(throttleKey).catch(() => {})
      await redis.decr(capKey).catch(() => {})
    }
  } catch (error) {
    logError('[REPLY-MAIL] send failed:', error)
    await redis.del(throttleKey).catch(() => {})
    await redis.decr(capKey).catch(() => {})
  }
}

export async function isOptedOut(projectId: string, email: string) {
  return !!(await prisma.replyMailOptOut.findUnique({ where: { projectId_email: { projectId, email: email.toLowerCase() } }, select: { id: true } }))
}

/** Durable opt-out: stops reply mails for this project + address (also for future comments). */
export async function optOut(projectId: string, email: string) {
  const e = email.toLowerCase()
  await prisma.$transaction([
    prisma.replyMailOptOut.upsert({ where: { projectId_email: { projectId, email: e } }, create: { projectId, email: e }, update: {} }),
    prisma.comment.updateMany({ where: { projectId, authorEmail: { equals: e, mode: 'insensitive' } }, data: { notifyReplies: false } }),
  ])
}
