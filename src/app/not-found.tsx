'use client'

import { useRouter } from 'next/navigation'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { ArrowLeft } from 'lucide-react'
import BrandLogo from '@/components/BrandLogo'
import { useTranslations } from 'next-intl'

export default function NotFound() {
  const router = useRouter()
  const t = useTranslations('notFound')
  const tc = useTranslations('common')

  const handleBack = () => {
    if (typeof window !== 'undefined' && window.history.length > 1) {
      router.back()
    } else {
      router.push('/portal')
    }
  }

  return (
    <div className="flex-1 min-h-0 bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-md text-center">
        <BrandLogo height={64} className="mx-auto mb-4" />
        <h1 className="text-3xl font-bold text-foreground mb-2">{tc('viTransfer')}</h1>

        <Card className="mt-6">
          <CardHeader>
            <CardTitle>{t('title')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {t('description')}
            </p>
            <Button type="button" variant="outline" onClick={handleBack} className="w-full">
              <ArrowLeft className="w-4 h-4 mr-2" />
              {tc('back')}
            </Button>
          </CardContent>
        </Card>

        <p className="text-xs text-muted-foreground mt-4">{t('error404')}</p>
      </div>
    </div>
  )
}
