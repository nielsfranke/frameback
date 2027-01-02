'use client'

import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { PasswordInput } from '@/components/ui/password-input'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ArrowLeft, Lock, CheckCircle2, AlertTriangle } from 'lucide-react'
import BrandLogo from '@/components/BrandLogo'

type Status = 'idle' | 'loading' | 'success' | 'error'

export default function ResetPasswordPage() {
  const t = useTranslations('auth')
  const tc = useTranslations('common')
  const router = useRouter()
  const [token, setToken] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [status, setStatus] = useState<Status>('idle')
  const [message, setMessage] = useState('')
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current)
    }
  }, [])

  // Extract token from URL hash on mount
  useEffect(() => {
    const hash = window.location.hash
    if (hash.startsWith('#token=')) {
      const tokenFromHash = decodeURIComponent(hash.substring(7))
      setToken(tokenFromHash)
    } else {
      setStatus('error')
      setMessage(t('invalidToken'))
    }
  }, [t])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    
    if (password !== confirmPassword) {
      setStatus('error')
      setMessage(t('passwordsMismatch'))
      return
    }

    if (password.length < 12) {
      setStatus('error')
      setMessage(t('passwordTooShort'))
      return
    }

    setStatus('loading')
    setMessage('')

    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
      })

      const data = await res.json()

      if (res.ok) {
        setStatus('success')
        setMessage(data.message || t('passwordResetSuccess'))
        setPassword('')
        setConfirmPassword('')
        
        // Redirect to login after 2 seconds
        redirectTimerRef.current = setTimeout(() => {
          router.push('/login')
        }, 2000)
      } else {
        setStatus('error')
        setMessage(data.error || t('resetFailed'))
      }
    } catch (error) {
      setStatus('error')
      setMessage(t('unableToProcess'))
    }
  }

  return (
    <div className="flex-1 min-h-0 bg-background flex flex-col">
      <div className="flex-1 flex items-center justify-center p-4">
        <div className="w-full max-w-md">
          <div className="text-center mb-8">
            <BrandLogo height={64} className="mx-auto mb-4" />
            <h1 className="text-3xl font-bold text-foreground">{tc('viTransfer')}</h1>
            <p className="text-sm text-muted-foreground mt-2">{tc('videoReviewTagline')}</p>
          </div>

          <Card className="border-border">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Lock className="w-5 h-5" />
                {t('resetPassword')}
              </CardTitle>
              <CardDescription>
                {t('resetPasswordDescription')}
              </CardDescription>
            </CardHeader>

            <CardContent>
              {!token && status === 'error' ? (
                <div className="space-y-4">
                  <div role="alert" className="p-3 bg-destructive-visible border-2 border-destructive-visible rounded-lg">
                    <p className="text-sm text-destructive font-medium flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                      {message}
                    </p>
                  </div>
                  <div className="text-center pt-4">
                    <Link href="/forgot-password" className="inline-flex items-center text-sm text-primary hover:underline">
                      {t('requestNewLink')}
                    </Link>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="space-y-4">
                  {status === 'success' && (
                    <div role="status" className="p-3 bg-success-visible border-2 border-success-visible rounded-lg">
                      <p className="text-sm text-success font-medium flex items-center gap-2">
                        <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                        {message}
                      </p>
                      <p className="text-xs text-success mt-1">
                        {t('redirectingToLogin')}
                      </p>
                    </div>
                  )}

                  {status === 'error' && (
                    <div role="alert" className="p-3 bg-destructive-visible border-2 border-destructive-visible rounded-lg">
                      <p className="text-sm text-destructive font-medium flex items-center gap-2">
                        <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                        {message}
                      </p>
                    </div>
                  )}

                  <div className="space-y-2">
                    <Label htmlFor="password">{t('newPassword')}</Label>
                    <PasswordInput
                      id="password"
                      placeholder={t('newPasswordPlaceholder')}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      autoComplete="new-password"
                      autoFocus
                      disabled={status === 'loading' || status === 'success'}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t('passwordHint')}
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="confirmPassword">{t('confirmPassword')}</Label>
                    <PasswordInput
                      id="confirmPassword"
                      placeholder={t('confirmPasswordPlaceholder')}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      required
                      autoComplete="new-password"
                      disabled={status === 'loading' || status === 'success'}
                    />
                  </div>

                  <Button
                    type="submit"
                    className="w-full"
                    disabled={status === 'loading' || status === 'success' || !token}
                  >
                    <Lock className="w-4 h-4 mr-2" />
                    {status === 'loading' ? t('resetting') : t('resetPassword')}
                  </Button>

                  {status !== 'success' && (
                    <div className="text-center pt-4">
                      <Link href="/login" className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground transition-colors">
                        <ArrowLeft className="w-4 h-4 mr-1" />
                        {t('backToLogin')}
                      </Link>
                    </div>
                  )}
                </form>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  )
}
