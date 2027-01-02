'use client'

/**
 * Frameback share view: lean video player with comment markers.
 * Uses the existing token stream URLs (/api/content/<token>); watermark vs. clean file is
 * decided server-side. Keyboard: Space/K play-pause, ←/→ 5 s, M mute, F fullscreen.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Maximize, Pause, Play, Volume2, VolumeX } from 'lucide-react'
import { formatSeconds } from './api'

export interface Marker {
  id: string
  seconds: number
  label: string
  count: number
  studio: boolean
  mine?: boolean
}

export interface PlayerHandle {
  seek: (seconds: number) => void
  pause: () => void
  currentTime: () => number
}

interface Props {
  src: string
  poster?: string | null
  duration: number
  markers: Marker[]
  showPreviewBadge: boolean
  vertical?: boolean
  onTime?: (seconds: number) => void
  onMarker?: (commentId: string) => void
  /** Marker to highlight (e.g. the comment that was just clicked) */
  activeMarkerId?: string | null
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))

const Player = forwardRef<PlayerHandle, Props>(function Player(
  { src, poster, duration: knownDuration, markers, showPreviewBadge, vertical, onTime, onMarker, activeMarkerId },
  ref
) {
  const t = useTranslations('fbShare')
  const video = useRef<HTMLVideoElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const sliderRef = useRef<HTMLDivElement>(null)
  const scrubbingRef = useRef(false)
  const pendingSeekRef = useRef<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(knownDuration || 0)
  const [videoError, setVideoError] = useState(false)

  const applySeek = useCallback((s: number) => {
    const v = video.current
    const target = Number.isFinite(s) && s >= 0 ? s : 0
    if (!v || v.readyState < 1) {
      // Queue seek until loadedmetadata so deep-links (?t=) work reliably on slow networks
      pendingSeekRef.current = target
      setTime(target)
      onTime?.(target)
      return
    }
    const max = v.duration && Number.isFinite(v.duration) ? v.duration : duration
    const clamped = clamp(target, 0, Math.max(0, max))
    v.currentTime = clamped
    pendingSeekRef.current = null
    setTime(clamped)
    onTime?.(clamped)
  }, [duration, onTime])

  useImperativeHandle(ref, () => ({
    seek: (s) => applySeek(s),
    pause: () => video.current?.pause(),
    currentTime: () => video.current?.currentTime ?? 0,
  }), [applySeek])

  useEffect(() => { setTime(0); setPlaying(false); setVideoError(false) }, [src])

  const toggle = useCallback(() => {
    const v = video.current
    if (!v) return
    if (v.paused) void v.play().catch(() => {})
    else v.pause()
  }, [])

  const fullscreen = useCallback(() => {
    const el = frame.current
    const v = video.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null
    if (document.fullscreenElement) {
      void document.exitFullscreen()
      return
    }
    if (el?.requestFullscreen) {
      void el.requestFullscreen().catch(() => { v?.webkitEnterFullscreen?.() })
    } else if (v?.webkitEnterFullscreen) {
      v.webkitEnterFullscreen()
    }
  }, [])

  const seekBy = useCallback((delta: number) => {
    const v = video.current
    if (!v) return
    applySeek(v.currentTime + delta)
  }, [applySeek])

  const onKey = (e: React.KeyboardEvent) => {
    // Ignore browser shortcuts (Ctrl+F, Cmd+R, Alt+...)
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const target = e.target as HTMLElement
    const tag = target.tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || target.isContentEditable) return

    const key = e.key.toLowerCase()
    // Let focused buttons handle Space/Enter natively, but still allow player shortcuts (K, M, F, arrows)
    if (tag === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return

    if (e.key === 'Home') { e.preventDefault(); applySeek(0) }
    else if (e.key === 'End') { e.preventDefault(); applySeek(Math.max(0, (video.current?.duration || duration) - 0.1)) }
    else if (e.key === ' ' || key === 'k') { e.preventDefault(); toggle() }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seekBy(-5) }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seekBy(5) }
    else if (key === 'm') { e.preventDefault(); setMuted((m) => !m) }
    else if (key === 'f') { e.preventDefault(); fullscreen() }
  }

  const seekFromClientX = (clientX: number) => {
    const el = sliderRef.current
    if (!el || duration <= 0) return
    const r = el.getBoundingClientRect()
    if (r.width <= 0) return
    const ratio = clamp((clientX - r.left) / r.width, 0, 1)
    applySeek(ratio * duration)
  }

  const pct = duration > 0 ? clamp((time / duration) * 100, 0, 100) : 0

  return (
    // The whole player (video + controls) goes fullscreen, so controls stay usable there
    <div
      ref={frame}
      tabIndex={-1}
      onKeyDown={onKey}
      className="flex flex-col gap-3 outline-none [&:fullscreen]:bg-black [&:fullscreen]:p-4 [&:fullscreen]:text-white"
    >
      <div
        className={`relative flex items-center justify-center overflow-hidden rounded-xl bg-black [:fullscreen_&]:max-h-none [:fullscreen_&]:flex-1 ${
          vertical
            // Portrait: real 9:16 frame, as large as the viewport allows, centered
            ? 'mx-auto aspect-[9/16] h-[min(52vh,calc((100vw-2rem)*16/9))] max-w-full md:h-[min(56vh,62rem)]'
            : 'aspect-video max-h-[62vh] w-full'
        }`}
      >
        <video
          ref={video}
          src={src || undefined}
          poster={poster || undefined}
          muted={muted}
          playsInline
          preload="metadata"
          className="h-full w-full object-contain"
          onClick={() => { frame.current?.focus({ preventScroll: true }); toggle() }}
          onPlay={() => { setPlaying(true); setVideoError(false) }}
          onPause={() => setPlaying(false)}
          onError={() => { setPlaying(false); setVideoError(true) }}
          onLoadedMetadata={(e) => {
            const loadedDur = e.currentTarget.duration || knownDuration
            setDuration(loadedDur)
            setVideoError(false)
            if (pendingSeekRef.current !== null) {
              const clamped = clamp(pendingSeekRef.current, 0, Math.max(0, loadedDur))
              e.currentTarget.currentTime = clamped
              pendingSeekRef.current = null
              setTime(clamped)
              onTime?.(clamped)
            }
          }}
          onTimeUpdate={(e) => { setTime(e.currentTarget.currentTime); onTime?.(e.currentTarget.currentTime) }}
        />
        {videoError && (
          <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80 p-4 text-center text-sm text-white">
            <p>{t('streamUnavailable')}</p>
            <button
              type="button"
              onClick={() => {
                setVideoError(false)
                video.current?.load()
              }}
              className="rounded-md bg-white/15 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/25"
            >
              {t('retry')}
            </button>
          </div>
        )}
        {showPreviewBadge && (
          <span className="pointer-events-none absolute right-3 top-3 rounded-md bg-black/55 px-2 py-1 text-[11px] font-bold uppercase tracking-widest text-white/85">
            {t('previewBadge')}
          </span>
        )}
        {!playing && (
          <button
            type="button"
            onClick={() => { frame.current?.focus({ preventScroll: true }); toggle() }}
            aria-label={t('play')}
            className="absolute flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white transition hover:bg-black/75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          >
            <Play className="ml-1 h-7 w-7 fill-current" />
          </button>
        )}
      </div>

      <div className="flex items-center gap-2 sm:gap-3">
        <button
          type="button"
          onClick={toggle}
          aria-label={playing ? t('pause') : t('play')}
          className="flex h-10 w-10 flex-none items-center justify-center rounded-lg border bg-card hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [:fullscreen_&]:border-white/20 [:fullscreen_&]:bg-white/15 [:fullscreen_&]:text-white [:fullscreen_&]:hover:bg-white/25"
        >
          {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
        </button>
        <span className="min-w-[74px] text-xs tabular-nums text-muted-foreground sm:min-w-[88px] sm:text-sm [:fullscreen_&]:text-white/80">
          {formatSeconds(time)} / {formatSeconds(duration)}
        </span>

        {/* Sibling layout: comment marker buttons sit in a separate layer above the slider (avoids nested-interactive ARIA violation) */}
        <div className="relative h-11 flex-1">
          <div className="pointer-events-none absolute inset-x-0 top-0 h-[24px]">
            {markers.map((m) => {
              const active = m.id === activeMarkerId || Math.abs(time - m.seconds) < 0.5
              const markerPct = duration > 0 ? clamp((m.seconds / duration) * 100, 0, 100) : 0
              const colorClass = m.studio ? 'bg-primary' : m.mine ? 'bg-emerald-600' : 'bg-violet-600'
              return (
                <button
                  key={m.id}
                  type="button"
                  data-marker
                  onClick={() => onMarker?.(m.id)}
                  onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') e.stopPropagation() }}
                  title={m.label}
                  aria-label={m.label}
                  aria-pressed={active}
                  className={`pointer-events-auto absolute top-0 -ml-[11px] flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 text-[9px] font-bold text-white shadow-sm transition-transform before:absolute before:-inset-2 before:content-[''] ${colorClass} ${active ? 'z-10 scale-125 border-white ring-2 ring-primary' : 'border-background'}`}
                  style={{ left: `${markerPct}%` }}
                >
                  {m.count > 1 ? m.count : m.label.slice(0, 2)}
                </button>
              )
            })}
          </div>
          <div
            ref={sliderRef}
            role="slider"
            tabIndex={0}
            aria-label={t('timeline')}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(time)}
            aria-valuetext={formatSeconds(time)}
            onPointerDown={(e) => {
              scrubbingRef.current = true
              e.currentTarget.setPointerCapture(e.pointerId)
              seekFromClientX(e.clientX)
            }}
            onPointerMove={(e) => {
              if (!scrubbingRef.current) return
              seekFromClientX(e.clientX)
            }}
            onPointerUp={(e) => {
              scrubbingRef.current = false
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId)
              }
            }}
            onPointerCancel={() => { scrubbingRef.current = false }}
            className="absolute inset-x-0 bottom-0 h-6 cursor-pointer touch-none rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
          >
            <div className="absolute inset-x-0 top-[11px] h-1 rounded-full bg-muted" />
            <div className="absolute left-0 top-[11px] h-1 rounded-full bg-primary" style={{ width: `${pct}%` }} />
            <div className="absolute top-[5px] -ml-2 h-4 w-4 rounded-full bg-white shadow ring-4 ring-primary/20" style={{ left: `${pct}%` }} />
          </div>
        </div>

        <button type="button" onClick={() => setMuted((m) => !m)} aria-label={muted ? t('unmute') : t('mute')} className="flex h-10 w-10 flex-none items-center justify-center rounded-lg hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [:fullscreen_&]:bg-white/15 [:fullscreen_&]:text-white [:fullscreen_&]:hover:bg-white/25">
          {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
        </button>
        <button type="button" onClick={fullscreen} aria-label={t('fullscreen')} className="flex h-10 w-10 flex-none items-center justify-center rounded-lg hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [:fullscreen_&]:bg-white/15 [:fullscreen_&]:text-white [:fullscreen_&]:hover:bg-white/25">
          <Maximize className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
})

export default Player
