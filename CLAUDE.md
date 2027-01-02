# Frameback (ViTransfer Fork)

## Conventions & Decisions
- **German UI & Email Tone:** Always use informal **"Du"** consistently across all German texts in `src/locales/de.json` (share view, client portal, emails, privacy banner, tutorials). Keep `src/locales/de.json` and `src/locales/en.json` strictly key-synchronized.
- **Older Video Versions in Client Review:** In `src/components/frameback-share/FramebackShareView.tsx`, a client's own comments stay visually marked (`isMine`), while editing and deleting are read-only on older superseded versions (`isOld`) to preserve review history.
- **Dialogs in Studio/Admin:** Use `ConfirmDialog` and `PromptDialog` (`src/components/studio/ConfirmDialog.tsx`) instead of browser `window.confirm`, `window.prompt`, or `window.alert`.
- **Accent Palette & Live Theme Updates:** `src/lib/accent-colors.ts` is the single source of truth for all 10 accent presets (WCAG AA >= 4.5:1 in light and dark mode, reused by `AppearanceSection`, `AccentColorProvider`, `brand.ts`, `logo-png`, and `email.ts`). Root layout SSR passes `initialAccentColor`/`initialDefaultTheme` via `React.cache()`, and settings saves dispatch `window.dispatchEvent(new CustomEvent('appearance-settings-updated', { detail: { accentColor, defaultTheme } }))` for live updates without extra mount fetches.
- **Local Verification without Live DB:**
  - `DATABASE_URL=postgresql://dummy:dummy@localhost:5432/dummy npx prisma validate`
  - `npx tsc --noEmit`
  - `npm run lint`
  - `npx vitest run tests/unit`
  - `SKIP_ENV_VALIDATION=1 npm run build`
- **Live Deploy (DeskMini):** Build `docker build -t vitransfer-next:<sha> .`, back up DB (`docker exec frameback-postgres-1 sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > ~/frameback/dumps/pre-<sha>-<ts>.dump`) and `~/frameback/.env`, set `FRAMEBACK_IMAGE` there, then in `deploy/prod`: `docker compose -p frameback --env-file ~/frameback/.env up -d`. Migrations run on app start. The Dockerfile runs `npm audit --audit-level=high --omit=dev` and fails the build on new advisories; check the build log, not just the exit of a wrapper. Never run `npm audit fix --omit=dev` locally without a following `npm ci` (it prunes dev packages).
- **GitHub CLI:** Always pass `-R nielsfranke/frameback` (or `repos/nielsfranke/frameback/...`). Without it, `gh` resolves to the upstream repo `MansiVisuals/ViTransfer`.
- **Worker & BullMQ:** `tsc` and `next build` exclude `src/worker`, so green CI does not prove the worker still works. After BullMQ bumps, run the worker against a real Redis. Recurring jobs use job schedulers (`src/worker/notification-schedule.ts`), which also remove leftover BullMQ 5 repeatable jobs.
- **MIME & Email Template Pitfalls:** `file-type` v22 returns modern MIME types (`video/matroska`, `video/vnd.avi`, `audio/x-m4a`, `audio/x-ms-asf`, `application/mxf`, `application/eps`, `application/x-cfb`); keep `src/lib/file-validation.ts` and `src/worker/video-processor-helpers.ts` aligned when upgrading `file-type`. In `src/lib/email.ts`, template macros (`{{LOGO}}`, `{{BUTTON:...}}`, email CSS classes) must always be expanded BEFORE substituting user-supplied placeholders in a single pass (`replacePlaceholders`).
- **Next.js 16 Notes:** Read `node_modules/next/dist/docs/` before changing Next.js conventions. `src/instrumentation.ts` must not export `runtime` and must dynamically import Node-only modules inside `if (process.env.NEXT_RUNTIME === 'nodejs')`.
