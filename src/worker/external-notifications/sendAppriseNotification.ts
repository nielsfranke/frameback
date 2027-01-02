import { spawn } from 'child_process'
import path from 'path'

type AppriseNotifyType = 'info' | 'success' | 'warning' | 'failure'

export interface AppriseNotificationRequest {
  urls: string[]
  title: string
  body: string
  notifyType?: AppriseNotifyType
  timeoutMs?: number
}

export interface AppriseNotificationResult {
  success: boolean
  destinations?: number
  error?: string
  stderr?: string
}

export async function sendAppriseNotification(
  request: AppriseNotificationRequest
): Promise<AppriseNotificationResult> {
  const runnerPath = path.join(process.cwd(), 'src/worker/external-notifications/apprise-runner.py')
  const pythonBin = process.env.APPRISE_PYTHON || 'python3'
  const timeoutMs = request.timeoutMs ?? 10_000

  return new Promise((resolve) => {
    // Pass minimal environment to Python child so app secrets (DATABASE_URL, ENCRYPTION_KEY,
    // S3_SECRET_ACCESS_KEY, etc.) are not exposed to the subprocess.
    const safeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      SSL_CERT_FILE: process.env.SSL_CERT_FILE,
      SSL_CERT_DIR: process.env.SSL_CERT_DIR,
      REQUESTS_CA_BUNDLE: process.env.REQUESTS_CA_BUNDLE,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY,
      PYTHONUNBUFFERED: '1',
    }

    const child = spawn(pythonBin, [runnerPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: safeEnv,
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (result: AppriseNotificationResult) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }

    const timeout = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish({
        success: false,
        error: `Apprise timed out after ${timeoutMs}ms`,
        stderr: stderr.trim() || undefined,
      })
    }, timeoutMs)

    // SECURITY/STABILITY: Always handle child & stdin errors so ENOENT/EPIPE never crashes the worker
    child.on('error', (err) => {
      finish({
        success: false,
        error: `Failed to spawn Apprise runner (${pythonBin}): ${err.message}`,
        stderr: stderr.trim() || undefined,
      })
    })

    child.stdin.on('error', () => {
      // Handled via child close/error events (prevents EPIPE crash)
    })

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })

    child.on('close', (code) => {
      const trimmed = stdout.trim()
      if (!trimmed) {
        finish({
          success: false,
          error: `Apprise runner produced no output (exit=${code ?? 'unknown'})`,
          stderr: stderr.trim() || undefined,
        })
        return
      }

      try {
        const parsed = JSON.parse(trimmed) as AppriseNotificationResult
        finish({
          ...parsed,
          stderr: stderr.trim() || undefined,
        })
      } catch {
        finish({
          success: false,
          error: `Failed to parse Apprise runner output (exit=${code ?? 'unknown'})`,
          stderr: `${stderr.trim()}\n${trimmed}`.trim(),
        })
      }
    })

    try {
      child.stdin.write(
        JSON.stringify({
          urls: request.urls,
          title: request.title,
          body: request.body,
          notifyType: request.notifyType ?? 'info',
        })
      )
      child.stdin.end()
    } catch (err) {
      finish({
        success: false,
        error: `Failed to send payload to Apprise runner: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  })
}
