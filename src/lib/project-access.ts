import { NextRequest, NextResponse } from 'next/server'
import { getCurrentUserFromRequest, getShareContext } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { getClientIpAddress } from '@/lib/utils'

/** Check share-blocking project flags in one query for non-admin callers. */
async function getProjectShareFlags(projectId: string): Promise<{ status: string; photoOnlyShare: boolean; guestMode: boolean } | null> {
  return prisma.project.findUnique({
    where: { id: projectId },
    select: { status: true, photoOnlyShare: true, guestMode: true },
  })
}

/**
 * What a share link actually carries. The share page and its admin preview both
 * decide what to render from this, so they cannot disagree.
 *
 * `countPhotos` is false for a guest on a link that hides photos from them.
 */
export async function getShareContents(
  projectId: string,
  photoOnlyShare: boolean,
  countPhotos = true
): Promise<{ hasPhotos: boolean; hasVideos: boolean }> {
  const [albums, videos] = await Promise.all([
    countPhotos
      ? prisma.photoAlbum.count({
          where: { projectId, photos: { some: { uploadCompletedAt: { not: null } } } },
        })
      : Promise.resolve(0),
    prisma.video.count({ where: { projectId } }),
  ])

  return {
    hasPhotos: albums > 0,
    // Every status counts: a video still transcoding keeps this a video project,
    // so the share page does not change shape when it finishes.
    hasVideos: !photoOnlyShare && videos > 0,
  }
}

/**
 * Verify project access using dual authentication pattern
 *
 * Two authentication paths:
 * 1. Admin Path: JWT authentication (bypasses password protection)
 * 2. Share Path: bearer share token scoped to project
 *
 * @param request - Next.js request object
 * @param projectId - Project ID to verify access for
 * @param sharePassword - Project's share password (null if not password-protected)
 * @returns Object with authorization status and user type
 */
