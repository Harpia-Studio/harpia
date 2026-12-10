import { ShortcutKeyCombo } from '../../ui/ShortcutKeyCombo'
import type { ShortcutKeyComboDetails } from '@/lib/keyboard/useShortcutLabel'
import { HarpiaWordmark } from '@harpia/brand/react'
import logoProd from '../../../../../../resources/logo-prod.svg'
import logoPreview from '../../../../../../resources/logo-preview.svg'
import logoDev from '../../../../../../resources/logo-dev.svg'

declare const __HARPIA_CHANNEL__: string | undefined

const ACTIVE_CHANNEL = typeof __HARPIA_CHANNEL__ === 'string' ? __HARPIA_CHANNEL__ : 'prod'
const CHANNEL_LOGO =
  ACTIVE_CHANNEL === 'dev' ? logoDev : ACTIVE_CHANNEL === 'preview' ? logoPreview : logoProd

export type LandingShortcutItem = {
  id: string
  shortcut: ShortcutKeyComboDetails
  action: string
}

export const LANDING_ACTION_BUTTON_CLASS =
  'inline-flex items-center gap-2 bg-secondary/70 border border-border/80 text-foreground font-medium text-sm px-5 py-2.5 rounded-md cursor-pointer hover:bg-accent transition-colors'

export function LandingBrand(): React.JSX.Element {
  return (
    <div className="flex flex-col items-center gap-4 select-none">
      <img
        src={CHANNEL_LOGO}
        alt="Harpia Studio logo"
        className="size-28 object-contain"
      />
      <HarpiaWordmark
        height={34}
        color="currentColor"
        className="text-foreground"
        title="HARPIA"
      />
    </div>
  )
}

export function LandingShortcutList({
  shortcuts
}: {
  shortcuts: readonly LandingShortcutItem[]
}): React.JSX.Element {
  return (
    <div className="mt-6 w-full max-w-sm space-y-2.5">
      {shortcuts.map((shortcut) => (
        <div key={shortcut.id} className="grid grid-cols-[1fr_auto] items-center gap-3">
          <span className="text-sm text-muted-foreground">{shortcut.action}</span>
          <ShortcutKeyCombo
            keys={shortcut.shortcut.keys}
            doubleTap={shortcut.shortcut.doubleTap}
            separatorClassName="mx-0.5 text-[10px] text-muted-foreground"
          />
        </div>
      ))}
    </div>
  )
}
