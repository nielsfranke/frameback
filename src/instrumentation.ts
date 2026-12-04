/**
 * Next.js Instrumentation Hook
 *
 * This file runs automatically when the Next.js server starts.
 * Node.js-only modules are dynamically imported inside the NEXT_RUNTIME check
 * so Edge runtime compilation never pulls in Prisma or Node built-ins.
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation
 */

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const [{ ensureDefaultAdmin }, { initializeSecuritySettings }, { logError, logMessage }] = await Promise.all([
      import('./lib/seed'),
      import('./lib/settings'),
      import('./lib/logging'),
    ])

    logMessage('[INIT] Running server initialization...')

    try {
      await ensureDefaultAdmin()

      // Initialize security settings from environment variables
      await initializeSecuritySettings()

      logMessage('[INIT] Server initialization complete')
    } catch (error) {
      logError('[INIT] Initialization error:', error)
      // Don't throw - allow app to start even if initialization fails
      // The admin can be created manually via database if needed
    }
  }
}
