import { ALargeSmall, Minus, Plus, RotateCcw } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { useAppStore } from '../../../store/index'
import { formatPrimaryShortcutLabel } from '@/lib/keyboard/useShortcutLabel'
import { useTranslate } from '@/i18n/use-translate'
import {
  DEFAULT_NATIVE_CHAT_FONT_SIZE,
  MAX_NATIVE_CHAT_FONT_SIZE,
  MIN_NATIVE_CHAT_FONT_SIZE,
  resolveNativeChatAppearanceSettings,
  resolveNativeChatFontSizes
} from '../../../../../shared/native-chat/settings/native-chat-appearance-settings'
import { Button } from '../../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger
} from '../../ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'
import {
  chatTerminalControlledHint,
  getChatWidthOptions
} from '../../settings/appearance/chat/chat-appearance-search'
import { writeNativeChatAppearance } from './native-chat-appearance-write'
import { writeNativeChatFontSize } from './native-chat-font-size-write'

// Mounted only while the menu is open so closed pane headers hold no settings subscriptions.
function NativeChatSettingsMenuItems(): React.JSX.Element {
  const t = useTranslate()
  const { nativeChatAppearance, terminalFontSize, keybindings } = useAppStore(
    useShallow((state) => ({
      nativeChatAppearance: state.settings?.nativeChatAppearance,
      terminalFontSize: state.settings?.nativeChatAppearance?.matchTerminalInterface
        ? state.settings.terminalFontSize
        : undefined,
      keybindings: state.keybindings
    }))
  )
  const { width } = resolveNativeChatAppearanceSettings(nativeChatAppearance)
  const { fontSize, matching } = resolveNativeChatFontSizes({
    nativeChatAppearance,
    terminalFontSize
  })
  const increaseShortcut = formatPrimaryShortcutLabel('zoom.in', keybindings)
  const decreaseShortcut = formatPrimaryShortcutLabel('zoom.out', keybindings)
  const resetShortcut = formatPrimaryShortcutLabel('zoom.reset', keybindings)
  const keepOpenAndStep =
    (action: 'increase' | 'decrease' | 'reset') =>
    (event: Event): void => {
      event.preventDefault()
      void writeNativeChatFontSize(action)
    }

  return (
    <>
      <DropdownMenuLabel>
        <span className="flex items-center justify-between gap-4">
          <span>{t('settings.appearance.chat.fontSize', 'Font size')}</span>
          <span className="font-normal tabular-nums text-muted-foreground">
            {fontSize} {t('settings.appearance.chat.pixels', 'px')}
          </span>
        </span>
      </DropdownMenuLabel>
      <DropdownMenuItem
        disabled={matching || fontSize >= MAX_NATIVE_CHAT_FONT_SIZE}
        onSelect={keepOpenAndStep('increase')}
      >
        <Plus className="size-3.5" />
        <span>{t('settings.terminal.fontSize.increase', 'Increase font size')}</span>
        {increaseShortcut ? <DropdownMenuShortcut>{increaseShortcut}</DropdownMenuShortcut> : null}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={matching || fontSize <= MIN_NATIVE_CHAT_FONT_SIZE}
        onSelect={keepOpenAndStep('decrease')}
      >
        <Minus className="size-3.5" />
        <span>{t('settings.terminal.fontSize.decrease', 'Decrease font size')}</span>
        {decreaseShortcut ? <DropdownMenuShortcut>{decreaseShortcut}</DropdownMenuShortcut> : null}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={matching || fontSize === DEFAULT_NATIVE_CHAT_FONT_SIZE}
        onSelect={keepOpenAndStep('reset')}
      >
        <RotateCcw className="size-3.5" />
        <span>{t('settings.appearance.chat.reset', 'Reset')}</span>
        {resetShortcut ? <DropdownMenuShortcut>{resetShortcut}</DropdownMenuShortcut> : null}
      </DropdownMenuItem>
      {matching ? (
        <p className="px-2 py-1 text-2xs text-muted-foreground">{chatTerminalControlledHint(t)}</p>
      ) : null}
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{t('settings.appearance.chat.width', 'Width')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={width}>
        {getChatWidthOptions(t).map((option) => (
          <DropdownMenuRadioItem
            key={option.value}
            value={option.value}
            onSelect={() => {
              void writeNativeChatAppearance((current) => ({ ...current, width: option.value }))
            }}
          >
            {option.label}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  )
}

export function NativeChatSettingsButton({
  side = 'bottom',
  onOpenChange,
  variant = 'pane-title',
  buttonClassName,
  iconClassName
}: {
  side?: 'top' | 'bottom'
  onOpenChange?: (open: boolean) => void
  variant?: 'pane-title' | 'ghost'
  buttonClassName?: string
  iconClassName?: string
} = {}): React.JSX.Element {
  const t = useTranslate()
  const label = t('components.native-chat.fontAndSize', 'Font & size')

  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant={variant}
              size="icon-xs"
              className={buttonClassName}
              aria-label={label}
              onClick={(event) => event.stopPropagation()}
            >
              <ALargeSmall className={iconClassName ?? 'size-3.5'} />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side={side} sideOffset={4}>
          {label}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side={side}
        sideOffset={6}
        align="end"
        onClick={(event) => event.stopPropagation()}
      >
        <NativeChatSettingsMenuItems />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
