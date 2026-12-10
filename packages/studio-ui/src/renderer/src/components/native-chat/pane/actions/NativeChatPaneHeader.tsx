import { createContext, Fragment, useContext, useState } from 'react'
import { MessageSquarePlus, SquareSplitVertical } from 'lucide-react'
import { ShortcutKeyCombo } from '@/components/ui/ShortcutKeyCombo'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { useShortcutKeyComboDetails } from '@/lib/keyboard/useShortcutLabel'
import { cn } from '@/lib/class-names'
import { agentForksConversations } from '../../../../../../shared/agent-launch/startup/agent-resume-argv'
import type { NativeChatTabSession } from '../../../tab-bar/session-actions/tab-session-history-switch'
import { useDocumentDarkTheme } from '@/hooks/theme/use-document-dark-theme'
import { useStructuredChatPaneActions } from './use-structured-chat-pane-actions'
import { NativeChatResumeInCliButton } from './NativeChatResumeInCliButton'
import { useBotForChatTab } from '../../../bots/bot-workspace'
import { BotHomeBanner } from '../../../bots/home-chat/BotHomeBanner'
import { botHomeOfSession, botSharePersonName } from '../../../../../../shared/bots/bot-home-of'
import { useSharedBotHostOf } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import { isHostedBotChatTab } from '../../../../../../shared/bots/bot-home-tab'
import { hostlessChatsAreLocal } from '@/lib/workspace/ownership/recorded-workspace-owner'
import { useBotHomeRuleApplies } from '@/lib/bot-host-status'
import { NativeChatSettingsButton } from '../../appearance/NativeChatSettingsButton'
import type { NativeChatStructuredViewProps } from '../../native-chat-view-types'
import type { NativeChatHandOff } from './use-native-chat-hand-off'

const HEADER_STYLE: React.CSSProperties & Record<'--orca-pane-title-bg', string> = {
  '--orca-pane-title-bg': 'var(--chat-canvas)'
}

export type NativeChatHeaderHandOff = { open: () => void; disabled: boolean }

export type NativeChatPaneControlsValue = {
  tabId: string
  worktreeId: string
  groupId: string
  nativeChat: NativeChatTabSession
  focused: boolean
  handOff?: NativeChatHeaderHandOff
}

const NativeChatPaneControlsContext = createContext<NativeChatPaneControlsValue | null>(null)

export const NativeChatPaneControlsProvider = NativeChatPaneControlsContext.Provider

export function useNativeChatPaneControls(): NativeChatPaneControlsValue | null {
  return useContext(NativeChatPaneControlsContext)
}

export function nativeChatPaneControlsValue(
  view: Pick<
    NativeChatStructuredViewProps,
    | 'tabId'
    | 'groupId'
    | 'sessionId'
    | 'agent'
    | 'isVisible'
    | 'isFocusedGroup'
    | 'contextMenuActions'
  >,
  worktreeId: string | null,
  handOff?: NativeChatHandOff
): NativeChatPaneControlsValue | null {
  if (!view.isVisible || !worktreeId || !view.groupId || view.contextMenuActions) {
    return null
  }
  return {
    tabId: view.tabId,
    worktreeId,
    groupId: view.groupId,
    nativeChat: { sessionId: view.sessionId, agent: view.agent },
    focused: view.isFocusedGroup,
    handOff: handOff?.available
      ? { open: handOff.open, disabled: handOff.preparing || handOff.dialog !== null }
      : undefined
  }
}

const UTILITY_BTN_CLASS =
  'size-7 rounded-md text-chat-foreground-faint hover:bg-chat-foreground/10 hover:text-chat-foreground focus-visible:text-chat-foreground'
const UTILITY_ICON_CLASS = 'size-[15px]'

/** Quiet Composer Hover utility strip anchored beneath the composer: 22% at rest, revealed on composer hover/focus or while Font & size is open. */
export function NativeChatComposerUtilityControls(): React.JSX.Element | null {
  const controls = useNativeChatPaneControls()
  if (!controls) {
    return null
  }
  return <NativeChatComposerUtilityControlsInner {...controls} />
}

