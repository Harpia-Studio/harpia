declare module 'ws' {
  namespace WebSocket {
    type RawData = Buffer | ArrayBuffer | Buffer[]
  }
  export default WebSocket
}

/* eslint-disable @typescript-eslint/no-explicit-any */
declare namespace Electron {
  interface IpcRendererEvent {
    sender: any
  }
  interface IpcRenderer {
    invoke(channel: string, ...args: any[]): Promise<any>
    send(channel: string, ...args: any[]): void
    sendSync(channel: string, ...args: any[]): any
    on(channel: string, listener: (event: IpcRendererEvent, ...args: any[]) => void): this
    once(channel: string, listener: (event: IpcRendererEvent, ...args: any[]) => void): this
    removeListener(
      channel: string,
      listener: (event: IpcRendererEvent, ...args: any[]) => void
    ): this
  }
}

declare module 'electron' {
  export const ipcRenderer: Electron.IpcRenderer
  export const contextBridge: { exposeInMainWorld(key: string, api: unknown): void }
  export const webUtils: { getPathForFile(file: File): string }
  export type IpcRendererEvent = Electron.IpcRendererEvent
}

declare module '@orca/process-host' {
  import type { ChildProcess, SpawnSyncReturns } from 'node:child_process'
  export function spawnHidden(...args: any[]): ChildProcess
  export function execFileHidden(...args: any[]): ChildProcess
  export function spawnProcess(...args: any[]): ChildProcess
  export function runProcessSync(...args: any[]): SpawnSyncReturns<string> & { code: number | null }
}

declare module 'semver' {
  export function valid(version: string | null | undefined): string | null
  export function validRange(range: string | null | undefined): string | null
  export function clean(version: string | null | undefined): string | null
  export function lt(a: string, b: string): boolean
  export function lte(a: string, b: string): boolean
  export function gt(a: string, b: string): boolean
  export function gte(a: string, b: string): boolean
  export function eq(a: string, b: string): boolean
  export function compare(a: string, b: string): -1 | 0 | 1
  export function satisfies(version: string, range: string): boolean
  const semver: {
    valid: typeof valid
    validRange: typeof validRange
    clean: typeof clean
    lt: typeof lt
    lte: typeof lte
    gt: typeof gt
    gte: typeof gte
    eq: typeof eq
    compare: typeof compare
    satisfies: typeof satisfies
  }
  export default semver
}

interface ImportMeta {
  readonly env: Record<string, any>
}
