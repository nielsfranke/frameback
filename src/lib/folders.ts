/**
 * Frameback studio folders: create/rename/delete, move projects in undoable
 * batches, archive/restore in bulk. Folders are studio-only and never affect access.
 */
import { Prisma } from '@prisma/client'
import { prisma } from './db'
import { invalidateShareTokensByProject } from './session-invalidation'
import { logError } from './logging'

async function withDeadlockRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err: any) {
      const code = err?.code || err?.meta?.code
      const isDeadlock = code === '40P01' || (typeof err?.message === 'string' && err.message.includes('40P01'))
      if (!isDeadlock || attempt >= maxRetries) throw err
    }
  }
}

export class FolderError extends Error {
  constructor(public code: 'NOT_FOUND' | 'INVALID' | 'ALREADY_UNDONE' | 'CONFLICT', message: string) {
    super(message)
  }
}

export const MAX_FOLDER_NAME = 80

type Tx = Prisma.TransactionClient
/** Moves take a shared lock on the target folder; deleting takes an exclusive one. */
async function lockFolderShared(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Folder" WHERE id = ${id} FOR SHARE`
  if (!rows.length) throw new FolderError('NOT_FOUND', 'Folder not found')
}
async function lockFolderExclusive(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Folder" WHERE id = ${id} FOR UPDATE`
  return rows.length > 0
}
export const normalizeFolderName = (name: string) => name.replace(/\s+/g, ' ').trim()

function validName(name: string) {
  const n = normalizeFolderName(name)
  if (!n || n.length > MAX_FOLDER_NAME) throw new FolderError('INVALID', 'Folder name must be 1-80 characters')
  return n
}

/** Levels below the root, counting the top-level folder as 1 (e.g. Kunde › 2026 › Kampagne). */
export const MAX_FOLDER_DEPTH = 4

/**
 * Every change to the tree shape (create in a parent, move, delete) runs under this one
 * transaction-scoped lock, so the cycle and depth checks below see a stable tree.
 */
