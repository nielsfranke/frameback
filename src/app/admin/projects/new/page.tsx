'use client'

import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useFeatures } from '@/components/FeaturesProvider'
import { useStudioData } from '@/components/studio/StudioData'
import { flatTree } from '@/components/studio/FolderDialogs'
import { useToast } from '@/components/studio/Toast'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Eye, EyeOff, RefreshCw, Copy, Check, Plus, X, Mail, AlertCircle, Calendar } from 'lucide-react'
import { apiPost, apiFetch } from '@/lib/api-client'
import { SharePasswordRequirements } from '@/components/SharePasswordRequirements'
import { logError } from '@/lib/logging'
import { ClientSelector } from '@/components/ClientSelector'
import { generateSecurePassword } from '@/lib/password-utils'

export default function NewProjectPage() {
  const router = useRouter()
  const t = useTranslations('projects')
  const ts = useTranslations('studio')
  const toast = useToast()
  const { studioV2 } = useFeatures()
  const { folders, reload: reloadStudio } = useStudioData()
  // studio: folder for the new project (suggested from the client, always changeable)
  const [folderId, setFolderId] = useState<string>('')
  const [folderTouched, setFolderTouched] = useState(false)
  const clientTouched = useRef(false)
  // approval flow: preset from the studio default, changeable per project
  const tr = useTranslations('review')
  // null = not known yet: the form then sends nothing and the server applies the default
  const [reviewFlow, setReviewFlow] = useState<boolean | null>(null)
  const reviewFlowTouched = useRef(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tc = useTranslations('common')
  const [loading, setLoading] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [isShareOnly, setIsShareOnly] = useState(false)
  const [passwordProtected, setPasswordProtected] = useState(true)
  const [sharePassword, setSharePassword] = useState('')
  const [showPassword, setShowPassword] = useState(true)
  const [copied, setCopied] = useState(false)

  // Authentication mode
  const [authMode, setAuthMode] = useState<'PASSWORD' | 'OTP' | 'BOTH'>('PASSWORD')
  const [smtpConfigured, setSmtpConfigured] = useState(false)
  
  // Due date
  const [dueDate, setDueDate] = useState('')
  const [dueReminder, setDueReminder] = useState<'NONE' | 'DAY_BEFORE' | 'WEEK_BEFORE'>('NONE')

  // Client info
  const [companyName, setCompanyName] = useState('')
  const [clientCompanyId, setClientCompanyId] = useState<string | null>(null)
  const [recipientName, setRecipientName] = useState('')
  const [recipientEmail, setRecipientEmail] = useState('')

  // a folder with exactly the client's name is suggested (unless the user picked one)
  const suggestedFolder = (() => {
    const key = companyName.replace(/\s+/g, ' ').trim().toLocaleLowerCase()
    const hits = key ? folders.filter((f) => f.name.toLocaleLowerCase() === key) : []
    return hits.length === 1 ? hits[0] : null
  })()
  useEffect(() => {
    if (!studioV2 || folderTouched) return
    setFolderId(suggestedFolder?.id ?? '')
  }, [studioV2, folderTouched, suggestedFolder?.id])
  // prefill from ?client=<id> (client page) or ?folder=<id> (folder view)
  useEffect(() => {
    if (!studioV2) return
    const sp = new URLSearchParams(window.location.search)
    const folder = sp.get('folder')
    if (folder) { setFolderId(folder); setFolderTouched(true) }
    const client = sp.get('client')
    if (client) {
      apiFetch(`/api/clients/${client}`).then((r) => (r.ok ? r.json() : null)).then((d) => {
        const c = d?.company
        // only while the user has not touched the client field
        if (c?.id && c?.name && !clientTouched.current) { setCompanyName(c.name); setClientCompanyId(c.id) }
      }).catch(() => {})
    }
  }, [studioV2])

  // Generate password on mount and load settings once (reviewFlow default + smtpConfigured)
  useEffect(() => {
    setSharePassword(generateSecurePassword())
    let cancelled = false
    apiFetch('/api/settings')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || cancelled) return
        setSmtpConfigured(data.smtpConfigured !== false)
        if (!reviewFlowTouched.current) setReviewFlow(!!data.defaultReviewFlow)
      })
      .catch((err) => {
        logError('Failed to load settings:', err)
      })
    return () => {
      cancelled = true
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  function handleGeneratePassword() {
    setSharePassword(generateSecurePassword())
    setCopied(false)
  }

  async function handleCopyPassword() {
    try {
      await navigator.clipboard.writeText(sharePassword)
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      toast(ts('actionFailed'))
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setLoading(true)
    setSubmitError(null)

    const formData = new FormData(e.currentTarget)
    const isShareOnlyValue = formData.get('isShareOnly') === 'on'
    const data = {
      title: formData.get('title') as string,
      description: formData.get('description') as string,
      companyName: companyName || null,
      clientCompanyId: clientCompanyId,
      recipientName: recipientName || null,
      recipientEmail: recipientEmail || null,
      sharePassword: (authMode === 'PASSWORD' || authMode === 'BOTH') && passwordProtected ? sharePassword : '',
      authMode: passwordProtected ? authMode : 'NONE',
      isShareOnly: isShareOnlyValue,
      dueDate: dueDate ? `${dueDate}T12:00:00.000Z` : null,
      dueReminder: dueDate ? dueReminder : null,
      ...(reviewFlow === null ? {} : { reviewFlow }),
    }

    try {
      const project = await apiPost('/api/projects', data)
      if (studioV2 && folderId) {
        // the project exists either way; a failed move is reported, not swallowed
        try { await apiPost('/api/folders/move', { projectIds: [project.id], folderId }) } catch { toast(ts('folderMoveFailed')) }
      }
      if (studioV2) void reloadStudio()
      router.push(`/admin/projects/${project.id}`)
    } catch {
      setSubmitError(t('failedToCreateProject'))
      toast(t('failedToCreateProject'))
    } finally {
      setLoading(false)
    }
  }

  const canUseOTP = smtpConfigured && recipientEmail
  const showOTPRecommendation = recipientEmail && smtpConfigured && authMode === 'PASSWORD'
  const needsPassword = authMode === 'PASSWORD' || authMode === 'BOTH'

  return (
    <div className="flex-1 min-h-0 bg-background">
      <div className="max-w-screen-2xl mx-auto px-3 sm:px-4 lg:px-6 py-3 sm:py-6">
        <div className="max-w-2xl mx-auto">
        <Card>
          <CardHeader>
            <CardTitle>{t('createNew')}</CardTitle>
            <CardDescription>{t('createDescription')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-6">
              <div className="space-y-2">
                <Label htmlFor="title">{t('titleLabel')}</Label>
                <Input
                  id="title"
                  name="title"
                  placeholder={t('titlePlaceholder')}
                  required
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="description">{t('descriptionOptional')}</Label>
                <Textarea
                  id="description"
                  name="description"
                  placeholder={t('descriptionPlaceholder')}
                  rows={3}
                />
              </div>

              {/* Client Selection with Directory Search */}
              <ClientSelector
                companyName={companyName}
                onCompanyChange={(name, id) => {
                  clientTouched.current = true
                  setCompanyName(name)
                  setClientCompanyId(id)
                }}
                recipientName={recipientName}
                onRecipientNameChange={setRecipientName}
                recipientEmail={recipientEmail}
                onRecipientEmailChange={(email) => {
                  setRecipientEmail(email)
                  if (!email.trim() && authMode !== 'PASSWORD') {
                    setAuthMode('PASSWORD')
                  }
                }}
                disabled={loading}
              />

              {studioV2 && (
                <div className="space-y-2">
                  <Label htmlFor="folderId">{ts('folder')}</Label>
                  <select
                    id="folderId"
                    value={folderId}
                    onChange={(e) => { setFolderId(e.target.value); setFolderTouched(true) }}
                    className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  >
                    <option value="">{ts('noFolder')}</option>
                    {flatTree(folders).map(({ f, depth }) => (
                      <option key={f.id} value={f.id}>{'\u00A0\u00A0'.repeat(depth)}{f.name}</option>
                    ))}
                  </select>
                  {suggestedFolder && folderId === suggestedFolder.id && (
                    <p className="text-xs text-muted-foreground">{ts('folderSuggested', { client: companyName })}</p>
                  )}
                </div>
              )}

              <label className="flex items-start justify-between gap-4 rounded-lg border p-4">
                <span className="space-y-0.5">
                  <span className="block text-sm font-medium">{tr('projectSettingLabel')}</span>
                  <span className="block text-xs text-muted-foreground">{reviewFlow ? tr('projectSettingOn') : tr('projectSettingOff')}</span>
                </span>
                <input type="checkbox" className="mt-1 h-4 w-4 accent-primary" checked={!!reviewFlow} onChange={(e) => { reviewFlowTouched.current = true; setReviewFlow(e.target.checked) }} />
              </label>

              {/* Due Date */}
              <div className="space-y-3">
                <Label htmlFor="dueDate" className="flex items-center gap-2">
                  <Calendar className="w-4 h-4" />
                  {t('dueDateOptional')}
                </Label>
                <div className="space-y-3">
                  <Input
                    id="dueDate"
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                  />
                  {dueDate && (
                    <div className="space-y-2 pt-2 border-t border-border">
                      <Label htmlFor="dueReminder">{t('reminder')}</Label>
                      <Select value={dueReminder} onValueChange={(v) => setDueReminder(v as 'NONE' | 'DAY_BEFORE' | 'WEEK_BEFORE')}>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="NONE">{t('noReminder')}</SelectItem>
                          <SelectItem value="DAY_BEFORE">{t('dayBefore')}</SelectItem>
                          <SelectItem value="WEEK_BEFORE">{t('weekBefore')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        {t('reminderHint')}
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* Authentication Section */}
              <div className="space-y-4 border rounded-lg p-4 bg-primary-visible border-2 border-primary-visible">
                <div className="flex items-start justify-between">
                  <div className="space-y-1">
                    <Label htmlFor="passwordProtected" className="text-base font-semibold">
                      {t('requireAuthRecommended')}
                    </Label>
                    <p className="text-sm text-muted-foreground">
                      {t('requireAuthDescriptionLong')}
                    </p>
                  </div>
                  <input
                    id="passwordProtected"
                    type="checkbox"
                    checked={passwordProtected}
                    onChange={(e) => setPasswordProtected(e.target.checked)}
                    className="h-5 w-5 rounded border-border text-primary focus:ring-primary mt-1"
                  />
                </div>

                {passwordProtected && (
                  <div className="space-y-4 pt-2 border-t">
                    {/* Authentication Method Selection */}
                    <div className="space-y-2">
                      <Label>{t('authMethod')}</Label>
                      <Select value={authMode} onValueChange={(v) => setAuthMode(v as 'PASSWORD' | 'OTP' | 'BOTH')}>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="PASSWORD">{t('passwordOnly')}</SelectItem>
                          <SelectItem value="OTP" disabled={!canUseOTP}>
                            {t('otpOnly')} {!canUseOTP ? `(${t('requiresSMTPClient')})` : ''}
                          </SelectItem>
                          <SelectItem value="BOTH" disabled={!canUseOTP}>
                            {t('bothAuth')} {!canUseOTP ? `(${t('requiresSMTPClient')})` : ''}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        {authMode === 'PASSWORD' && t('passwordDescriptionLong')}
                        {authMode === 'OTP' && t('otpDescriptionLong')}
                        {authMode === 'BOTH' && t('bothDescriptionLong')}
                      </p>

                      {/* Smart Recommendation */}
                      {showOTPRecommendation && (
                        <div className="flex items-start gap-2 p-3 bg-muted border border-border rounded-md">
                          <Mail className="w-4 h-4 text-primary mt-0.5" />
                          <div className="flex-1">
                            <p className="text-sm font-medium">{t('considerOtp')}</p>
                            <p className="text-xs text-muted-foreground mt-1">
                              {t('considerOtpLong')}
                            </p>
                            <div className="flex gap-2 mt-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                onClick={() => setAuthMode('OTP')}
                              >
                                {t('otpOnlyShort')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                onClick={() => setAuthMode('BOTH')}
                              >
                                {t('bothPasswordOtp')}
                              </Button>
                            </div>
                          </div>
                        </div>
                      )}

                      {!smtpConfigured && (
                        <div className="flex items-start gap-2 p-3 bg-warning-visible border border-warning-visible rounded-md">
                          <AlertCircle className="w-4 h-4 text-warning mt-0.5" />
                          <p className="text-xs text-warning">
                            {t('configureSMTPLong')}
                          </p>
                        </div>
                      )}

                      {smtpConfigured && !recipientEmail && authMode !== 'PASSWORD' && (
                        <div className="flex items-start gap-2 p-3 bg-warning-visible border border-warning-visible rounded-md">
                          <AlertCircle className="w-4 h-4 text-warning mt-0.5" />
                          <p className="text-xs text-warning">
                            {t('enterClientEmail')}
                          </p>
                        </div>
                      )}
                    </div>

                    {/* Password Field (conditional) */}
                    {needsPassword && (
                      <div className="space-y-3">
                        <Label htmlFor="sharePassword">{t('sharePassword')}</Label>
                        <div className="flex gap-2">
                          <div className="relative flex-1">
                            <Input
                              id="sharePassword"
                              value={sharePassword}
                              onChange={(e) => setSharePassword(e.target.value)}
                              type={showPassword ? 'text' : 'password'}
                              className="pr-10 font-mono"
                              required={needsPassword}
                            />
                            <button
                              type="button"
                              onClick={() => setShowPassword(!showPassword)}
                              aria-pressed={showPassword}
                              aria-label={t('sharePassword')}
                              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                            >
                              {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            onClick={handleGeneratePassword}
                            title={t('generatePassword')}
                            aria-label={t('generatePassword')}
                          >
                            <RefreshCw className="w-4 h-4" />
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            onClick={handleCopyPassword}
                            title={t('copyPassword')}
                            aria-label={t('copyPassword')}
                          >
                            {copied ? <Check className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4" />}
                          </Button>
                        </div>
                        {sharePassword && (
                          <SharePasswordRequirements password={sharePassword} />
                        )}
                        <p className="text-xs text-muted-foreground">
                          {t('savePasswordWarningLong')}
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {!passwordProtected && (
                  <div className="flex items-start gap-2 p-3 bg-warning-visible border-2 border-warning-visible rounded-md">
                    <span className="text-warning text-sm font-bold">!</span>
                    <p className="text-sm text-warning font-medium">
                      {t('noAuthWarningLong')}
                    </p>
                  </div>
                )}
              </div>

              <div className="space-y-4 border-t pt-4">
                <div className="space-y-2">
                  <div className="flex items-center space-x-2">
                    <input
                      id="isShareOnly"
                      name="isShareOnly"
                      type="checkbox"
                      checked={isShareOnly}
                      onChange={(e) => setIsShareOnly(e.target.checked)}
                      className="h-4 w-4 rounded border-border text-primary focus:ring-primary"
                    />
                    <Label htmlFor="isShareOnly" className="font-normal cursor-pointer">
                      {t('shareOnly')}
                    </Label>
                  </div>
                  <p className="text-xs text-muted-foreground ml-6">
                    {t('shareOnlyLong')}
                  </p>
                </div>
              </div>

              <div className="space-y-2 border-t pt-4">
                <p className="text-sm text-muted-foreground">
                  {t('additionalOptionsLong')}
                </p>
              </div>

              {submitError && (
                <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {submitError}
                </div>
              )}

              <div className="flex flex-wrap gap-3 pt-4">
                <Button
                  type="submit"
                  variant="default"
                  size="lg"
                  disabled={loading}
                >
                  <Plus className="w-4 h-4 mr-2" />
                  <span>{loading ? tc('creating') : t('createProject')}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  onClick={() => router.push('/admin/projects')}
                  disabled={loading}
                >
                  <X className="w-4 h-4 mr-2" />
                  <span>{tc('cancel')}</span>
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
        </div>
      </div>
    </div>
  )
}
