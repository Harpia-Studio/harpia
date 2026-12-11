import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import {
  createRejectedNativeFileDropPayload,
  NATIVE_FILE_DROP_MAX_PATHS,
  validateNativeFileDropPaths,
  type NativeFileDropRejectedPayload
} from '../../../../../shared/file-import/native-file-drop'
import {
  OS_FILE_DROP_OWNER_ATTRIBUTE,
  type DroppedPathConsumer,
  type PreparedDroppedPaths
} from '../../../../../shared/file-import/native-file-drop-preparation'
import { prepareOsFileDropPaths } from './os-file-drop-preparation'
import { hasOsFileDragTypes } from './os-file-drop-cancellation-guard'
import {
  holdBrowserAttachmentFiles,
  releaseBrowserAttachmentFiles
} from './browser-attachment-files'

export type OsFileDropSequence = { deliveryTail: Promise<void> }

export const TAURI_OS_FILE_DROP_EVENT = 'harpia:os-file-drop'

type TauriOsFileDropPayload = {
  paths?: unknown
  x?: unknown
  y?: unknown
}

type TauriInternals = {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  transformCallback?: (callback: (event: unknown) => void, once?: boolean) => number
}

type TauriEventPluginInternals = {
  unregisterListener?: (event: string, eventId: number) => void
}

type TauriGlobalWindow = Window & {
  __TAURI_INTERNALS__?: TauriInternals
  __TAURI_EVENT_PLUGIN_INTERNALS__?: TauriEventPluginInternals
}

type NativeDropOwnerEntry = {
  root: HTMLElement
  canAcceptNative: (target: EventTarget | null) => boolean
  deliverNativePaths: (paths: string[], target: EventTarget | null) => void
}

/** Create once per destination and share across its sibling roots. */
export function createOsFileDropSequence(): OsFileDropSequence {
  return { deliveryTail: Promise.resolve() }
}

type OsFileDropContext<Destination> = {
  target: EventTarget | null
  destination?: Destination
}

type OsFileDropOwnerOptions<Destination> = {
  canAccept?: boolean | ((event: DragEvent) => boolean)
  captureDestination?: (event: DragEvent) => Destination
} & (
  | {
      kind: 'files'
      onFiles: (files: File[], context: OsFileDropContext<Destination>) => void
    }
  | {
      kind?: 'paths'
      consumer:
        | DroppedPathConsumer
        | ((destination: Destination | undefined) => DroppedPathConsumer)
      sequence: OsFileDropSequence
      /** Web destinations that upload bytes receive held-file tokens because browser drops have no local paths. */
      acceptsBrowserFiles?: boolean
      /** Replaces root liveness for paths; preparation failures still reach onDrop. */
      isDestinationLive?: (context: OsFileDropContext<Destination>) => boolean
      onDrop: (
        prepared: PreparedDroppedPaths,
        context: OsFileDropContext<Destination>
      ) => void | Promise<void>
    }
)

const registeredRoots = new WeakMap<HTMLElement, true>()
const activeNativeDropOwners = new Map<HTMLElement, NativeDropOwnerEntry>()

let tauriDropUnlisten: (() => void) | null = null
let tauriDropSubscribing = false
let tauriDropSubscriptionToken = 0

function extractTauriDropPayload(rawEvent: unknown): {
  paths: string[]
  x?: number
  y?: number
} | null {
  if (!rawEvent || typeof rawEvent !== 'object') {
    return null
  }
  const maybeEnvelope = rawEvent as { payload?: TauriOsFileDropPayload } & TauriOsFileDropPayload
  const payload =
    maybeEnvelope.payload && typeof maybeEnvelope.payload === 'object'
      ? maybeEnvelope.payload
      : maybeEnvelope
  if (!Array.isArray(payload.paths)) {
    return null
  }
  const paths = payload.paths.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0
  )
  if (paths.length === 0) {
    return null
  }
  return {
    paths,
    ...(typeof payload.x === 'number' && Number.isFinite(payload.x) ? { x: payload.x } : {}),
    ...(typeof payload.y === 'number' && Number.isFinite(payload.y) ? { y: payload.y } : {})
  }
}

function findNearestNativeOwnerFromElement(
  start: Element | null
): { owner: NativeDropOwnerEntry; target: EventTarget | null } | null {
  let current: Element | null = start
  while (current) {
    if (current instanceof HTMLElement) {
      const owner = activeNativeDropOwners.get(current)
      if (owner && owner.canAcceptNative(start)) {
        return { owner, target: start }
      }
    }
    current = current.parentElement
  }
  return null
}