async function lockTree(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('frameback:folder-tree'))`
}

async function treeOf(tx: Tx) {
  const rows = await tx.folder.findMany({ select: { id: true, parentId: true } })
  const parent = new Map(rows.map((r) => [r.id, r.parentId]))
  const children = new Map<string, string[]>()
  for (const r of rows) if (r.parentId) children.set(r.parentId, [...(children.get(r.parentId) ?? []), r.id])
  const depth = (id: string) => { let d = 0; for (let c: string | null | undefined = id; c && d <= rows.length; c = parent.get(c)) d++; return d }
  const height = (id: string): number => 1 + Math.max(0, ...(children.get(id) ?? []).map(height))
  const isInside = (id: string, ancestor: string) => { for (let c: string | null | undefined = id; c; c = parent.get(c)) if (c === ancestor) return true; return false }
  return { depth, height, isInside }
}

export async function createFolder(name: string, parentId: string | null = null) {
  const n = validName(name)
  if (!parentId) return prisma.folder.create({ data: { name: n }, select: { id: true, name: true, parentId: true } })
  return prisma.$transaction(async (tx) => {
    await lockTree(tx)
    await lockFolderShared(tx, parentId)
    if ((await treeOf(tx)).depth(parentId) + 1 > MAX_FOLDER_DEPTH) throw new FolderError('INVALID', `Folders can be nested ${MAX_FOLDER_DEPTH} levels deep`)
    return tx.folder.create({ data: { name: n, parentId }, select: { id: true, name: true, parentId: true } })
  })
}

/** Put a folder (with everything inside) into another folder, or to the top level (null). */
export const moveFolder = (id: string, parentId: string | null) => updateFolder(id, { parentId })

/** Rename and/or move in one transaction: either both apply or neither. */
export async function updateFolder(id: string, change: { name?: string; parentId?: string | null }) {
  const name = change.name !== undefined ? validName(change.name) : undefined
  return prisma.$transaction(async (tx) => {
    if (change.parentId !== undefined) {
      const parentId = change.parentId
      await lockTree(tx)
      if (!(await lockFolderExclusive(tx, id))) throw new FolderError('NOT_FOUND', 'Folder not found')
      if (parentId) {
        await lockFolderShared(tx, parentId)
        const tree = await treeOf(tx)
        if (tree.isInside(parentId, id)) throw new FolderError('INVALID', 'A folder cannot go into itself')
        if (tree.depth(parentId) + tree.height(id) > MAX_FOLDER_DEPTH) throw new FolderError('INVALID', `Folders can be nested ${MAX_FOLDER_DEPTH} levels deep`)
      }
    }
    const res = await tx.folder.updateMany({
      where: { id },
      data: { ...(name !== undefined ? { name } : {}), ...(change.parentId !== undefined ? { parentId: change.parentId } : {}) },
    })
    if (res.count === 0) throw new FolderError('NOT_FOUND', 'Folder not found')
    return tx.folder.findUniqueOrThrow({ where: { id }, select: { id: true, name: true, parentId: true } })
  })
}

export async function renameFolder(id: string, name: string) {
  const n = validName(name)
  const res = await prisma.folder.updateMany({ where: { id }, data: { name: n } })
  if (res.count === 0) throw new FolderError('NOT_FOUND', 'Folder not found')
  return { id, name: n }
}

/** Projects and subfolders inside move up one level (to the parent, or to "no folder"). */
export async function deleteFolder(id: string) {
  return prisma.$transaction(async (tx) => {
    await lockTree(tx)
    if (!(await lockFolderExclusive(tx, id))) throw new FolderError('NOT_FOUND', 'Folder not found')
    const { parentId } = await tx.folder.findUniqueOrThrow({ where: { id }, select: { parentId: true } })
    if (parentId) await lockFolderShared(tx, parentId)
    const now = new Date()
    await tx.project.updateMany({ where: { folderId: id }, data: { folderId: parentId, folderChangedAt: now, folderBatchId: null } })
    await tx.folder.updateMany({ where: { parentId: id }, data: { parentId } })
    const res = await tx.folder.deleteMany({ where: { id } })
    if (res.count === 0) throw new FolderError('NOT_FOUND', 'Folder not found')
    return { id, parentId }
  })
}

export interface MoveInput {
  projectIds: string[]
  /** Target folder; null = "no folder". Ignored when newFolderName is given. */
  folderId: string | null
  /** Create this folder and move into it (recorded so undo can remove it again) */
  newFolderName?: string
  /** Several new folders at once, e.g. "sort by client": projectId -> folder name */
  actorUserId?: string
}

export async function moveProjects(input: MoveInput) {
  const ids = [...new Set(input.projectIds)]
  if (ids.length === 0) throw new FolderError('INVALID', 'No projects given')
  return withDeadlockRetry(() => prisma.$transaction(async (tx) => {
    const now = new Date()
    const createdFolderIds: string[] = []
    let target = input.folderId
    if (input.newFolderName !== undefined) {
      const f = await tx.folder.create({ data: { name: validName(input.newFolderName) } })
      target = f.id
      createdFolderIds.push(f.id)
    } else if (target) {
      await lockFolderShared(tx, target)
    }
    const projects = await tx.$queryRaw<Array<{ id: string; folderId: string | null }>>`
      SELECT id, "folderId" FROM "Project" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
    if (projects.length !== ids.length) throw new FolderError('NOT_FOUND', 'Project not found')
    const moving = projects.filter((p) => p.folderId !== target)
    const batch = await tx.folderMoveBatch.create({
      data: {
        createdAt: now,
        createdFolderIds,
        actorUserId: input.actorUserId ?? null,
        items: { create: moving.map((p) => ({ projectId: p.id, prevFolderId: p.folderId, newFolderId: target })) },
      },
      select: { id: true },
    })
    if (moving.length) {
      await tx.project.updateMany({ where: { id: { in: moving.map((p) => p.id) } }, data: { folderId: target, folderChangedAt: now, folderBatchId: batch.id } })
    }
    return { batchId: batch.id, moved: moving.length, folderId: target }
  }))
}

/**
 * Several targets in one batch ("Nach Kunde ordnen"): each entry moves its projects
 * into an existing folder or a newly created one. Only projects without a folder are touched.
 */
