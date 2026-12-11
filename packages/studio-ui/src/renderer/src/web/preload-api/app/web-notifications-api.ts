import type { PreloadApi } from '../../../../../preload/api-types'
import type {
  NotificationDispatchRequest,
  NotificationDispatchResult
} from '../../../../../shared/notifications/notification-settings-types'
import { getBrowserPlatform } from '../web-storage'

function getBrowserNotificationCtor(): typeof Notification | null {
  if (typeof globalThis === 'undefined' || typeof globalThis.Notification !== 'function') {
    return null
  }
  return globalThis.Notification
}

function buildWebNotificationContent(args: NotificationDispatchRequest): {
  title: string
  body: string
} {
  if (args.source === 'test') {
    return {
      title: 'Harpia Studio',
      body: 'Browser notifications are enabled.'
    }
  }
  const title =
    args.repoLabel && args.worktreeLabel
      ? `${args.repoLabel} · ${args.worktreeLabel}`
      : args.worktreeLabel || args.repoLabel || args.terminalTitle || 'Harpia Studio'
  const body =
    args.agentLastAssistantMessage ||
    args.agentPrompt ||
    args.terminalTitle ||
    (args.source === 'terminal-bell' ? 'Terminal bell triggered' : 'Agent activity update')
  return { title, body }
}

export function createNotificationsApi(): NonNullable<Partial<PreloadApi>['notifications']> {
  const activeNotifications = new Map<string, { notification: Notification; paneKey?: string }>()
  let nextNotificationSeq = 0

  return {
    getDesktopAwayState: async () => undefined,
    dispatch: async (args): Promise<NotificationDispatchResult> => {
      const NotificationCtor = getBrowserNotificationCtor()
      if (!NotificationCtor) {
        return { delivered: false, reason: 'not-supported' }
      }
      let permission: NotificationPermission = NotificationCtor.permission
      if (permission === 'default' && typeof NotificationCtor.requestPermission === 'function') {
        try {
          permission = await NotificationCtor.requestPermission()
        } catch {
          return { delivered: false, reason: 'blocked-by-system' }
        }
      }
      if (permission !== 'granted') {
        return { delivered: false, reason: 'blocked-by-system' }
      }
      const { title, body } = buildWebNotificationContent(args)
      const id = args.notificationId ?? args.paneKey ?? `web-notif-${++nextNotificationSeq}`
      try {
        const notification = new NotificationCtor(title, {
          body,
          ...(args.notificationId || args.paneKey ? { tag: args.notificationId ?? args.paneKey } : {})
        })
        activeNotifications.set(id, { notification, paneKey: args.paneKey })
        notification.onclose = () => {
          activeNotifications.delete(id)
        }
        return { delivered: true }
      } catch {
        return { delivered: false, reason: 'not-displayed' }
      }
    },
    acknowledgeAttention: () => Promise.resolve({ dismissed: 0 }),
    dismiss: async (ids, paneKeys) => {
      let dismissed = 0
      const idSet = new Set(ids)
      const paneKeySet = new Set(paneKeys ?? [])
      for (const [key, entry] of activeNotifications.entries()) {
        if (idSet.has(key) || (entry.paneKey && paneKeySet.has(entry.paneKey))) {
          try {
            entry.notification.close()
          } catch {
            // Browser notification may already be closed.
          }
          activeNotifications.delete(key)
          dismissed += 1
        }
      }
      return { dismissed }
    },
    // The browser client relays nothing to phones, so there is nothing to settle.
    settleStructuredPrompts: () => Promise.resolve(),
    openSystemSettings: () => Promise.resolve(),
    getPermissionStatus: async () => {
      const NotificationCtor = getBrowserNotificationCtor()
      if (!NotificationCtor) {
        return { supported: false, platform: getBrowserPlatform(), requested: false }
      }
      return {
        supported: true,
        platform: getBrowserPlatform(),
        requested: NotificationCtor.permission !== 'default'
      }
    },
    probeDelivery: async () => {
      const NotificationCtor = getBrowserNotificationCtor()
      if (!NotificationCtor) {
        return { state: 'unsupported' as const, authoritative: false }
      }
      if (NotificationCtor.permission === 'granted') {
        return { state: 'delivered' as const, authoritative: true }
      }
      if (NotificationCtor.permission === 'denied') {
        return { state: 'blocked' as const, authoritative: true }
      }
      return { state: 'awaiting-decision' as const, authoritative: true }
    },
    playSound: () => Promise.resolve({ played: false, reason: 'missing-path' }),
    // The browser client's host never shows a native banner, so nothing asks it to play a sound.
    onPlayRequested: () => () => {}
  }
}