function resolveNativeDropOwner(
  x?: number,
  y?: number
): { owner: NativeDropOwnerEntry; target: EventTarget | null } | null {
  if (
    typeof x === 'number' &&
    typeof y === 'number' &&
    typeof document !== 'undefined' &&
    typeof document.elementFromPoint === 'function'
  ) {
    const directHit = findNearestNativeOwnerFromElement(document.elementFromPoint(x, y))
    if (directHit) {
      return directHit
    }
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1
    if (Number.isFinite(dpr) && dpr > 1) {
      const scaledHit = findNearestNativeOwnerFromElement(
        document.elementFromPoint(x / dpr, y / dpr)
      )
      if (scaledHit) {
        return scaledHit
      }
    }
  }

  if (typeof document !== 'undefined' && document.activeElement instanceof Element) {
    const focused = findNearestNativeOwnerFromElement(document.activeElement)
    if (focused) {
      return focused
    }
  }

  const owners = Array.from(activeNativeDropOwners.values()).reverse()
  for (const owner of owners) {
    if (owner.root.isConnected && owner.canAcceptNative(owner.root)) {
      return { owner, target: owner.root }
    }
  }
  return null
}

function dispatchTauriOsFileDrop(rawEvent: unknown): void {
  const drop = extractTauriDropPayload(rawEvent)
  if (!drop) {
    return
  }
  const match = resolveNativeDropOwner(drop.x, drop.y)
  if (!match) {
    return
  }
  match.owner.deliverNativePaths(drop.paths, match.target)
}

function ensureTauriDropListener(): void {
  if (tauriDropUnlisten || tauriDropSubscribing || typeof window === 'undefined') {
    return
  }
  const win = window as TauriGlobalWindow
  const internals = win.__TAURI_INTERNALS__
  if (!internals?.invoke || !internals?.transformCallback) {
    return
  }
  tauriDropSubscribing = true
  const token = ++tauriDropSubscriptionToken
  const handlerId = internals.transformCallback((event) => {
    dispatchTauriOsFileDrop(event)
  })
  void internals
    .invoke<number>('plugin:event|listen', {
      event: TAURI_OS_FILE_DROP_EVENT,
      target: { kind: 'Any' },
      handler: handlerId
    })
    .then((eventId) => {
      const unlisten = (): void => {
        win.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener?.(
          TAURI_OS_FILE_DROP_EVENT,
          eventId
        )
        void internals
          .invoke?.('plugin:event|unlisten', {
            event: TAURI_OS_FILE_DROP_EVENT,
            eventId
          })
          .catch(() => {})
      }
      if (token !== tauriDropSubscriptionToken || activeNativeDropOwners.size === 0) {
        unlisten()
        return
      }
      tauriDropUnlisten = unlisten
    })
    .catch(() => {
      // Non-Tauri or test environments without the event plugin ignore gracefully.
    })
    .finally(() => {
      if (token === tauriDropSubscriptionToken) {
        tauriDropSubscribing = false
      }
    })
}

function releaseTauriDropListenerIfUnused(): void {
  if (activeNativeDropOwners.size > 0) {
    return
  }
  tauriDropSubscriptionToken += 1
  tauriDropSubscribing = false
  const unlisten = tauriDropUnlisten
  tauriDropUnlisten = null
  unlisten?.()
}

function createSyntheticDropEvent(target: EventTarget | null): DragEvent {
  const event = new Event('drop')
  if (target) {
    Object.defineProperty(event, 'target', { value: target, configurable: true })
  }
  return event as DragEvent
}

function isNearestOwner(root: HTMLElement, event: DragEvent): boolean {
  for (const entry of event.composedPath()) {
    if (entry instanceof HTMLElement && registeredRoots.has(entry)) {
      return entry === root
    }
  }
  return false
}

function rejectedDrop(
  reason: NativeFileDropRejectedPayload['reason'],
  pathCount: number,
  byteLength = 0
): PreparedDroppedPaths {
  return { paths: [], failures: [{ target: 'rejected', reason, pathCount, byteLength }] }
}

