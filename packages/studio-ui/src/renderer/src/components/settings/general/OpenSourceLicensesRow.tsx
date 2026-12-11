import type React from 'react'
import { useEffect, useState } from 'react'
import { Check, Copy, FileText, Loader2 } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '../../ui/dialog'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import {
  getThirdPartyLicensesText,
  loadThirdPartyLicensesText
} from './third-party-licenses-store'

export function OpenSourceLicensesRow(): React.JSX.Element {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const [licensesText, setLicensesText] = useState<string | null>(() => getThirdPartyLicensesText())
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!open || licensesText !== null) {
      return
    }
    let cancelled = false
    setLoading(true)
    void loadThirdPartyLicensesText()
      .then((text) => {
        if (!cancelled) {
          setLicensesText(text)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, licensesText])

  const handleCopy = async (): Promise<void> => {
    if (!licensesText) {
      return
    }
    try {
      await navigator.clipboard.writeText(licensesText)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard unavailable in non-secure contexts.
    }
  }

  return (
    <>
      <SearchableSetting
        title={t('settings.general.licenses.title', 'Open Source Licenses')}
        description={t(
          'settings.general.licenses.description',
          'Third-party open-source licenses and copyright notices included in Harpia Studio.'
        )}
        keywords={[
          'license',
          'licenses',
          'open source',
          'third-party',
          'notice',
          'attributions',
          'legal',
          'mit',
          'apache'
        ]}
        id="general-open-source-licenses"
      >
        <div className="flex items-center justify-between gap-4 py-1">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[13px] font-medium text-foreground">
              {t('settings.general.licenses.title', 'Open Source Licenses')}
            </div>
            <p className="text-xs text-muted-foreground">
              {t(
                'settings.general.licenses.description',
                'Third-party open-source licenses and copyright notices included in Harpia Studio.'
              )}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => setOpen(true)}
            className="shrink-0 gap-1.5"
          >
            <FileText className="size-3.5" aria-hidden="true" />
            {t('settings.general.licenses.viewButton', 'View licenses')}
          </Button>
        </div>
      </SearchableSetting>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[82vh] max-w-2xl flex-col gap-3">
          <DialogHeader>
            <div className="flex items-center justify-between gap-3 pr-6">
              <div>
                <DialogTitle>
                  {t('settings.general.licenses.title', 'Open Source Licenses')}
                </DialogTitle>
                <DialogDescription>
                  {t(
                    'settings.general.licenses.modalDescription',
                    'Third-party attributions and license texts bundled with Harpia Studio.'
                  )}
                </DialogDescription>
              </div>
              {licensesText ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => void handleCopy()}
                  className="shrink-0 gap-1.5"
                >
                  {copied ? (
                    <Check className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  {copied
                    ? t('settings.general.licenses.copied', 'Copied')
                    : t('settings.general.licenses.copy', 'Copy')}
                </Button>
              ) : null}
            </div>
          </DialogHeader>

          <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border bg-muted/30 p-4">
            {loading ? (
              <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                <span>{t('settings.general.licenses.loading', 'Loading license notices...')}</span>
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/90">
                {licensesText ?? ''}
              </pre>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
