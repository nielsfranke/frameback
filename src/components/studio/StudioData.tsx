'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { StudioFolder, StudioProject } from './views'

interface ReloadOptions {
  /** Skip triggering a fresh fetch if one is already running or finished within this window (ms). */
  ifStaleMs?: number
}

interface StudioData {
  enabled: boolean
  projects: StudioProject[]
  folders: StudioFolder[]
  loading: boolean
  hasLoaded: boolean
  error: boolean
  reload: (opts?: ReloadOptions) => Promise<void>
}

const Ctx = createContext<StudioData>({ enabled: false, projects: [], folders: [], loading: false, hasLoaded: false, error: false, reload: async () => {} })

/** One shared load of the overview data for the sidebar counts and the project list. */
export function StudioDataProvider({ enabled, children }: { enabled: boolean; children: React.ReactNode }) {
  const [projects, setProjects] = useState<StudioProject[]>([])
  const [folders, setFolders] = useState<StudioFolder[]>([])
  const [loading, setLoading] = useState(enabled)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [error, setError] = useState(false)
  const inflight = useRef<Promise<void> | null>(null)
  const dirty = useRef(false)
  const lastFetchedAt = useRef(0)

  // A reload requested while one is running (e.g. right after a mutation) must not be
  // satisfied by the older response: mark dirty and fetch once more afterwards.
  const reload = useCallback(async (opts?: ReloadOptions): Promise<void> => {
    if (!enabled) return
    if (opts?.ifStaleMs) {
      if (inflight.current) return inflight.current
      if (lastFetchedAt.current > 0 && Date.now() - lastFetchedAt.current < opts.ifStaleMs) return
    }
    if (inflight.current) { dirty.current = true; return inflight.current }
    inflight.current = (async () => {
      do {
        dirty.current = false
        try {
          const res = await apiFetch('/api/studio/projects', { cache: 'no-store' })
          if (!res.ok) throw new Error(String(res.status))
          const data = await res.json()
          setProjects(data.projects)
          setFolders(data.folders)
          setHasLoaded(true)
          setError(false)
          lastFetchedAt.current = Date.now()
        } catch {
          setError(true)
        }
      } while (dirty.current)
      setLoading(false)
      inflight.current = null
    })()
    return inflight.current
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    void reload()
    // Refresh counts when returning to the tab, throttled to at most once every 30s
    const onFocus = () => { if (document.visibilityState === 'visible') void reload({ ifStaleMs: 30_000 }) }
    document.addEventListener('visibilitychange', onFocus)
    return () => document.removeEventListener('visibilitychange', onFocus)
  }, [enabled, reload])

  const value = useMemo(
    () => ({ enabled, projects, folders, loading, hasLoaded, error, reload }),
    [enabled, projects, folders, loading, hasLoaded, error, reload]
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export const useStudioData = () => useContext(Ctx)