/** Attach the returned callback ref to the element that owns an OS file drop. */
export function useOsFileDropOwner<Destination = undefined>(
  ownerRef: RefObject<HTMLElement | null>,
  options: OsFileDropOwnerOptions<Destination>
): (root: HTMLElement | null) => void {
  const optionsRef = useRef(options)
  const detachRef = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    optionsRef.current = options
  }, [options])

  return useCallback(
    (root: HTMLElement | null) => {
      detachRef.current?.()
      detachRef.current = null
      ownerRef.current = root
      if (!root) {
        return
      }

      let attached = true
      const canAccept = (event: DragEvent): boolean => {
        const availability = optionsRef.current.canAccept
        return typeof availability === 'function' ? availability(event) : availability !== false
      }

      const deliverNativePaths = (paths: string[], target: EventTarget | null): void => {
        const currentOptions = optionsRef.current
        if (currentOptions.kind === 'files') {
          return
        }
        const syntheticEvent = createSyntheticDropEvent(target)
        if (!canAccept(syntheticEvent)) {
          return
        }
        const context: OsFileDropContext<Destination> = { target }
        if (currentOptions.captureDestination) {
          context.destination = currentOptions.captureDestination(syntheticEvent)
        }
        const { sequence, onDrop: deliver, isDestinationLive } = currentOptions
        const validation = validateNativeFileDropPaths(paths)
        const prepared: PreparedDroppedPaths =
          validation.status === 'rejected'
            ? { paths: [], failures: [createRejectedNativeFileDropPayload(validation)] }
            : { paths, failures: [] }
        sequence.deliveryTail = sequence.deliveryTail
          .then(async () => {
            const live = isDestinationLive ? isDestinationLive(context) : attached
            if (isDestinationLive || attached) {
              await deliver(live ? prepared : { ...prepared, paths: [] }, context)
            }
          })
          .catch((error: unknown) => console.error('OS file drop owner callback failed', error))
      }

      const onDragOver = (event: DragEvent): void => {
        if (!hasOsFileDragTypes(event.dataTransfer?.types) || !isNearestOwner(root, event)) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = canAccept(event) ? 'copy' : 'none'
        }
      }

      const onDrop = (event: DragEvent): void => {
        if (!hasOsFileDragTypes(event.dataTransfer?.types) || !isNearestOwner(root, event)) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        if (!event.isTrusted) {
          return
        }
        if (!canAccept(event)) {
          return
        }

        const currentOptions = optionsRef.current
        const context: OsFileDropContext<Destination> = { target: event.target }
        if (currentOptions.captureDestination) {
          context.destination = currentOptions.captureDestination(event)
        }
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (currentOptions.kind === 'files') {
          currentOptions.onFiles(files, context)
          return
        }
        const { consumer, sequence, onDrop: deliver, isDestinationLive } = currentOptions
        const preparationConsumer =
          typeof consumer === 'function' ? consumer(context.destination) : consumer
        const queueDelivery = (
          prepared: PreparedDroppedPaths | Promise<PreparedDroppedPaths>
        ): void => {
          sequence.deliveryTail = sequence.deliveryTail
            .then(async () => {
              const result = await prepared
              const live = isDestinationLive ? isDestinationLive(context) : attached
              if (isDestinationLive || attached) {
                await deliver(live ? result : { ...result, paths: [] }, context)
              }
              if (!live) {
                // A drop no destination takes must not leave its browser files held.
                releaseBrowserAttachmentFiles(result.paths)
              }
            })
            .catch((error: unknown) => console.error('OS file drop owner callback failed', error))
        }
        if (files.length > NATIVE_FILE_DROP_MAX_PATHS) {
          queueDelivery({
            paths: [],
            failures: [
              createRejectedNativeFileDropPayload({
                status: 'rejected',
                reason: 'too-many-paths',
                pathCount: files.length,
                byteLength: 0
              })
            ]
          })
          return
        }

        const fs = window.api?.fs
        // The web fallback proxy fabricates methods absent from the concrete namespace.
        const getPathForFile = fs && 'getPathForFile' in fs ? fs.getPathForFile : undefined
        if (!getPathForFile) {
          queueDelivery(
            currentOptions.acceptsBrowserFiles
              ? { paths: holdBrowserAttachmentFiles(files), failures: [] }
              : rejectedDrop('unresolved-paths', files.length)
          )
          return
        }

        const paths: string[] = []
        for (const file of files) {
          try {
            const path = getPathForFile(file)
            if (path) {
              paths.push(path)
            }
          } catch {
            // A virtual file may not have a local path.
          }
        }
        if (paths.length === 0) {
          queueDelivery(rejectedDrop('unresolved-paths', files.length))
          return
        }

        const unresolvedCount = files.length - paths.length
        const resolutionFailures = unresolvedCount
          ? rejectedDrop('unresolved-paths', unresolvedCount).failures
          : []
        const preparation = prepareOsFileDropPaths(paths, preparationConsumer).then((prepared) => ({
          paths: prepared.paths,
          failures: [...resolutionFailures, ...prepared.failures]
        }))
        queueDelivery(preparation)
      }

      root.setAttribute(OS_FILE_DROP_OWNER_ATTRIBUTE, '')
      registeredRoots.set(root, true)
      activeNativeDropOwners.set(root, {
        root,
        canAcceptNative: (target) => {
          if (optionsRef.current.kind === 'files') {
            return false
          }
          return canAccept(createSyntheticDropEvent(target))
        },
        deliverNativePaths
      })
      ensureTauriDropListener()
      root.addEventListener('dragover', onDragOver, true)
      root.addEventListener('drop', onDrop, true)
      detachRef.current = () => {
        attached = false
        root.removeEventListener('dragover', onDragOver, true)
        root.removeEventListener('drop', onDrop, true)
        registeredRoots.delete(root)
        activeNativeDropOwners.delete(root)
        releaseTauriDropListenerIfUnused()
        root.removeAttribute(OS_FILE_DROP_OWNER_ATTRIBUTE)
      }
    },
    [ownerRef]
  )
}
