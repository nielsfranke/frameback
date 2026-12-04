# Frameback (ViTransfer Fork)

## Conventions & Decisions
- **German UI & Email Tone:** Always use informal **"Du"** consistently across all German texts in `src/locales/de.json` (share view, client portal, emails, privacy banner, tutorials). Keep `src/locales/de.json` and `src/locales/en.json` strictly key-synchronized.
- **Older Video Versions in Client Review:** In `src/components/frameback-share/FramebackShareView.tsx`, a client's own comments stay visually marked (`isMine`), while editing and deleting are read-only on older superseded versions (`isOld`) to preserve review history.
- **Dialogs in Studio/Admin:** Use `ConfirmDialog` and `PromptDialog` (`src/components/studio/ConfirmDialog.tsx`) instead of browser `window.confirm`, `window.prompt`, or `window.alert`.
- **Local Verification without Live DB:**
  - `DATABASE_URL=postgresql://dummy:dummy@localhost:5432/dummy npx prisma validate`
  - `npx tsc --noEmit`
  - `npm run lint`
  - `npx vitest run tests/unit`
  - `SKIP_ENV_VALIDATION=1 npm run build`
- **Next.js 16 Notes:** Read `node_modules/next/dist/docs/` before changing Next.js conventions. `src/instrumentation.ts` must not export `runtime` and must dynamically import Node-only modules inside `if (process.env.NEXT_RUNTIME === 'nodejs')`.
