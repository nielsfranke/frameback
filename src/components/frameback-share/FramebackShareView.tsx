'use client'
/* eslint-disable @next/next/no-img-element -- thumbnails are private, short-lived token URLs that must not pass through the image optimizer */

/**
 * Frameback client share view (FEATURE_NEW_SHARE). Rendered by SharePageClient after
 * authentication, so password / OTP / guest gates stay unchanged.
 * Design: docs/redesign/PLAN.md §4 and prototype v2.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  AlertTriangle, Check, ChevronDown, Clock, Download, FileText, Film, HelpCircle, Image as ImageIcon, Layers, Loader2, Lock, Pencil,
  RotateCcw, Send, Trash2, X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import BrandLogo from '@/components/BrandLogo'
import ThemeToggle from '@/components/ThemeToggle'
import LanguageToggle from '@/components/LanguageToggle'
import DOMPurify from 'isomorphic-dompurify'
import { secondsToTimecode, timecodeToSeconds } from '@/lib/timecode'
import Player, { type Marker, type PlayerHandle } from './Player'
import { APP_NAME, SOURCE_CODE_URL, UPSTREAM_NAME, UPSTREAM_URL } from '@/lib/app-brand'
import {
  authHeaders, formatSeconds, initials, loadVideoUrls, newIdempotencyKey, posterUrl,
  type ShareComment, type ShareVideo, type VideoUrls,
} from './api'

const naturalCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

type Status = 'draft' | 'ready' | 'changes' | 'approved'

interface Props {
  slug: string
  project: any
  shareToken: string | null
  authenticatedName?: string | null
  reviewFlow: boolean
  defaultQuality: '720p' | '1080p' | '2160p'
  onRefresh: () => Promise<void> | void
  onOpenPhotos?: () => void
  reverseShareAction?: ReactNode
}

interface Group { name: string; versions: ShareVideo[] } // versions: READY only, newest first

/** Studio names are often file names ("Imagefilm_2026_hoch"); show them readable. */
const displayName = (name: string) => name.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()

const statusOf = (v: ShareVideo, reviewFlow: boolean): Status => {
  if (v.approved || v.reviewState === 'APPROVED') return 'approved'
  if (!reviewFlow) return 'ready'
  if (v.reviewState === 'IN_REVIEW') return 'ready'
  if (v.reviewState === 'CHANGES_REQUESTED') return 'changes'
  return 'draft'
}
const statusDot: Record<Status, string> = {
  draft: 'text-muted-foreground', ready: 'text-primary', changes: 'text-warning', approved: 'text-success',
}

// Bounded cache for sanitized comment HTML so playback ticks never re-run DOMPurify on unchanged text
const SAFE_HTML_CACHE = new Map<string, string>()
const SAFE_HTML_CACHE_MAX = 500
const safeHtml = (html: string): string => {
  const hit = SAFE_HTML_CACHE.get(html)
  if (hit !== undefined) return hit
  const sanitized = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'a', 'p', 'br', 'ul', 'ol', 'li'],
    ALLOWED_ATTR: ['href', 'target', 'rel'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):)/i,
    ALLOW_DATA_ATTR: false,
    FORCE_BODY: true,
  })
  if (SAFE_HTML_CACHE.size >= SAFE_HTML_CACHE_MAX) {
    const firstKey = SAFE_HTML_CACHE.keys().next().value
    if (firstKey !== undefined) SAFE_HTML_CACHE.delete(firstKey)
  }
  SAFE_HTML_CACHE.set(html, sanitized)
  return sanitized
}
/** Stored content is sanitized HTML; the edit box works with plain text. */
const toPlainText = (html: string) =>
  typeof DOMParser !== 'undefined' ? new DOMParser().parseFromString(html, 'text/html').body.textContent || '' : html