export async function moveProjectsGrouped(groups: Array<{ folderId?: string; newFolderName?: string; projectIds: string[] }>, actorUserId?: string) {
  return withDeadlockRetry(() => prisma.$transaction(async (tx) => {
    const now = new Date()
    const createdFolderIds: string[] = []
    const items: Array<{ projectId: string; prevFolderId: string | null; newFolderId: string }> = []
    const allIds = [...new Set(groups.flatMap((g) => g.projectIds))]
    if (allIds.length === 0) throw new FolderError('INVALID', 'No projects given')

    // Lock existing target folders in deterministic ID order BEFORE locking projects
    // (consistent Folder -> Project lock order prevents deadlocks with moveProjects/deleteFolder).
    const existingFolderIds = [...new Set(groups.map((g) => g.folderId).filter((id): id is string => !!id))].sort()
    for (const fid of existingFolderIds) {
      await lockFolderShared(tx, fid)
    }

    const locked = await tx.$queryRaw<Array<{ id: string; folderId: string | null }>>`
      SELECT id, "folderId" FROM "Project" WHERE id IN (${Prisma.join(allIds)}) ORDER BY id FOR UPDATE`
    const current = new Map(locked.map((p) => [p.id, p.folderId]))

    for (const g of groups) {
      const eligible = g.projectIds.filter((pid) => current.has(pid) && current.get(pid) === null)
      if (eligible.length === 0) continue

      let target = g.folderId
      if (!target) {
        const f = await tx.folder.create({ data: { name: validName(g.newFolderName ?? '') } })
        target = f.id
        createdFolderIds.push(f.id)
      }
      for (const pid of eligible) {
        if (current.get(pid) !== null) continue
        items.push({ projectId: pid, prevFolderId: null, newFolderId: target })
        current.set(pid, target)
      }
    }

    const batch = await tx.folderMoveBatch.create({
      data: { createdAt: now, createdFolderIds, actorUserId: actorUserId ?? null, items: { create: items } },
      select: { id: true },
    })

    // Batch update per destination folder instead of N+1 individual updates
    const byTarget = new Map<string, string[]>()
    for (const it of items) {
      const list = byTarget.get(it.newFolderId)
      if (list) list.push(it.projectId)
      else byTarget.set(it.newFolderId, [it.projectId])
    }
    for (const [targetFolderId, pids] of byTarget) {
      await tx.project.updateMany({
        where: { id: { in: pids } },
        data: { folderId: targetFolderId, folderChangedAt: now, folderBatchId: batch.id },
      })
    }

    return { batchId: batch.id, moved: items.length }
  }))
}

/**
 * Undo a move batch. A project is only moved back while the batch is still the last
 * thing that placed it (Project.folderBatchId). Folders the batch created are removed
 * only if they have no projects AND no subfolders afterwards (under tree + exclusive folder lock).
 */