function NativeChatComposerUtilityControlsInner({
  tabId,
  worktreeId,
  groupId,
  nativeChat,
  focused,
  handOff
}: NativeChatPaneControlsValue): React.JSX.Element {
  const t = useTranslate()
  const [fontMenuOpen, setFontMenuOpen] = useState(false)
  const actions = useStructuredChatPaneActions(tabId, worktreeId, groupId)
  const tabHostId = useAppStore(
    (state) =>
      state.unifiedTabsByWorktree[worktreeId]?.find((entry) => entry.id === tabId)?.executionHostId
  )
  const bot = useBotForChatTab(worktreeId, tabHostId)
  const onBotPage = bot !== null
  const split = t('components.native-chat.splitRight', 'Split Right')
  const splitShortcutCombos = useShortcutKeyComboDetails('terminal.splitRight')
  const handOffLabel = t(
    'components.agentSessionContinuation.handOffToAnotherAgent',
    'Hand off to agent'
  )

  return (
    <div
      data-native-chat-utility-strip=""
      data-menu-open={fontMenuOpen ? 'true' : undefined}
      className={cn(
        'flex shrink-0 items-center gap-0.5 transition-opacity duration-150 motion-reduce:transition-none',
        'opacity-[0.22] hover:opacity-100 focus-within:opacity-100 group-hover/composer-dock:opacity-100',
        'data-[menu-open=true]:opacity-100 pointer-coarse:opacity-75'
      )}
    >
      {handOff && focused ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={UTILITY_BTN_CLASS}
              aria-label={handOffLabel}
              disabled={handOff.disabled}
              onClick={(event) => {
                event.stopPropagation()
                handOff.open()
              }}
            >
              <MessageSquarePlus className={UTILITY_ICON_CLASS} />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {handOffLabel}
          </TooltipContent>
        </Tooltip>
      ) : null}
      {!onBotPage && nativeChat.agent && agentForksConversations(nativeChat.agent) ? (
        <NativeChatResumeInCliButton
          tabId={tabId}
          worktreeId={worktreeId}
          nativeChat={nativeChat}
          tooltipSide="top"
          variant="ghost"
          buttonClassName={UTILITY_BTN_CLASS}
          iconClassName={UTILITY_ICON_CLASS}
        />
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className={UTILITY_BTN_CLASS}
            aria-label={split}
            data-contextual-tour-target={focused ? 'chat-pane-split-target' : undefined}
            onClick={(event) => {
              event.stopPropagation()
              actions.onSplitRight()
            }}
          >
            <SquareSplitVertical className={UTILITY_ICON_CLASS} />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={4}>
          <span className="inline-flex items-center gap-1.5">
            <span>
              {split}
              {splitShortcutCombos.length > 0 ? ': ' : null}
            </span>
            {splitShortcutCombos.map((shortcut, index) => (
              <Fragment key={JSON.stringify([shortcut.keys, shortcut.doubleTap])}>
                {index > 0 ? <span>{', '}</span> : null}
                <ShortcutKeyCombo
                  keys={shortcut.keys}
                  doubleTap={shortcut.doubleTap}
                  className="gap-0.5"
                  keyCapClassName="min-w-0 border-background/30 bg-background/10 px-1 py-0 text-3xs text-background shadow-none"
                  separatorClassName="mx-0 text-3xs text-background/70"
                />
              </Fragment>
            ))}
          </span>
        </TooltipContent>
      </Tooltip>
      <NativeChatSettingsButton
        side="top"
        variant="ghost"
        onOpenChange={setFontMenuOpen}
        buttonClassName={UTILITY_BTN_CLASS}
        iconClassName={UTILITY_ICON_CLASS}
      />
    </div>
  )
}

export function NativeChatPaneHeader({
  tabId,
  worktreeId,
  nativeChat,
  focused,
  colorScheme
}: {
  tabId: string
  worktreeId: string
  groupId: string
  nativeChat: NativeChatTabSession
  focused: boolean
  colorScheme: React.CSSProperties['colorScheme']
  handOff?: NativeChatHeaderHandOff
}): React.JSX.Element | null {
  const t = useTranslate()
  const tabHostId = useAppStore(
    (state) =>
      state.unifiedTabsByWorktree[worktreeId]?.find((entry) => entry.id === tabId)?.executionHostId
  )
  const bot = useBotForChatTab(worktreeId, tabHostId)
  const homeRule = useBotHomeRuleApplies(bot)
  const hostedChat = useAppStore((state) => {
    const tab = state.unifiedTabsByWorktree[worktreeId]?.find((entry) => entry.id === tabId)
    return Boolean(
      state.workspaceSessionReady &&
      tab &&
      tab.entityId === nativeChat.sessionId &&
      isHostedBotChatTab(tab, bot, hostlessChatsAreLocal(state, worktreeId))
    )
  })
  const documentDark = useDocumentDarkTheme()
  const light = colorScheme ? colorScheme === 'light' : !documentDark
  // Whose Home this chat is: on a shared agent the Home slot is the viewer's own.
  const homeOf = hostedChat && homeRule && bot ? botHomeOfSession(bot, nativeChat.sessionId) : null
  const sharedHost = useSharedBotHostOf(bot?.hostId ?? LOCAL_EXECUTION_HOST_ID)
  if (homeOf === null || !bot) {
    return null
  }
  const homeNote =
    homeOf !== 'owner'
      ? t('bots.chats.personHome', '{{name}}’s Home', {
          name: botSharePersonName(bot, homeOf.accountId)
        })
      : sharedHost
        ? t('bots.share.sharedBy', 'Shared by {{name}}', { name: sharedHost.ownerName })
        : undefined
  return (
    <div
      className="pane-title-bar z-20"
      data-chromeless=""
      data-active-pane={focused ? '' : undefined}
      data-pane-title-surface={light ? 'light' : 'dark'}
      style={HEADER_STYLE}
    >
      <BotHomeBanner bot={bot} note={homeNote} opensPage={sharedHost === null} />
    </div>
  )
}

export function nativeChatPaneHeader(
  view: Pick<
    NativeChatStructuredViewProps,
    | 'tabId'
    | 'groupId'
    | 'sessionId'
    | 'agent'
    | 'isVisible'
    | 'isFocusedGroup'
    | 'contextMenuActions'
  >,
  worktreeId: string | null,
  colorScheme: React.CSSProperties['colorScheme'],
  handOff?: NativeChatHandOff
): React.JSX.Element | null {
  return view.isVisible && worktreeId && view.groupId && !view.contextMenuActions ? (
    <NativeChatPaneHeader
      tabId={view.tabId}
      worktreeId={worktreeId}
      groupId={view.groupId}
      nativeChat={{ sessionId: view.sessionId, agent: view.agent }}
      focused={view.isFocusedGroup}
      colorScheme={colorScheme}
      handOff={
        handOff?.available
          ? { open: handOff.open, disabled: handOff.preparing || handOff.dialog !== null }
          : undefined
      }
    />
  ) : null
}
