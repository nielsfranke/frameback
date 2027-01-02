import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
export const runtime = 'nodejs'

export const dynamic = 'force-dynamic'

// GET /api/analytics - Get analytics for all projects
export async function GET(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const analyticsMessages = messages?.analytics || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limiting: 100 requests per minute
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 100,
    message: analyticsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'admin-analytics-list')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    // SQL-level aggregation avoids loading every SharePageAccess / VideoAnalytics row into Node RAM
    const [projects, videoCounts, visitAggs, downloadCounts] = await Promise.all([
      prisma.project.findMany({
        select: {
          id: true,
          title: true,
          companyName: true,
          status: true,
          updatedAt: true,
          recipients: {
            where: { isPrimary: true },
            take: 1,
            select: { name: true, email: true },
          },
        },
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.video.groupBy({
        by: ['projectId'],
        where: { status: 'READY' },
        _count: { _all: true },
      }),
      prisma.$queryRaw<Array<{
        projectId: string
        totalVisits: bigint
        uniqueVisits: bigint
        otpVisits: bigint
        passwordVisits: bigint
        guestVisits: bigint
        noneVisits: bigint
      }>>`
        SELECT
          "projectId",
          COUNT(*)::bigint AS "totalVisits",
          COUNT(DISTINCT "ipAddress") FILTER (WHERE "ipAddress" IS NOT NULL AND "ipAddress" <> '')::bigint AS "uniqueVisits",
          COUNT(*) FILTER (WHERE "accessMethod" = 'OTP')::bigint AS "otpVisits",
          COUNT(*) FILTER (WHERE "accessMethod" = 'PASSWORD')::bigint AS "passwordVisits",
          COUNT(*) FILTER (WHERE "accessMethod" = 'GUEST')::bigint AS "guestVisits",
          COUNT(*) FILTER (WHERE "accessMethod" = 'NONE')::bigint AS "noneVisits"
        FROM "SharePageAccess"
        GROUP BY "projectId"
      `,
      prisma.videoAnalytics.groupBy({
        by: ['projectId'],
        where: { eventType: 'DOWNLOAD_COMPLETE' },
        _count: { _all: true },
      }),
    ])

    const videoCountMap = new Map(videoCounts.map((r) => [r.projectId, r._count._all]))
    const visitMap = new Map(visitAggs.map((r) => [r.projectId, r]))
    const downloadMap = new Map(downloadCounts.map((r) => [r.projectId, r._count._all]))

    const projectsWithAnalytics = projects.map((project) => {
      const displayName = project.companyName || project.recipients[0]?.name || project.recipients[0]?.email || 'Client'
      const visits = visitMap.get(project.id)

      return {
        id: project.id,
        title: project.title,
        recipientName: displayName,
        recipientEmail: project.companyName ? null : project.recipients[0]?.email || null,
        status: project.status,
        videoCount: videoCountMap.get(project.id) ?? 0,
        totalVisits: Number(visits?.totalVisits ?? 0),
        uniqueVisits: Number(visits?.uniqueVisits ?? 0),
        accessByMethod: {
          OTP: Number(visits?.otpVisits ?? 0),
          PASSWORD: Number(visits?.passwordVisits ?? 0),
          GUEST: Number(visits?.guestVisits ?? 0),
          NONE: Number(visits?.noneVisits ?? 0),
        },
        totalDownloads: downloadMap.get(project.id) ?? 0,
        updatedAt: project.updatedAt,
      }
    })

    return NextResponse.json({ projects: projectsWithAnalytics })
  } catch (error) {
    return NextResponse.json(
      { error: analyticsMessages.unableToProcessRequest || 'Unable to process request' },
      { status: 500 }
    )
  }
}