export async function undoMoveBatch(batchId: string) {
  return withDeadlockRetry(() => prisma.$transaction(async (tx) => {
    const [batch] = await tx.$queryRaw<Array<{ id: string; createdAt: Date; undoneAt: Date | null; createdFolderIds: string[] }>>`
      SELECT id, "createdAt", "undoneAt", "createdFolderIds" FROM "FolderMoveBatch" WHERE id = ${batchId} FOR UPDATE`
    if (!batch) throw new FolderError('NOT_FOUND', 'Batch not found')
    if (batch.undoneAt) throw new FolderError('ALREADY_UNDONE', 'Already undone')

    if (batch.createdFolderIds.length > 0) {
      await lockTree(tx)
    }

    const items = await tx.folderMoveItem.findMany({ where: { batchId } })
    const now = new Date()
    let reverted = 0
    let skipped = 0
    if (items.length) {
      // Lock ALL involved folders (previous + batch-created) in deterministic ID order BEFORE projects
      // to prevent Folder <-> Project lock-order inversion deadlocks with moveProjects.
      const prevIds = [...new Set(items.map((i) => i.prevFolderId).filter((x): x is string => !!x))].sort()
      const allFolderIds = [...new Set([...prevIds, ...batch.createdFolderIds])].sort()
      const lockedFolders = allFolderIds.length > 0
        ? await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM "Folder" WHERE id IN (${Prisma.join(allFolderIds)}) ORDER BY id FOR UPDATE`
        : []
      const existing = new Set(lockedFolders.map((f) => f.id))

      const projectIds = [...new Set(items.map((i) => i.projectId))]
      const projects = await tx.$queryRaw<Array<{ id: string; folderBatchId: string | null }>>`
        SELECT id, "folderBatchId" FROM "Project" WHERE id IN (${Prisma.join(projectIds)}) ORDER BY id FOR UPDATE`
      const byId = new Map(projects.map((p) => [p.id, p]))

      // Batch updates grouped by destination folder (null or folderId) instead of N+1 updates
      const revertByTarget = new Map<string | null, string[]>()
      for (const it of items) {
        const p = byId.get(it.projectId)
        if (!p || p.folderBatchId !== batchId) { skipped++; continue }
        const back = it.prevFolderId && existing.has(it.prevFolderId) ? it.prevFolderId : null
        const list = revertByTarget.get(back)
        if (list) list.push(it.projectId)
        else revertByTarget.set(back, [it.projectId])
        reverted++
      }
      for (const [backFolderId, pids] of revertByTarget) {
        await tx.project.updateMany({
          where: { id: { in: pids } },
          data: { folderId: backFolderId, folderChangedAt: now, folderBatchId: null },
        })
      }
    }

    for (const fid of [...batch.createdFolderIds].sort()) {
      if (!(await lockFolderExclusive(tx, fid))) continue
      const [projectsLeft, childrenLeft] = await Promise.all([
        tx.project.count({ where: { folderId: fid } }),
        tx.folder.count({ where: { parentId: fid } }),
      ])
      if (projectsLeft === 0 && childrenLeft === 0) {
        await tx.folder.delete({ where: { id: fid } })
      }
    }

    await tx.folderMoveBatch.update({ where: { id: batchId }, data: { undoneAt: now } })
    return { reverted, skipped }
  }))
}

const RESTORABLE = new Set(['IN_REVIEW', 'APPROVED', 'SHARE_ONLY'])

/**
 * Archive projects; returns the previous status of each plus a stamp (updatedAt after
 * archiving), so undo restores exactly and never undoes a later archive/restore cycle.
 */
export async function archiveProjects(projectIds: string[]) {
  const ids = [...new Set(projectIds)]
  if (ids.length === 0) {
    return { previous: {} as Record<string, string>, stamps: {} as Record<string, string> }
  }
  const result = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT id, status::text FROM "Project" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
    const toArchive = rows.filter((r) => r.status !== 'ARCHIVED')
    const stamps: Record<string, string> = {}
    for (const r of toArchive) {
      // status only: approval metadata stays, so restoring APPROVED is lossless
      const u = await tx.project.update({ where: { id: r.id }, data: { status: 'ARCHIVED' }, select: { updatedAt: true } })
      stamps[r.id] = u.updatedAt.toISOString()
    }
    return {
      archivedIds: toArchive.map((r) => r.id),
      previous: Object.fromEntries(toArchive.map((r) => [r.id, r.status])) as Record<string, string>,
      stamps,
    }
  })

  // Best-effort revoke active share sessions for archived projects
  for (const pid of result.archivedIds) {
    await invalidateShareTokensByProject(pid).catch((err) => {
      logError(`[FOLDERS] Failed to invalidate share sessions after archiving project ${pid}:`, err)
    })
  }

  return { previous: result.previous, stamps: result.stamps }
}

/**
 * Restore archived projects, optionally to a given earlier status. With a stamp (undo
 * of an archive) only while the project is unchanged since that archive.
 */
export async function restoreProjects(items: Array<{ id: string; status?: string; stamp?: string }>) {
  return prisma.$transaction(async (tx) => {
    let restored = 0
    for (const it of items) {
      const status = it.status && RESTORABLE.has(it.status) ? it.status : 'IN_REVIEW'
      const res = await tx.project.updateMany({
        where: { id: it.id, status: 'ARCHIVED', ...(it.stamp ? { updatedAt: new Date(it.stamp) } : {}) },
        data: { status: status as 'IN_REVIEW' | 'APPROVED' | 'SHARE_ONLY' },
      })
      restored += res.count
    }
    return { restored }
  })
}

/**
 * "Abschließen" / "Wieder öffnen": done projects leave the active lists, but unlike the
 * archive their share link stays live. Rows are locked, so two parallel calls never both
 * report the same project. Returns what changed plus a stamp (updatedAt afterwards); an
 * undo passes the stamps and only reverts projects nobody has touched since.
 */
export async function setProjectsCompleted(items: Array<{ id: string; stamp?: string }>, completed: boolean) {
  const ids = [...new Set(items.map((i) => i.id))]
  if (ids.length === 0) throw new FolderError('INVALID', 'No projects given')
  const stampOf = new Map(items.filter((i) => i.stamp).map((i) => [i.id, i.stamp!]))
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string; completedAt: Date | null; updatedAt: Date }>>`
      SELECT id, "completedAt", "updatedAt" FROM "Project" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
    const changed: string[] = []
    const stamps: Record<string, string> = {}
    for (const r of rows) {
      if ((r.completedAt !== null) === completed) continue
      const stamp = stampOf.get(r.id)
      if (stamp && r.updatedAt.toISOString() !== stamp) continue // changed since: leave it
      const u = await tx.project.update({ where: { id: r.id }, data: { completedAt: completed ? new Date() : null }, select: { updatedAt: true } })
      changed.push(r.id)
      stamps[r.id] = u.updatedAt.toISOString()
    }
    return { changed, stamps }
  })
}