export async function verifyProjectAccess(
  request: NextRequest,
  projectId: string,
  _sharePassword: string | null,
  authMode: string = 'PASSWORD',
  options?: {
    requiredPermission?: string
    requiredAnyPermission?: string[]
    allowGuest?: boolean
    /** Deny the share path entirely on a photo-only project. Set on every video-scoped route. */
    requireVideoAccess?: boolean
  }
): Promise<{
  authorized: boolean
  isAdmin: boolean
  isAuthenticated: boolean
  isGuest?: boolean
  permissions?: string[]
  shareTokenSessionId?: string
  errorResponse?: NextResponse
}> {
  const allowGuest = options?.allowGuest ?? true
  const requiredPermission = options?.requiredPermission
  const requiredAnyPermission = options?.requiredAnyPermission

  // Check if user is admin (admins bypass password protection)
  const currentUser = await getCurrentUserFromRequest(request)
  const isAdmin = currentUser?.role === 'ADMIN'
  const shareContext = await getShareContext(request)

  if (isAdmin) {
    return {
      authorized: true,
      isAdmin: true,
      isAuthenticated: true,
      permissions: ['view', 'comment', 'download', 'approve'],
      shareTokenSessionId: `admin:${currentUser.id}`,
    }
  }

  // Before any non-admin path below grants access: archived projects are closed to
  // clients, and photo-only links carry no video-scoped endpoints.
  const flags = await getProjectShareFlags(projectId)
  if (!flags || flags.status === 'ARCHIVED') {
    return {
      authorized: false,
      isAdmin: false,
      isAuthenticated: false,
      errorResponse: NextResponse.json({ error: 'Not found' }, { status: 404 }),
    }
  }
  if (options?.requireVideoAccess && flags.photoOnlyShare) {
    return {
      authorized: false,
      isAdmin: false,
      isAuthenticated: false,
      errorResponse: NextResponse.json({ error: 'Not found' }, { status: 404 }),
    }
  }

  const isUnauthenticated = authMode === 'NONE'
  if (isUnauthenticated && !shareContext) {
    const sessionId = `none:${projectId}:${getClientIpAddress(request)}`

    // SECURITY: Projects with guestMode enabled restrict unauthenticated visitors to view-only
    // even when authMode === 'NONE', matching GET /api/share/[token].
    if (flags.guestMode) {
      const guestPermissions = ['view']
      if (!allowGuest) {
        return {
          authorized: false,
          isAdmin: false,
          isAuthenticated: false,
          errorResponse: NextResponse.json(
            { error: 'Guest users cannot perform this action' },
            { status: 403 }
          ),
        }
      }
      if (requiredPermission && !guestPermissions.includes(requiredPermission)) {
        return {
          authorized: false,
          isAdmin: false,
          isAuthenticated: false,
          errorResponse: NextResponse.json(
            { error: 'Insufficient permissions' },
            { status: 403 }
          ),
        }
      }
      if (requiredAnyPermission && !requiredAnyPermission.some(p => guestPermissions.includes(p))) {
        return {
          authorized: false,
          isAdmin: false,
          isAuthenticated: false,
          errorResponse: NextResponse.json(
            { error: 'Insufficient permissions' },
            { status: 403 }
          ),
        }
      }
      return {
        authorized: true,
        isAdmin: false,
        isAuthenticated: true,
        isGuest: true,
        permissions: guestPermissions,
        shareTokenSessionId: sessionId,
      }
    }

    return {
      authorized: true,
      isAdmin: false,
      isAuthenticated: true,
      isGuest: false,
      permissions: ['view', 'comment', 'download', 'approve'],
      shareTokenSessionId: sessionId,
    }
  }

  if (!shareContext) {
    return {
      authorized: false,
      isAdmin: false,
      isAuthenticated: false,
      errorResponse: NextResponse.json(
        { error: 'Authentication required', authMode },
        { status: 401 }
      )
    }
  }

  if (shareContext.projectId !== projectId) {
    return {
      authorized: false,
      isAdmin: false,
      isAuthenticated: false,
      errorResponse: NextResponse.json(
        { error: 'Access denied' },
        { status: 401 }
      )
    }
  }

  const isGuest = !!shareContext.guest
  const permissions = Array.isArray(shareContext.permissions) ? shareContext.permissions : []

  if (!allowGuest && isGuest) {
    return {
      authorized: false,
      isAdmin: false,
      isAuthenticated: true,
      isGuest: true,
      permissions,
      errorResponse: NextResponse.json(
        { error: 'Guest access is restricted for this action' },
        { status: 403 }
      )
    }
  }

  if (requiredPermission && !permissions.includes(requiredPermission)) {
    return {
      authorized: false,
      isAdmin: false,
      isAuthenticated: true,
      isGuest,
      permissions,
      errorResponse: NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }
  }

  if (
    requiredAnyPermission &&
    requiredAnyPermission.length > 0 &&
    !requiredAnyPermission.some(permission => permissions.includes(permission))
  ) {
    return {
      authorized: false,
      isAdmin: false,
      isAuthenticated: true,
      isGuest,
      permissions,
      errorResponse: NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }
  }

  return {
    authorized: true,
    isAdmin: false,
    isAuthenticated: true,
    isGuest,
    permissions,
    shareTokenSessionId: shareContext.sessionId,
  }
}

export async function fetchProjectWithVideos(
  token: string,
  isGuest: boolean,
  guestLatestOnly: boolean,
  projectId: string
) {
  if (isGuest && guestLatestOnly) {
    const allVideos = await prisma.video.findMany({
      where: {
        projectId,
        status: 'READY',
      },
      orderBy: { version: 'desc' },
    })

    const latestVideoIds: string[] = []
    const seenNames = new Set<string>()
    for (const video of allVideos) {
      if (!seenNames.has(video.name)) {
        latestVideoIds.push(video.id)
        seenNames.add(video.name)
      }
    }

    return prisma.project.findUnique({
      where: { slug: token },
      include: {
        videos: {
          where: {
            id: { in: latestVideoIds },
            status: 'READY',
          },
          orderBy: { version: 'desc' },
          include: {
            _count: { select: { assets: { where: { uploadCompletedAt: { not: null } } } } },
            group: { select: { sortOrder: true } },
          },
        },
      },
    })
  }

  return prisma.project.findUnique({
    where: { slug: token },
    include: {
      videos: {
        where: { status: 'READY' as const },
        orderBy: { version: 'desc' },
        include: {
          _count: { select: { assets: { where: { uploadCompletedAt: { not: null } } } } },
          group: { select: { sortOrder: true } },
        },
      },
    },
  })
}
