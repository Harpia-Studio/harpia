import { createElement } from 'react'
import type { LucideProps } from 'lucide-react'
import logoProd from '../../../../../../resources/logo-prod.svg'
import logoPreview from '../../../../../../resources/logo-preview.svg'
import logoDev from '../../../../../../resources/logo-dev.svg'
import { cn } from '@/lib/class-names'

declare const __HARPIA_CHANNEL__: string | undefined

const ACTIVE_CHANNEL = typeof __HARPIA_CHANNEL__ === 'string' ? __HARPIA_CHANNEL__ : 'prod'
const CHANNEL_LOGO =
  ACTIVE_CHANNEL === 'dev' ? logoDev : ACTIVE_CHANNEL === 'preview' ? logoPreview : logoProd

export function OrcaLogoSettingsIcon({ className }: LucideProps): React.JSX.Element {
  return createElement('img', {
    src: CHANNEL_LOGO,
    alt: '',
    'aria-hidden': true,
    className: cn('rounded-[3px] object-contain', className)
  })
}