function download(url: string) {
  // Only same-origin download URLs (token endpoints); never follow foreign URLs
  if (!url.startsWith('/') || url.startsWith('//')) return
  const a = document.createElement('a')
  a.href = url
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

const fmtDate = (iso?: string | null, locale?: string) => !iso ? '' : new Date(iso).toLocaleDateString(locale || undefined)

export default function FramebackShareView({
  slug, project, shareToken, authenticatedName, reviewFlow, defaultQuality, onRefresh, onOpenPhotos, reverseShareAction,
}: Props) {
  const t = useTranslations('fbShare')
  const locale = useLocale()
  const player = useRef<PlayerHandle>(null)
  // Guest links are view-only: no comments, decisions, downloads or status (API omits them)
  const guest = !!project.isGuest

  // ---- videos -------------------------------------------------------------
  const groups: Group[] = useMemo(() => {
    const byName = (project.videosByName || {}) as Record<string, ShareVideo[]>
    return Object.entries(byName)
      .map(([name, list]) => ({
        name,
        versions: [...list].filter((v) => v.status === 'READY').sort((a, b) => b.version - a.version),
      }))
      .filter((g) => g.versions.length > 0)
      .sort((a, b) => {
        // Studio-defined position first (0 = not positioned, goes last), then natural
        // name order so "Clip 2" comes before "Clip 10"
        const pa = a.versions[0].groupSortOrder || Number.MAX_SAFE_INTEGER
        const pb = b.versions[0].groupSortOrder || Number.MAX_SAFE_INTEGER
        return pa - pb || naturalCompare.compare(a.name, b.name)
      })
  }, [project.videosByName])

  const [groupName, setGroupName] = useState<string | null>(() => {
    const fromUrl = typeof window !== 'undefined' ? new URL(window.location.href).searchParams.get('video') : null
    return fromUrl && groups.some((g) => g.name === fromUrl) ? fromUrl : groups[0]?.name ?? null
  })
  const group = groups.find((g) => g.name === groupName) ?? groups[0]
  const [versionId, setVersionId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    const sp = new URL(window.location.href).searchParams
    const vParam = sp.get('version')
    if (!vParam || !group) return null
    const match = group.versions.find(
      (v) => v.id === vParam || String(v.version) === vParam || v.versionLabel === vParam
    )
    return match && match.id !== group.versions[0]?.id ? match.id : null
  })
  const current = group?.versions[0]
  const selected = group?.versions.find((v) => v.id === versionId) ?? current
  const isOld = !!selected && !!current && selected.id !== current.id
  const status = selected ? statusOf(selected, reviewFlow) : 'draft'

  const [urls, setUrls] = useState<(VideoUrls & { videoId: string }) | null>(null)
  const [urlError, setUrlError] = useState<string | null>(null)
  const [urlAttempt, setUrlAttempt] = useState(0)
  const [posters, setPosters] = useState<Record<string, string | null>>({})
  const [time, setTime] = useState(0)
  const exactTimeRef = useRef(0)
  const handlePlayerTime = useCallback((sec: number) => {
    exactTimeRef.current = sec
    // Only re-render UI when the displayed whole second changes (1 Hz instead of 4 Hz)
    const whole = Math.floor(sec)
    setTime((prev) => (prev === whole ? prev : whole))
  }, [])

  // Deep-link support for ?t=<seconds> and ?comment=<id> (applied independently once ready)
  const deepLinkTimeAppliedRef = useRef(false)
  const deepLinkCommentAppliedRef = useRef(false)

  // Stream URL per version. Re-requested when the approval changes (watermark vs clean file).
  useEffect(() => {
    if (!selected) return
    let cancelled = false
    setUrls(null)
    setUrlError(null)
    exactTimeRef.current = 0
    setTime(0)
    loadVideoUrls(slug, shareToken, selected, defaultQuality)
      .then((u) => {
        if (cancelled) return
        if (!u.stream) setUrlError(t('streamUnavailable'))
        else setUrls({ ...u, videoId: selected.id })
      })
      .catch(() => { if (!cancelled) setUrlError(t('streamUnavailable')) })
    return () => { cancelled = true }
  }, [slug, shareToken, selected?.id, selected?.approved, defaultQuality, urlAttempt]) // eslint-disable-line react-hooks/exhaustive-deps
  const urlsReady = !!urls && urls.videoId === selected?.id

  const posterKey = useMemo(() => groups.map((g) => g.versions[0].id).join(','), [groups])
  useEffect(() => {
    if (!posterKey) return
    let cancelled = false
    const ids = posterKey.split(',').filter(Boolean)
    Promise.allSettled(ids.map(async (id) => [id, await posterUrl(slug, shareToken, id)] as const))
      .then((results) => {
        if (cancelled) return
        const entries = results
          .filter((r): r is PromiseFulfilledResult<readonly [string, string | null]> => r.status === 'fulfilled')
          .map((r) => r.value)
        setPosters(Object.fromEntries(entries))
      })
    return () => { cancelled = true }
  }, [posterKey, slug, shareToken])

  const selectVersion = (v: ShareVideo | null) => {
    const nextId = v && current && v.id !== current.id ? v.id : null
    setVersionId(nextId)
    setVerMenu(false)
    setChangesNote('')
    setEditing(null)
    setHighlight(null)
    setTyping(false)
    const url = new URL(window.location.href)
    if (v && nextId) url.searchParams.set('version', String(v.version))
    else url.searchParams.delete('version')
    window.history.replaceState(null, '', url)
  }

  const pickGroup = (name: string) => {
    setGroupName(name)
    setVersionId(null)
    setNavOpen(false)
    setVerMenu(false)
    setChangesNote('')
    setEditing(null)
    setHighlight(null)
    setTyping(false)
    const url = new URL(window.location.href)
    url.searchParams.set('video', name)
    url.searchParams.delete('version')
    window.history.replaceState(null, '', url)
  }

  // ---- name (no account) ----------------------------------------------------
  const nameKey = `fb:name:${slug}`
  const [name, setName] = useState('')
  const [welcome, setWelcome] = useState(false)
  const welcomeCheckedRef = useRef<string | null>(null)
  useEffect(() => {
    if (welcomeCheckedRef.current === slug) return
    welcomeCheckedRef.current = slug
    let stored: string | null = null
    try { stored = localStorage.getItem(nameKey) } catch { /* private mode */ }
    const recipient = project.recipients?.find((r: any) => r.id === project.authenticatedRecipientId)
    const initial = stored || authenticatedName || recipient?.name || ''
    setName(initial)
    // Welcome steps follow the project setting "Kunden-Tutorial anzeigen"; shown once per device
    let seen = false
    try { seen = localStorage.getItem(`fb:welcome:${slug}`) === '1' } catch { /* ignore */ }
    if (!project.isGuest && project.showClientTutorial !== false && !seen) setWelcome(true)
  }, [nameKey, slug, authenticatedName, project.recipients, project.authenticatedRecipientId, project.showClientTutorial, project.isGuest])
  const closeWelcome = () => {
    if (name.trim()) saveName(name)
    try { localStorage.setItem(`fb:welcome:${slug}`, '1') } catch { /* ignore */ }
    setWelcome(false)
  }
  const saveName = (value: string) => {
    const v = value.trim()
    setName(v)
    try { localStorage.setItem(nameKey, v) } catch { /* ignore */ }
  }

  // ---- comments ---------------------------------------------------------------
  const [comments, setComments] = useState<ShareComment[]>([])
  const feedback = project.feedbackEnabled !== false && !project.isGuest
  const commentsAbortRef = useRef<AbortController | null>(null)
  const loadComments = useCallback(async () => {
    if (!feedback) return
    commentsAbortRef.current?.abort()
    const controller = new AbortController()
    commentsAbortRef.current = controller
    try {
      const res = await fetch(`/api/share/${slug}/comments`, {
        headers: authHeaders(shareToken),
        cache: 'no-store',
        signal: controller.signal,
      })
      if (res.ok && !controller.signal.aborted) {
        setComments(await res.json())
      } else if (!res.ok && !controller.signal.aborted) {
        setToast({ text: t('failed') })
      }
    } catch (err) {
      if ((err as any)?.name !== 'AbortError' && !controller.signal.aborted) {
        setToast({ text: t('failed') })
      }
    }
  }, [feedback, slug, shareToken, t])
  useEffect(() => {
    void loadComments()
    return () => { commentsAbortRef.current?.abort() }
  }, [loadComments])

  const fps = selected?.fps || 24
  // Own comments stay visually marked (`isMine`) everywhere, while editing/deleting is
  // intentionally disabled on superseded older versions (`isOld`) to preserve review history.
  const myName = name.replace(/\s+/g, ' ').trim().toLowerCase()
  type EnrichedComment = Omit<ShareComment, 'replies'> & { isMine: boolean; seconds: number; replies?: EnrichedComment[] }
  const enrichComment = useCallback((c: ShareComment, fallbackSec = 0): EnrichedComment => {
    const isMine = !c.isInternal && (!!c.canEdit || (!!myName && toPlainText(c.authorName || '').replace(/\s+/g, ' ').trim().toLowerCase() === myName))
    const seconds = c.timecode ? timecodeToSeconds(c.timecode, fps) : fallbackSec
    return {
      ...c,
      isMine,
      seconds,
      canEdit: !c.deleted && !isOld && isMine,
      replies: c.replies?.map((r) => enrichComment(r, seconds)),
    }
  }, [myName, isOld, fps])
  const versionComments = useMemo<EnrichedComment[]>(
    () => comments
      .filter((c) => c.videoId === selected?.id)
      .map((c) => enrichComment(c, 0))
      .sort((a, b) => a.seconds - b.seconds),
    [comments, selected?.id, enrichComment]
  )
  const markers: Marker[] = useMemo(() => {
    const bySecond = new Map<number, typeof versionComments>()
    for (const c of versionComments) {
      // Comments without a timestamp are stored as 00:00:00:00 (seconds === 0); do not clutter 0:00 with markers
      if (c.deleted || c.seconds <= 0) continue
      const k = Math.floor(c.seconds)
      bySecond.set(k, [...(bySecond.get(k) ?? []), c])
    }
    return [...bySecond.values()].map((list) => ({
      id: list[0].id,
      seconds: list[0].seconds, // exact, so marker and playhead line up after a jump
      label: list.length > 1 ? `${list.length} ${t('comments')}` : initials(list[0].authorName),
      count: list.length,
      studio: list[0].isInternal,
      mine: list[0].isMine,
    }))
  }, [versionComments, t])
  const commentCountFor = (videoId: string) => comments.filter((c) => c.videoId === videoId && !c.deleted).length

  // Names people already used in this project (recipients + client comment authors), for a quick pick
  const knownNames = useMemo(() => {
    const set = new Set<string>()
    for (const r of project.recipients ?? []) if (r?.name) set.add(String(r.name).trim())
    const walk = (list: ShareComment[]) => list.forEach((c) => {
      if (!c.isInternal && !c.deleted && c.authorName) set.add(c.authorName.trim())
      if (c.replies) walk(c.replies)
    })
    walk(comments)
    set.delete('')
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [project.recipients, comments])
  const [editingName, setEditingName] = useState(false)
  // Optional email: only used to tell this person when the studio replies (throttled, unsubscribable)
  const emailKey = `fb:email:${slug}`
  const [email, setEmail] = useState('')
  useEffect(() => { try { setEmail(localStorage.getItem(emailKey) || '') } catch { /* ignore */ } }, [emailKey])
  // Reply e-mails need SMTP; without it the field is hidden and nothing is stored
  const replyMail = !!project.smtpConfigured
  const emailValid = !replyMail || !email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  const saveEmail = (v: string) => {
    const e = v.trim()
    setEmail(e)
    try { if (e) localStorage.setItem(emailKey, e); else localStorage.removeItem(emailKey) } catch { /* ignore */ }
  }

  const [tab, setTab] = useState<'comments' | 'files'>('comments')
  const [draft, setDraft] = useState<Record<string, string>>({})
  const draftKey = selected?.id ?? ''
  const [withTime, setWithTime] = useState(true)
  const [posting, setPosting] = useState(false)
  const [savingEdit, setSavingEdit] = useState(false)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [highlight, setHighlight] = useState<string | null>(null)
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null)
  useEffect(() => { if (!toast) return; const id = setTimeout(() => setToast(null), 6000); return () => clearTimeout(id) }, [toast])

  const sendingRef = useRef(false)
  const send = async () => {
    const raw = draft[draftKey] || ''
    const content = raw.trim()
    if (!content || !selected || sendingRef.current) return
    if (!name.trim()) { setEditingName(true); setTimeout(() => document.getElementById('fb-composer-name')?.focus(), 0); return }
    if (!emailValid) { setEditingName(true); setTimeout(() => document.getElementById('fb-composer-email')?.focus(), 0); return }
    saveName(name)
    saveEmail(email)
    setEditingName(false)
    sendingRef.current = true
    setPosting(true)
    try {
      const res = await fetch('/api/comments', {
        method: 'POST',
        headers: authHeaders(shareToken, true),
        body: JSON.stringify({
          projectId: project.id,
          videoId: selected.id,
          videoVersion: selected.version,
          timecode: secondsToTimecode(withTime ? exactTimeRef.current : 0, fps),
          content,
          isInternal: false,
          authorName: name || undefined,
          ...(replyMail && email.trim() && emailValid ? { authorEmail: email.trim(), notifyReplies: true } : {}),
        }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t('failed'))
      setComments(await res.json())
      // Clear only what was sent; text typed during the request stays
      setDraft((d) => ({ ...d, [draftKey]: d[draftKey] === raw ? '' : d[draftKey] }))
      setToast({ text: canRequestChanges ? t('commentSentCollect') : t('commentSent') })
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : t('failed') })
    } finally {
      sendingRef.current = false
      setPosting(false)
    }
  }

  const mutate = async (url: string, method: string, body?: unknown) => {
    const res = await fetch(url, {
      method,
      // The name lets people edit their comments on any device (server checks it)
      headers: { ...authHeaders(shareToken, !!body), ...(name.trim() ? { 'X-Commenter-Name': encodeURIComponent(name.trim()) } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t('failed'))
  }
  const saveEdit = async () => {
    if (!editing?.text.trim() || savingEdit) return
    setSavingEdit(true)
    try { await mutate(`/api/comments/${editing.id}`, 'PATCH', { content: editing.text }); setEditing(null); await loadComments() }
    catch (e) { setToast({ text: e instanceof Error ? e.message : t('failed') }) }
    finally { setSavingEdit(false) }
  }
  const remove = async (id: string) => {
    try {
      await mutate(`/api/comments/${id}`, 'DELETE')
      await loadComments()
      setToast({ text: t('commentDeleted'), undo: async () => { await mutate(`/api/comments/${id}/restore`, 'POST'); await loadComments() } })
    } catch (e) { setToast({ text: e instanceof Error ? e.message : t('failed') }) }
  }
  const jumpTo = useCallback((c: { id: string; seconds: number }) => {
    player.current?.seek(c.seconds)
    player.current?.pause()
    setHighlight(c.id)
    setTab('comments')
    setTimeout(() => document.getElementById(`fbc-${c.id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 30)
  }, [])

  // Apply ?t= deep-link once player URLs are ready (Player queues seek until loadedmetadata)
  useEffect(() => {
    if (!urlsReady || deepLinkTimeAppliedRef.current || typeof window === 'undefined') return
    deepLinkTimeAppliedRef.current = true
    const tParam = new URL(window.location.href).searchParams.get('t')
    if (tParam) {
      const secs = Number(tParam)
      if (Number.isFinite(secs) && secs >= 0) {
        player.current?.seek(secs)
      }
    }
  }, [urlsReady])

  // Apply ?comment= deep-link once comments have actually loaded into the DOM
  useEffect(() => {
    if (deepLinkCommentAppliedRef.current || typeof window === 'undefined') return
    const commentParam = new URL(window.location.href).searchParams.get('comment')
    if (!commentParam) {
      deepLinkCommentAppliedRef.current = true
      return
    }
    const exists = comments.some((c) => c.id === commentParam || (c.replies ?? []).some((r) => r.id === commentParam))
    if (!exists) return
    deepLinkCommentAppliedRef.current = true
    setHighlight(commentParam)
    setTab('comments')
    const raf = requestAnimationFrame(() => {
      document.getElementById(`fbc-${commentParam}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(raf)
  }, [comments])

  // ---- decisions ------------------------------------------------------------
  const canDecide = !!selected && !isOld && !project.isGuest && project.clientCanApprove !== false && status === 'ready'
  const canRequestChanges = canDecide && reviewFlow
  const [dialog, setDialog] = useState<null | 'approve' | 'changes' | 'help'>(null)
  // The decision target is frozen when the dialog opens; a refresh cannot swap the version.
  const [target, setTarget] = useState<{ videoId: string; version: number; name: string; versionLabel: string; createdAt: string } | null>(null)
  const decidingRef = useRef(false)
  const [changesNote, setChangesNote] = useState('')
  const [deciding, setDeciding] = useState(false)
  const decisionKey = useRef(newIdempotencyKey())
  const openDialog = (d: 'approve' | 'changes') => {
    if (!selected || !canDecide) return
    decisionKey.current = newIdempotencyKey()
    setTarget({ videoId: selected.id, version: selected.version, name: selected.name, versionLabel: selected.versionLabel, createdAt: selected.createdAt })
    setDialog(d)
  }
  // Close a decision dialog when its target is no longer decidable (refresh, new version)
  useEffect(() => {
    if ((dialog === 'approve' || dialog === 'changes') && target && (!canDecide || selected?.id !== target.videoId) && !decidingRef.current) {
      setDialog(null)
      setTarget(null)
    }
  }, [dialog, target, canDecide, selected?.id])
  const clientCommentIds = versionComments.filter((c) => !c.isInternal && !c.deleted).map((c) => c.id)

  const approve = async () => {
    if (!target || decidingRef.current) return
    decidingRef.current = true
    setDeciding(true)
    try {
      const res = await fetch(`/api/projects/${project.id}/approve`, {
        method: 'POST',
        headers: { ...authHeaders(shareToken, true), 'Idempotency-Key': decisionKey.current },
        body: JSON.stringify({ selectedVideoId: target.videoId, authorName: name || undefined }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t('failed'))
      setDialog(null)
      setToast({ text: t('approvedToast', { name: displayName(target.name), version: target.versionLabel }) })
      setTarget(null)
      await onRefresh()
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : t('failed') })
    } finally {
      decidingRef.current = false
      setDeciding(false)
    }
  }
  const requestChanges = async () => {
    if (!target || decidingRef.current) return
    decidingRef.current = true
    setDeciding(true)
    try {
      const res = await fetch(`/api/share/${slug}/decisions`, {
        method: 'POST',
        headers: { ...authHeaders(shareToken, true), 'Idempotency-Key': decisionKey.current },
        body: JSON.stringify({ videoId: target.videoId, kind: 'REQUEST_CHANGES', authorName: name || undefined, note: changesNote || null, commentIds: clientCommentIds }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t('failed'))
      setDialog(null)
      setChangesNote('')
      setTarget(null)
      setToast({ text: t('changesToast') })
      await onRefresh()
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : t('failed') })
    } finally {
      decidingRef.current = false
      setDeciding(false)
    }
  }

  // ---- files ----------------------------------------------------------------
  const [assetState, setAssetState] = useState<{ videoId: string; list: Array<{ id: string; fileName: string; fileSize: string; category?: string | null }> } | null>(null)
  const assets = assetState && assetState.videoId === selected?.id ? assetState.list : []
  const [showThumbs, setShowThumbs] = useState(false)
  const [showExtra, setShowExtra] = useState(false)
  useEffect(() => {
    if (!selected?.hasAssets) { setAssetState(null); return }
    let cancelled = false
    const videoId = selected.id
    fetch(`/api/videos/${videoId}/assets`, { headers: authHeaders(shareToken), cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { assets: [] }))
      .then((d) => { if (!cancelled) setAssetState({ videoId, list: d.assets || [] }) })
      .catch(() => { if (!cancelled) setAssetState({ videoId, list: [] }) })
    return () => { cancelled = true }
  }, [selected?.id, selected?.hasAssets, shareToken])
  const isApproved = (v?: ShareVideo) => !!v && (!!v.approved || v.reviewState === 'APPROVED')
  const finalAvailable = isApproved(selected) && project.allowAssetDownload !== false
  const lockReason = project.allowAssetDownload === false
    ? t('downloadsDisabled')
    : isOld ? t('onlyApprovedVersion') : t('availableAfterApproval')
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null)
  const tokenDownload = async (key: string, url: string, body: unknown = {}) => {
    if (downloadingKey) return
    setDownloadingKey(key)
    try {
      const res = await fetch(url, { method: 'POST', headers: authHeaders(shareToken, true), body: JSON.stringify(body) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.url) throw new Error(data.error || t('failed'))
      download(data.url)
    } catch (e) { setToast({ text: e instanceof Error ? e.message : t('failed') }) }
    finally { setDownloadingKey(null) }
  }
  const images = assets.filter((a) => a.category === 'image')
  const others = assets.filter((a) => a.category !== 'image')

  // ---- layout state -----------------------------------------------------------
  const [navOpen, setNavOpen] = useState(false)
  const [verMenu, setVerMenu] = useState(false)
  const navRef = useRef<HTMLDivElement>(null)
  const verMenuRef = useRef<HTMLDivElement>(null)
  const verBtn = useRef<HTMLButtonElement>(null)
  const [typing, setTyping] = useState(false)
  const typingHandlers = useMemo(() => [() => setTyping(true), () => setTyping(false)] as [() => void, () => void], [])

  useEffect(() => { setTyping(false) }, [selected?.id, tab, isOld])

  useEffect(() => {
    if (!verMenu && !navOpen) return
    const onDown = (e: MouseEvent) => {
      if (verMenu && verMenuRef.current && !verMenuRef.current.contains(e.target as Node)) setVerMenu(false)
      if (navOpen && navRef.current && !navRef.current.contains(e.target as Node)) setNavOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (verMenu) { setVerMenu(false); verBtn.current?.focus() }
        if (navOpen) setNavOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [verMenu, navOpen])

  const approvedCount = groups.filter((g) => isApproved(g.versions[0])).length
  const showNav = groups.length + (project.hasPhotos ? 1 : 0) > 1
  const showDecisionBar = canDecide

  const headerBar = (
    <header className="flex flex-none items-center gap-3 border-b bg-card px-4 py-2.5">
      <BrandLogo height={28} />
      <div className="flex min-w-0 flex-col">
        <b className="truncate text-[15px]">{project.title}</b>
        {(project.companyName || project.clientName) && <span className="truncate text-xs text-muted-foreground">{project.companyName || project.clientName}</span>}
      </div>
      <div className="ml-auto flex items-center gap-1">
        {reverseShareAction}
        <Button variant="ghost" size="sm" aria-label={t('help')} onClick={() => setDialog('help')}><HelpCircle className="h-4 w-4 sm:mr-1.5" /><span className="hidden sm:inline">{t('help')}</span></Button>
        <LanguageToggle />
        <ThemeToggle />
      </div>
    </header>
  )

  if (!group || !selected) {
    return (
      <div className="flex min-h-screen flex-col bg-background">
        {headerBar}
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center text-muted-foreground">
          <p>{t('noVideos')}</p>
          {project.hasPhotos && onOpenPhotos && (
            <Button variant="outline" onClick={onOpenPhotos}>
              <ImageIcon className="mr-2 h-4 w-4" />{t('openPhotos')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  const navList = (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between px-2 pb-1 text-sm">
        <b>{t('videos')}</b>
        {!guest && <span className="text-xs text-muted-foreground">{t('approvedOf', { done: approvedCount, total: groups.length })}</span>}
      </div>
      {groups.map((g, i) => {
        const s = statusOf(g.versions[0], reviewFlow)
        const active = g.name === group.name
        return (
          <button
            key={g.name}
            type="button"
            onClick={() => pickGroup(g.name)}
            aria-current={active ? 'true' : undefined}
            className={`flex w-full items-center gap-3 rounded-lg border p-2 text-left transition ${active ? 'border-border bg-muted' : 'border-transparent hover:bg-muted/60'}`}
          >
            <span className="relative aspect-video w-[76px] flex-none overflow-hidden rounded-md bg-muted">
              {posters[g.versions[0].id] && <img src={posters[g.versions[0].id]!} alt="" className="h-full w-full object-cover" />}
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <b className="line-clamp-3 break-words text-sm font-semibold" title={g.name}>
                {groups.length > 1 && <span className="mr-1 tabular-nums text-muted-foreground">{i + 1}.</span>}
                {displayName(g.name)}
              </b>
              {!guest && (
                <span className={`flex items-center gap-1.5 text-xs ${statusDot[s]}`}>
                  <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
                  {t(`status.${s}`)}
                </span>
              )}
            </span>
          </button>
        )
      })}
      {project.hasPhotos && onOpenPhotos && (
        <>
          <div className="px-2 pb-1 pt-3 text-sm"><b>{t('photos')}</b></div>
          <button type="button" onClick={onOpenPhotos} className="flex w-full items-center gap-3 rounded-lg border border-transparent p-2 text-left hover:bg-muted/60">
            <span className="flex aspect-video w-[76px] flex-none items-center justify-center rounded-md bg-muted"><ImageIcon className="h-5 w-5 text-muted-foreground" /></span>
            <b className="text-sm font-semibold">{t('openPhotos')}</b>
          </button>
        </>
      )}
    </div>
  )

  const statusLine = () => {
    if (guest) return (
      <div className="flex items-start gap-2.5 rounded-xl bg-muted p-3 text-sm text-muted-foreground">
        <HelpCircle className="mt-0.5 h-4 w-4 flex-none" /><span>{t('guestNotice')}</span>
      </div>
    )
    if (isOld) return null
    if (status === 'draft') return (
      <div className="flex items-start gap-2.5 rounded-xl bg-muted p-3 text-sm text-muted-foreground">
        <Clock className="mt-0.5 h-4 w-4 flex-none" /><span><b className="text-foreground">{t('draftTitle')}</b> {t('draftText')}</span>
      </div>
    )
    if (status === 'changes') return (
      <div className="flex items-start gap-2.5 rounded-xl bg-warning-visible p-3 text-sm text-warning">
        <RotateCcw className="mt-0.5 h-4 w-4 flex-none" /><span><b>{t('changesTitle')}</b> {t('changesText')}</span>
      </div>
    )
    if (status === 'approved') return (
      <div className="flex flex-wrap items-center gap-2.5 rounded-xl bg-success-visible p-3 text-sm text-success">
        <Check className="h-4 w-4 flex-none" /><span className="flex-1"><b>{t('approvedTitle')}</b></span>
        <Button size="sm" onClick={() => setTab('files')}><Download className="mr-1.5 h-4 w-4" />{t('download')}</Button>
      </div>
    )
    return null
  }

  return (
    <div className={`flex min-h-screen flex-col bg-background md:h-dvh md:overflow-hidden ${showDecisionBar ? 'pb-[calc(6.5rem+env(safe-area-inset-bottom))] md:pb-0' : ''} ${typing ? 'fb-typing' : ''}`}>
      {/* top bar */}
      {headerBar}

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {showNav && <aside className="hidden w-[280px] flex-none overflow-y-auto border-r bg-card p-3 lg:block">{navList}</aside>}

        {/* stage */}
        <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3.5 p-4 md:overflow-y-auto md:p-5">
          {showNav && (
            <div ref={navRef} className="relative lg:hidden">
              <button type="button" onClick={() => setNavOpen((o) => !o)} aria-expanded={navOpen} className="flex w-full items-center gap-3 rounded-xl border bg-card p-2 text-left">
                <span className="aspect-video w-14 flex-none overflow-hidden rounded bg-muted">
                  {posters[current!.id] && <img src={posters[current!.id]!} alt="" className="h-full w-full object-cover" />}
                </span>
                <span className="flex min-w-0 flex-1 flex-col"><b className="line-clamp-2 break-words text-sm">{groups.length > 1 && <span className="mr-1 tabular-nums text-muted-foreground">{groups.indexOf(group) + 1}.</span>}{displayName(group.name)}</b>
                  {!guest && <span className={`text-xs ${statusDot[statusOf(current!, reviewFlow)]}`}>{t(`status.${statusOf(current!, reviewFlow)}`)}</span>}</span>
                <span className="flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">{t('itemsCount', { n: groups.length + (project.hasPhotos ? 1 : 0) })}<ChevronDown className="h-4 w-4" /></span>
              </button>
              {navOpen && <div className="absolute inset-x-0 top-full z-40 mt-1.5 max-h-[70vh] overflow-y-auto rounded-xl border bg-card p-1.5 shadow-xl">{navList}</div>}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold break-words">{displayName(group.name)}</h1>
            {group.versions.length > 1 ? (
              <div ref={verMenuRef} className="relative">
                <button ref={verBtn} type="button" onClick={() => setVerMenu((m) => !m)} aria-expanded={verMenu} aria-haspopup="menu" className="inline-flex h-9 items-center gap-2 rounded-lg border bg-card px-3 text-sm font-semibold">
                  {t('version', { n: selected.version })}
                  {!isOld && <span className="text-xs font-semibold text-success">· {t('current')}</span>}
                  <ChevronDown className="h-4 w-4" />
                </button>
                {verMenu && (
                  <div role="menu" onKeyDown={(e) => { if (e.key === 'Escape') { setVerMenu(false); verBtn.current?.focus() } }}
                    className="absolute left-0 top-11 z-30 max-h-[60vh] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border bg-card p-1.5 shadow-xl">
                    {group.versions.map((v, i) => (
                      <button key={v.id} role="menuitem" type="button" autoFocus={v.id === selected.id} onClick={() => { selectVersion(i === 0 ? null : v); verBtn.current?.focus() }}
                        className={`grid w-full grid-cols-[1fr_auto] gap-x-2 rounded-lg p-2.5 text-left hover:bg-muted ${v.id === selected.id ? 'bg-primary-visible' : ''}`}>
                        <b className="text-sm">{t('version', { n: v.version })}{i === 0 ? ` · ${t('current')}` : ''}</b>
                        <span className="text-xs text-muted-foreground">{fmtDate(v.createdAt, locale)}</span>
                        <small className="col-span-2 text-xs text-muted-foreground">{t('commentsCount', { n: commentCountFor(v.id) })}{v.versionNote ? ` · ${v.versionNote}` : ''}</small>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">{t('version', { n: selected.version })}</span>
            )}
          </div>

          {isOld ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warning-visible px-3.5 py-2.5 text-sm font-medium text-warning">
              <span className="flex items-center gap-2"><AlertTriangle className="h-4 w-4 flex-none" />{t('oldVersion', { n: current!.version })}</span>
              <Button size="sm" variant="outline" className="bg-card text-foreground hover:bg-muted" onClick={() => selectVersion(null)}>{t('toCurrent')}</Button>
            </div>
          ) : selected.versionNote ? (
            <p className="m-0 text-sm text-muted-foreground"><b className="font-semibold text-foreground">{t('newIn', { n: selected.version })}</b> {selected.versionNote}</p>
          ) : null}

          {urlError ? (
            <div className="flex aspect-video max-h-[62vh] flex-col items-center justify-center gap-3 rounded-xl bg-muted p-6 text-center text-sm text-muted-foreground">
              {urlError}
              <Button size="sm" variant="outline" onClick={() => setUrlAttempt((n) => n + 1)}>{t('retry')}</Button>
            </div>
          ) : urlsReady ? (
            <Player
              key={selected.id}
              ref={player}
              src={urls!.stream}
              poster={urls!.poster}
              duration={selected.duration}
              markers={markers}
              showPreviewBadge={!selected.approved || isOld}
              vertical={!!selected.height && !!selected.width && selected.height > selected.width}
              onTime={handlePlayerTime}
              onMarker={(id) => { const c = versionComments.find((x) => x.id === id); if (c) jumpTo(c) }}
              activeMarkerId={highlight}
            />
          ) : (
            <div className="flex aspect-video max-h-[62vh] items-center justify-center rounded-xl bg-muted text-sm text-muted-foreground">{t('loading')}</div>
          )}

          {statusLine()}

          {showDecisionBar && (
            <div className="fb-decision fixed inset-x-0 bottom-0 z-40 flex flex-wrap items-center gap-3 rounded-t-2xl border bg-card p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-2xl md:static md:rounded-xl md:p-4 md:shadow-none">
              <div className="flex min-w-0 flex-1 basis-full items-start gap-2.5 md:basis-auto">
                <span className="mt-1.5 h-2.5 w-2.5 flex-none rounded-full bg-primary" aria-hidden />
                <div><b className="block">{t('readyTitle', { n: selected.version })}</b>
                  <span className="hidden text-sm text-muted-foreground md:block">{reviewFlow ? t('readyText') : t('readyTextLegacy')}</span></div>
              </div>
              <div className="flex w-full gap-2 md:w-auto">
                {canRequestChanges && <Button variant="outline" className="flex-1 md:flex-none" onClick={() => openDialog('changes')}>{t('requestChanges')}</Button>}
                <Button className="flex-1 bg-success text-success-foreground hover:bg-success/90 md:flex-none" onClick={() => openDialog('approve')}><Check className="mr-1.5 h-4 w-4" />{t('approve')}</Button>
              </div>
            </div>
          )}
        </section>

        {/* side panel (not for view-only guest links) */}
        {!guest && <aside className="flex min-h-0 w-full flex-none flex-col border-t bg-card md:h-full md:w-[380px] md:border-l md:border-t-0 lg:w-[400px]">
          <div
            role="tablist"
            className="flex flex-none gap-1 border-b px-3 pt-2"
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault()
                const next = tab === 'comments' ? 'files' : 'comments'
                setTab(next)
                document.getElementById(`fb-tab-${next}`)?.focus()
              }
            }}
          >
            {(['comments', 'files'] as const).map((k) => (
              <button key={k} id={`fb-tab-${k}`} role="tab" type="button" tabIndex={tab === k ? 0 : -1} aria-selected={tab === k} aria-controls="fb-tabpanel" onClick={() => setTab(k)}
                className={`-mb-px border-b-2 px-3 py-2.5 text-sm font-semibold ${tab === k ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground'}`}>
                {t(k)}{k === 'files' && !finalAvailable && (<><Lock className="ml-1.5 inline h-3 w-3 align-[-1px] text-muted-foreground" aria-hidden /><span className="sr-only"> ({lockReason})</span></>)}{k === 'comments' && versionComments.filter((c) => !c.deleted).length > 0 && (
                  <span className="ml-1.5 inline-grid min-w-5 place-items-center rounded-full bg-muted px-1.5 text-[11px]">{versionComments.filter((c) => !c.deleted).length}</span>
                )}
              </button>
            ))}
          </div>

          <div id="fb-tabpanel" role="tabpanel" aria-labelledby={`fb-tab-${tab}`} className="flex min-h-0 flex-1 flex-col">
          {tab === 'comments' ? (
            <>
              <div className="flex-1 overflow-y-auto p-3.5">
                {feedback && !isOld && (
                  <Button variant="outline" className="mb-3 w-full md:hidden" onClick={() => {
                    const el = document.getElementById('fb-composer') as HTMLTextAreaElement | null
                    el?.scrollIntoView({ block: 'center', behavior: 'smooth' }); el?.focus()
                  }}>
                    <Pencil className="mr-1.5 h-4 w-4" />{t('addComment')}
                  </Button>
                )}
                {!feedback && <p className="p-4 text-sm text-muted-foreground">{t('feedbackOff')}</p>}
                {feedback && versionComments.length === 0 && (
                  <div className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{t('noComments')}</div>
                )}
                {versionComments.map((c) => (
                  <CommentItem key={c.id} c={c} fps={fps} locale={locale} highlight={highlight === c.id}
                    editing={editing} setEditing={setEditing} savingEdit={savingEdit} onSave={saveEdit} onDelete={remove} onJump={jumpTo} t={t}
                    onTyping={typingHandlers} />
                ))}
              </div>
              {feedback && !isOld && (
                <div className="flex-none border-t p-3.5 pb-6 md:pb-4">
                  {canRequestChanges && <p className="mb-2 text-xs text-muted-foreground">{t('composerHint')}</p>}
                  {/* Name: required for the first comment, remembered on this device */}
                  {!name.trim() || editingName ? (
                    <div
                      className="mb-2"
                      onBlur={(e) => {
                        setTyping(false)
                        if (!e.currentTarget.contains(e.relatedTarget as Node) && name.trim() && emailValid) {
                          saveName(name)
                          saveEmail(email)
                          setEditingName(false)
                        }
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <label htmlFor="fb-composer-name" className="text-xs font-semibold">{t('yourName')}</label>
                        {name.trim() && emailValid && (
                          <button
                            type="button"
                            onClick={() => { saveName(name); saveEmail(email); setEditingName(false); document.getElementById('fb-composer')?.focus() }}
                            className="text-xs font-medium text-primary hover:underline"
                          >
                            {t('save')}
                          </button>
                        )}
                      </div>
                      <Input
                        id="fb-composer-name"
                        className="mt-1 h-9"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        onFocus={() => setTyping(true)}
                        onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) { e.preventDefault(); saveName(name); if (emailValid) saveEmail(email); setEditingName(false); document.getElementById('fb-composer')?.focus() } }}
                        list="fb-known-names"
                        autoComplete="name"
                        placeholder={t('namePlaceholder')}
                        required
                      />
                      {replyMail && <>
                      <label htmlFor="fb-composer-email" className="mt-2 block text-xs font-semibold">{t('emailForReplies')}</label>
                      <Input
                        id="fb-composer-email"
                        type="email"
                        inputMode="email"
                        autoComplete="email"
                        className="mt-1 h-9"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        onFocus={() => setTyping(true)}
                        onKeyDown={(e) => { if (e.key === 'Enter' && name.trim() && emailValid) { e.preventDefault(); saveName(name); saveEmail(email); setEditingName(false); document.getElementById('fb-composer')?.focus() } }}
                        aria-invalid={!emailValid}
                        aria-describedby="fb-composer-email-hint"
                        placeholder={t('emailPlaceholder')}
                      />
                      <p id="fb-composer-email-hint" className={`mt-1 text-[11px] ${emailValid ? 'text-muted-foreground' : 'text-destructive'}`}>
                        {emailValid ? t('emailForRepliesHint') : t('emailInvalid')}
                      </p>
                      </>}
                      {knownNames.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-1.5" aria-label={t('knownNames')}>
                          {knownNames.slice(0, 6).map((n) => (
                            <button key={n} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { saveName(n); setEditingName(false); document.getElementById('fb-composer')?.focus() }}
                              className="rounded-full border bg-muted px-2.5 py-1 text-xs font-medium hover:bg-primary-visible hover:text-primary">{n}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="mb-1.5 text-xs text-muted-foreground">
                      {t('commentingAs')} <b className="text-foreground">{name}</b>{email ? <span> · {t('repliesTo', { email })}</span> : null}{' '}
                      <button type="button" className="underline hover:text-foreground" onClick={() => { setEditingName(true); setTimeout(() => document.getElementById('fb-composer-name')?.focus(), 0) }}>{t('change')}</button>
                    </p>
                  )}
                  <datalist id="fb-known-names">{knownNames.map((n) => <option key={n} value={n} />)}</datalist>
                  <Textarea
                    id="fb-composer"
                    value={draft[draftKey] || ''}
                    onChange={(e) => setDraft((d) => ({ ...d, [draftKey]: e.target.value }))}
                    onFocus={() => { setTyping(true); player.current?.pause() }}
                    onBlur={() => setTyping(false)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send() }}
                    placeholder={t('placeholder')}
                    aria-label={t('placeholderLabel', { name: name || t('you') })}
                    maxLength={10000}
                  />
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <button type="button" aria-pressed={withTime} onClick={() => setWithTime((w) => !w)}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold ${withTime ? 'border-transparent bg-primary-visible text-primary' : 'bg-muted text-muted-foreground'}`}>
                      <Clock className="h-3.5 w-3.5" />{withTime ? t('atTime', { time: formatSeconds(time) }) : t('noTime')}
                    </button>
                    <Button size="sm" onClick={() => void send()} disabled={posting || !(draft[draftKey] || '').trim()}><Send className="mr-1.5 h-3.5 w-3.5" />{t('send')}</Button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="flex-1 overflow-auto p-3.5">
              {isOld && <p className="mb-2.5 flex items-center gap-2 rounded-lg bg-muted p-2.5 text-xs text-muted-foreground"><Layers className="h-4 w-4" />{t('filesOfOld', { n: selected.version })}</p>}
              <FileRow icon={<Film className="h-4 w-4" />} title={t('finalVideo')} sub={finalAvailable ? selected.originalFileName : lockReason}
                locked={!finalAvailable} loading={downloadingKey === 'final'} onDownload={() => tokenDownload('final', `/api/videos/${selected.id}/download-token`)} t={t} />
              {urlsReady && urls?.stream && project.allowAssetDownload && !project.isGuest && (
                <FileRow icon={<Film className="h-4 w-4" />} title={selected.approved ? t('previewClean') : t('previewWatermark')} sub={t('previewSub')}
                  onDownload={() => download(`${urls.stream}${urls.stream.includes('?') ? '&' : '?'}download=true`)} t={t} />
              )}
              {images.length > 0 && (
                <>
                  <button type="button" onClick={() => setShowThumbs((s) => !s)} aria-expanded={showThumbs} className="flex w-full items-center gap-1.5 px-0.5 pb-2 pt-3 text-left text-sm font-semibold">
                    <ChevronDown className={`h-4 w-4 transition ${showThumbs ? '' : '-rotate-90'}`} />{t('thumbnails')} <span className="text-muted-foreground">({images.length})</span>
                  </button>
                  {showThumbs && images.map((a) => (
                    <FileRow key={a.id} icon={<ImageIcon className="h-4 w-4" />} title={a.fileName} sub={finalAvailable ? '' : lockReason} locked={!finalAvailable}
                      loading={downloadingKey === a.id} onDownload={() => tokenDownload(a.id, `/api/videos/${selected.id}/assets/${a.id}/download-token`)} t={t} />
                  ))}
                </>
              )}
              {others.length > 0 && (
                <>
                  <button type="button" onClick={() => setShowExtra((s) => !s)} aria-expanded={showExtra} className="flex w-full items-center gap-1.5 px-0.5 pb-2 pt-3 text-left text-sm font-semibold">
                    <ChevronDown className={`h-4 w-4 transition ${showExtra ? '' : '-rotate-90'}`} />{t('moreFiles')} <span className="text-muted-foreground">({others.length})</span>
                  </button>
                  {showExtra && others.map((a) => (
                    <FileRow key={a.id} icon={<FileText className="h-4 w-4" />} title={a.fileName} sub={finalAvailable ? '' : lockReason} locked={!finalAvailable}
                      loading={downloadingKey === a.id} onDownload={() => tokenDownload(a.id, `/api/videos/${selected.id}/assets/${a.id}/download-token`)} t={t} />
                  ))}
                </>
              )}
              {finalAvailable && assets.length > 0 && (
                <>
                  <Button variant="outline" className="mt-3 w-full" disabled={!!downloadingKey} onClick={() => tokenDownload('zip', `/api/videos/${selected.id}/assets/download-zip-token`, { assetIds: assets.map((a) => a.id).slice(0, 50), includeVideo: true })}>
                    {downloadingKey === 'zip' ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Download className="mr-1.5 h-4 w-4" />}{t('downloadAll')}
                  </Button>
                  {assets.length > 50 && <p className="mt-1.5 text-xs text-muted-foreground">{t('zipLimit')}</p>}
                </>
              )}
            </div>
          )}
          </div>
        </aside>}
      </div>

      {/* AGPL-3.0: offer the source of this modified version at the bottom of the page */}
      <footer className="flex-none border-t bg-card/60 px-4 py-2 text-center text-[11px] text-muted-foreground">
        {APP_NAME} · {t('basedOn')} <a href={UPSTREAM_URL} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:underline">{UPSTREAM_NAME}</a>
        {' · '}<a href={SOURCE_CODE_URL} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:underline">{t('sourceCode')}</a> (AGPL-3.0)
      </footer>

      {/* dialogs */}
      <Dialog open={welcome} onOpenChange={(o) => { if (!o) closeWelcome() }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('welcomeTitle')}</DialogTitle>
            <DialogDescription>{t('welcomeIntro', { project: project.title })}</DialogDescription>
          </DialogHeader>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            <li><b className="text-foreground">{t('step1')}</b> {t('step1Text')}</li>
            <li><b className="text-foreground">{t('step2')}</b> {t('step2Text')}</li>
            <li><b className="text-foreground">{t('step3')}</b> {t('step3Text')}</li>
          </ol>
          <label htmlFor="fb-name" className="text-sm font-semibold">{t('yourName')} <span className="font-normal text-muted-foreground">({t('optionalNow')})</span></label>
          <p className="-mt-1 text-xs text-muted-foreground">{t('nameHint')}</p>
          <Input id="fb-name" value={name} onChange={(e) => setName(e.target.value)} list="fb-known-names" autoComplete="name" />
          <p className="text-xs text-muted-foreground">{t('noAccount')}</p>
          <DialogFooter><Button onClick={closeWelcome}>{t('start')}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'approve'} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('approveTitle', { n: target?.version ?? selected.version })}</DialogTitle>
            <DialogDescription>{t('approveIntro')}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-3 rounded-xl bg-muted p-3">
            <span className="aspect-video w-24 flex-none overflow-hidden rounded bg-background">{urlsReady && urls?.poster && <img src={urls.poster} alt="" className="h-full w-full object-cover" />}</span>
            <div><b>{displayName(target?.name ?? selected.name)}</b><div className="text-sm text-muted-foreground">{t('version', { n: target?.version ?? selected.version })} · {fmtDate(target?.createdAt ?? selected.createdAt, locale)}</div></div>
          </div>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>{t('approveBullet1')}</li><li>{t('approveBullet2')}</li><li>{t('approveBullet3')}</li>
          </ul>
          {clientCommentIds.length > 0 && (
            <p className="flex items-start gap-2 rounded-lg bg-warning-visible p-2.5 text-sm text-warning">
              <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" />{t('approveWarnComments', { n: clientCommentIds.length })}
            </p>
          )}
          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-between">
            <Button variant="ghost" onClick={() => setDialog(null)}>{t('cancel')}</Button>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
            {canRequestChanges && <Button variant="outline" onClick={() => openDialog('changes')}>{t('ratherRequestChanges')}</Button>}
            <Button className="bg-success text-success-foreground hover:bg-success/90" onClick={approve} disabled={deciding}><Check className="mr-1.5 h-4 w-4" />{t('approveConfirm', { n: target?.version ?? selected.version })}</Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'changes'} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('changesDialogTitle')}</DialogTitle>
            <DialogDescription>{t('changesDialogIntro', { n: clientCommentIds.length, name: displayName(target?.name ?? selected.name), version: target?.version ?? selected.version })}</DialogDescription>
          </DialogHeader>
          <label htmlFor="fb-changes" className="text-sm font-semibold">{t('summaryLabel')}</label>
          <Textarea id="fb-changes" value={changesNote} onChange={(e) => setChangesNote(e.target.value)} maxLength={2000} placeholder={t('summaryPlaceholder')} />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDialog(null)}>{t('cancel')}</Button>
            <Button onClick={requestChanges} disabled={deciding || (clientCommentIds.length === 0 && !changesNote.trim())}><Send className="mr-1.5 h-4 w-4" />{t('sendToStudio')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'help'} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('helpTitle')}</DialogTitle></DialogHeader>
          <ol className="list-decimal space-y-2 pl-5 text-sm text-muted-foreground">
            {[1, 2, 3, 4, 5].map((i) => <li key={i}><b className="text-foreground">{t(`help${i}Title`)}</b> – {t(`help${i}Text`)}</li>)}
          </ol>
          <DialogFooter><Button onClick={() => setDialog(null)}>{t('understood')}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {toast && (
        <div role="status" className={`fixed left-1/2 z-[60] flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-3 rounded-xl bg-foreground px-4 py-2.5 text-sm font-medium text-background shadow-2xl md:bottom-6 ${showDecisionBar ? 'bottom-32' : 'bottom-4'}`}>
          {toast.text}
          {toast.undo && <button type="button" className="font-bold underline" onClick={async () => {
            const u = toast.undo!
            try { await u(); setToast(null) } catch (e) { setToast({ text: e instanceof Error ? e.message : t('failed') }) }
          }}>{t('undo')}</button>}
          <button type="button" aria-label={t('close')} onClick={() => setToast(null)}><X className="h-4 w-4" /></button>
        </div>
      )}
    </div>
  )
}

function FileRow({ icon, title, sub, locked, loading, onDownload, t }: {
  icon: React.ReactNode; title?: string | null; sub?: string | null; locked?: boolean; loading?: boolean; onDownload: () => void; t: (k: string) => string
}) {
  return (
    <div className={`mb-2 flex items-center gap-3 rounded-xl border p-2.5 ${locked ? 'opacity-75' : ''}`}>
      <span className="flex h-9 w-9 flex-none items-center justify-center rounded-lg bg-muted text-muted-foreground">{locked ? <Lock className="h-4 w-4" /> : icon}</span>
      <span className="min-w-0 flex-1"><b className="block truncate text-sm">{title}</b>{sub && <span className="block truncate text-xs text-muted-foreground">{sub}</span>}</span>
      {!locked && (
        <Button size="sm" variant="outline" disabled={loading} onClick={onDownload} aria-label={`${title} – ${t('download')}`}>
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin sm:mr-1.5" /> : <Download className="h-3.5 w-3.5 sm:mr-1.5" />}<span className="hidden sm:inline">{t('download')}</span>
        </Button>
      )}
    </div>
  )
}

function CommentItem({ c, fps, locale, highlight, editing, setEditing, savingEdit, onSave, onDelete, onJump, t, onTyping }: {
  c: ShareComment & { seconds: number; isMine?: boolean }; fps: number; locale: string; highlight: boolean
  editing: { id: string; text: string } | null; setEditing: (e: { id: string; text: string } | null) => void
  savingEdit: boolean; onSave: () => void; onDelete: (id: string) => void; onJump: (c: { id: string; seconds: number }) => void
  t: (k: string, v?: Record<string, string | number>) => string
  onTyping?: [() => void, () => void]
}) {
  const replies = (c.replies || []).map((r) => ({ ...r, seconds: r.timecode ? timecodeToSeconds(r.timecode, fps) : c.seconds }))
  return (
    <div id={`fbc-${c.id}`} className={`rounded-xl p-3 ${highlight ? 'bg-primary-visible' : ''}`}>
      {c.deleted ? (
        <p className="text-sm italic text-muted-foreground">{t('deletedPlaceholder')}</p>
      ) : (
        <Bubble c={c} locale={locale} editing={editing} setEditing={setEditing} savingEdit={savingEdit} onSave={onSave} onDelete={onDelete} onJump={onJump} t={t} onTyping={onTyping} />
      )}
      {replies.filter((r) => !r.deleted).map((r) => (
        <div key={r.id} className="ml-7 mt-2">
          <Bubble c={r} locale={locale} editing={editing} setEditing={setEditing} savingEdit={savingEdit} onSave={onSave} onDelete={onDelete} onJump={onJump} t={t} onTyping={onTyping} hideTime />
        </div>
      ))}
    </div>
  )
}

function Bubble({ c, locale, editing, setEditing, savingEdit, onSave, onDelete, onJump, t, hideTime, onTyping }: {
  c: ShareComment & { seconds: number; isMine?: boolean }; locale: string
  editing: { id: string; text: string } | null; setEditing: (e: { id: string; text: string } | null) => void
  savingEdit: boolean; onSave: () => void; onDelete: (id: string) => void; onJump: (c: { id: string; seconds: number }) => void
  t: (k: string, v?: Record<string, string | number>) => string; hideTime?: boolean
  onTyping?: [() => void, () => void]
}) {
  const isEditing = editing?.id === c.id
  const mine = c.isMine ?? c.canEdit
  return (
    <div className="flex gap-2.5">
      <span className={`flex h-8 w-8 flex-none items-center justify-center rounded-full text-xs font-bold text-white ${c.isInternal ? 'bg-primary' : mine ? 'bg-emerald-600' : 'bg-violet-600'}`}>{initials(c.authorName)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
          <b>{c.authorName || (c.isInternal ? t('studio') : t('client'))}{mine && !c.isInternal ? ` (${t('you')})` : ''}</b>
          {c.isInternal && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-semibold text-muted-foreground">{t('studio')}</span>}
          <span className="text-xs text-muted-foreground">{new Date(c.createdAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}{c.editedAt ? ` · ${t('edited')}` : ''}</span>
        </div>
        {!hideTime && c.seconds > 0 && (
          <button type="button" onClick={() => onJump(c)} className="mt-1 inline-flex items-center gap-1 rounded-md bg-primary-visible px-2 py-0.5 text-xs font-semibold tabular-nums text-primary">
            <Clock className="h-3 w-3" />{formatSeconds(c.seconds)}
          </button>
        )}
        {isEditing ? (
          <>
            <Textarea
              className="mt-1.5"
              onFocus={onTyping?.[0]}
              onBlur={onTyping?.[1]}
              value={editing!.text}
              onChange={(e) => setEditing({ id: c.id, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { e.preventDefault(); setEditing(null) }
                else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSave() }
              }}
              aria-label={t('editComment')}
              autoFocus
            />
            <div className="mt-1.5 flex gap-2">
              <Button size="sm" onClick={onSave} disabled={savingEdit || !editing!.text.trim()}>{t('save')}</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(null)} disabled={savingEdit}>{t('cancel')}</Button>
            </div>
          </>
        ) : (
          <div className="mt-1 whitespace-pre-wrap break-words text-sm [&_a]:text-primary [&_a]:underline" dangerouslySetInnerHTML={{ __html: safeHtml(c.content) }} />
        )}
        {c.resolvedAt && !c.deleted && !c.parentId && (
          <div className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-success">
            <Check className="h-3 w-3" aria-hidden />
            {t('studioDone')}
          </div>
        )}
        {c.canEdit && !isEditing && (
          <div className="mt-1 flex gap-1">
            <button type="button" onClick={() => setEditing({ id: c.id, text: toPlainText(c.content) })} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"><Pencil className="h-3 w-3" />{t('edit')}</button>
            <button type="button" onClick={() => onDelete(c.id)} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"><Trash2 className="h-3 w-3" />{t('delete')}</button>
          </div>
        )}
      </div>
    </div>
  )
}
