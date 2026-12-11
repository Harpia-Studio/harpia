import { afterEach, describe, expect, it } from 'vitest'
import { BinaryOpcode, type BinaryFrame, type HarpiaTransport } from '@harpia/protocol'
import { HarpiaRuntimeClient } from './harpia-runtime-client'
import { clearStagedUploads } from './harpia-runtime-rpc-extended'
import { getDiskBaselineSignature } from '../shared/file-write/disk-baseline-signature'
import {
  TerminalStreamOpcode,
  decodeTerminalStreamFrame,
  decodeTerminalStreamText,
  encodeTerminalStreamFrame,
  encodeTerminalStreamJson,
  encodeTerminalStreamText
} from '../shared/terminal/stream/terminal-stream-protocol'
import { parseRuntimeNativeChatTurnLifecycle } from '../renderer/src/components/native-chat/session/terminal/read/native-chat-runtime-contract'

type CallHandler = (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>

function createMockRuntime(handler: CallHandler) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const eventListeners = new Set<(event: unknown) => void>()
  const binaryListeners = new Map<number, (frame: BinaryFrame) => void>()

  const transport = {
    kind: 'websocket',
    endpointLabel: 'wave2e-mock',
    call: async <TResult,>(method: string, params?: unknown): Promise<TResult> => {
      const p = (params ?? {}) as Record<string, unknown>
      calls.push({ method, params: p })
      if (method === 'project.list') {
        return [{ id: 'proj-1', name: 'demo', rootPath: '/repo', kind: 'git' }] as TResult
      }
      if (method === 'workspace.list') {
        return [
          {
            id: 'ws-1',
            projectId: 'proj-1',
            name: 'main',
            path: '/repo',
            branch: 'main',
            isDefault: true
          }
        ] as TResult
      }
      return (await handler(method, p)) as TResult
    },
    subscribe: (_topic: string, listener: (event: unknown) => void) => {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    subscribeBinary: (channelId: number, listener: (frame: BinaryFrame) => void) => {
      binaryListeners.set(channelId, listener)
      return () => {
        binaryListeners.delete(channelId)
      }
    },
    echoBinaryFrame: async () => ({
      channelId: 0,
      opcode: BinaryOpcode.Data,
      payload: new Uint8Array()
    }),
    systemInfo: async () => ({ os: 'linux', arch: 'x86_64', version: '0.1.0' }),
    ping: async () => ({ ok: true })
  } as unknown as HarpiaTransport

  const client = new HarpiaRuntimeClient({
    transport,
    environmentId: 'harpia-local'
  })

  return {
    client,
    calls,
    emitEvent(topic: string, payload: Record<string, unknown>) {
      for (const fn of eventListeners) {
        fn({ topic, payload })
      }
    },
    emitBinary(channelId: number, frame: BinaryFrame) {
      binaryListeners.get(channelId)?.(frame)
    },
    hasBinaryListener(channelId: number) {
      return binaryListeners.has(channelId)
    }
  }
}

afterEach(() => {
  clearStagedUploads()
})

describe('Wave 2E: Files, Binary Previews, Staged Uploads & CAS', () => {
  it('returns binary_file error on files.read when Rust marks isBinary true, and delegates files.readPreview / files.readChunk', async () => {
    const mock = createMockRuntime((method, p) => {
      if (method === 'file.read') {
        return {
          relativePath: p.relativePath,
          content: '',
          sha256: 'abc',
          isBinary: true,
          truncated: false,
          sizeBytes: 4096,
          language: 'binary'
        }
      }
      if (method === 'file.readPreview') {
        return {
          base64: 'iVBORw0KGgo=',
          mimeType: 'image/png',
          isImage: true,
          isBinary: true,
          sizeBytes: 8
        }
      }
      if (method === 'file.readChunk') {
        return {
          base64: 'SGVsbG8=',
          offset: p.offset ?? 0,
          bytesRead: 5,
          totalSize: 5,
          eof: true,
          sha256: 'deadbeef',
          mtimeMs: 1700000000000
        }
      }
      return { ok: true }
    })

    const readRes = await mock.client.call('files.read', {
      worktree: 'ws-1',
      relativePath: 'logo.png'
    })
    expect(readRes.ok).toBe(false)
    if (!readRes.ok) {
      expect(readRes.error.code).toBe('binary_file')
      expect(readRes.error.message).toBe('binary_file')
    }

    const previewRes = await mock.client.call('files.readPreview', {
      worktree: 'ws-1',
      relativePath: 'logo.png'
    })
    expect(previewRes.ok).toBe(true)
    if (previewRes.ok) {
      expect(previewRes.result).toEqual({
        content: 'iVBORw0KGgo=',
        base64: 'iVBORw0KGgo=',
        mimeType: 'image/png',
        isImage: true,
        isBinary: true,
        sizeBytes: 8
      })
    }

    const chunkRes = await mock.client.call('files.readChunk', {
      worktree: 'ws-1',
      relativePath: 'big.txt',
      offset: 0,
      length: 384 * 1024
    })
    expect(chunkRes.ok).toBe(true)
    if (chunkRes.ok) {
      expect(chunkRes.result).toMatchObject({
        base64: 'SGVsbG8=',
        contentBase64: 'SGVsbG8=',
        offset: 0,
        bytesRead: 5,
        totalSize: 5,
        eof: true
      })
    }
  })

  it('assembles >720KB staged uploads across multiple chunks and writes full payload on commitUpload', async () => {
    let writtenContent = ''
    const mock = createMockRuntime((method, p) => {
      if (method === 'file.write') {
        writtenContent = String(p.content ?? '')
        return { relativePath: p.relativePath, sha256: 'newsha', bytesWritten: writtenContent.length }
      }
      return { ok: true }
    })

    const startRes = await mock.client.call('files.startUpload', {
      worktree: 'ws-1',
      relativePath: 'large.log'
    })
    expect(startRes.ok).toBe(true)
    const uploadId = startRes.ok ? String((startRes.result as { uploadId: string }).uploadId) : ''
    expect(uploadId).toBeTruthy()

    // 3 chunks of 300KB = 900KB (>720KB threshold)
    const partA = 'A'.repeat(300 * 1024)
    const partB = 'B'.repeat(300 * 1024)
    const partC = 'C'.repeat(300 * 1024)
    for (const part of [partA, partB, partC]) {
      const appendRes = await mock.client.call('files.appendUploadChunk', {
        uploadId,
        contentBase64: Buffer.from(part, 'utf8').toString('base64')
      })
      expect(appendRes.ok).toBe(true)
    }

    const commitRes = await mock.client.call('files.commitUpload', { uploadId })
    expect(commitRes.ok).toBe(true)
    expect(writtenContent.length).toBe(900 * 1024)
    expect(writtenContent.startsWith('AAAA')).toBe(true)
    expect(writtenContent.endsWith('CCCC')).toBe(true)

    // Re-committing consumed upload fails cleanly
    const repeatRes = await mock.client.call('files.commitUpload', { uploadId })
    expect(repeatRes.ok).toBe(false)
  })

  it('rejects files.writeIfUnchanged on diskPrecondition mismatch without calling file.write, and passes expectedSha256 on match', async () => {
    let diskContent = 'version-1'
    let diskSha = 'sha-v1'
    let writeCalls = 0
    let lastWriteParams: Record<string, unknown> | null = null

    const mock = createMockRuntime((method, p) => {
      if (method === 'file.stat') {
        return { exists: true, sizeBytes: diskContent.length, isDir: false, modifiedMs: 1 }
      }
      if (method === 'file.read') {
        return { content: diskContent, sha256: diskSha, isBinary: false, truncated: false, sizeBytes: diskContent.length }
      }
      if (method === 'file.write') {
        writeCalls += 1
        lastWriteParams = p
        diskContent = String(p.content ?? '')
        diskSha = 'sha-v2'
        return { relativePath: p.relativePath, sha256: diskSha, bytesWritten: diskContent.length }
      }
      return { ok: true }
    })

    // Stale baseline signature must be rejected without clobbering disk
    const staleRes = await mock.client.call('files.writeIfUnchanged', {
      worktree: 'ws-1',
      relativePath: 'app.ts',
      content: 'version-2',
      diskPrecondition: { expectedSignature: getDiskBaselineSignature('stale-content') }
    })
    expect(staleRes.ok).toBe(true)
    if (staleRes.ok) {
      expect(staleRes.result).toEqual({ ok: false, diskConflict: 'changed' })
    }
    expect(writeCalls).toBe(0)

    // Matching baseline writes with atomic expectedSha256
    const okRes = await mock.client.call('files.writeIfUnchanged', {
      worktree: 'ws-1',
      relativePath: 'app.ts',
      content: 'version-2',
      diskPrecondition: { expectedSignature: getDiskBaselineSignature('version-1') }
    })
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.result).toEqual({ ok: true })
    }
    expect(writeCalls).toBe(1)
    expect(lastWriteParams).toMatchObject({ expectedSha256: 'sha-v1', content: 'version-2' })
  })

  it('rejects files.createFile with EEXIST when file already exists and fixes files.pathsExist for { exists: false }', async () => {
    let writeCalls = 0
    const existingFiles = new Set(['already.ts', 'src/index.ts'])
    const mock = createMockRuntime((method, p) => {
      if (method === 'file.stat') {
        return { exists: existingFiles.has(String(p.relativePath)), sizeBytes: 10, isDir: false }
      }
      if (method === 'file.write') {
        writeCalls += 1
        return { ok: true }
      }
      return { ok: true }
    })

    const createExisting = await mock.client.call('files.createFile', {
      worktree: 'ws-1',
      relativePath: 'already.ts',
      content: 'overwrite attempt'
    })
    expect(createExisting.ok).toBe(false)
    if (!createExisting.ok) {
      expect(createExisting.error.code).toBe('EEXIST')
    }
    expect(writeCalls).toBe(0)

    const existsLegacy = await mock.client.call('files.pathsExist', {
      worktree: 'ws-1',
      paths: ['already.ts', 'missing.ts', 'src/index.ts']
    })
    expect(existsLegacy.ok).toBe(true)
    if (existsLegacy.ok) {
      expect(existsLegacy.result).toEqual({ existing: ['already.ts', 'src/index.ts'] })
    }

    const existsBatch = await mock.client.call('files.pathsExist', {
      worktree: 'ws-1',
      relativePaths: ['already.ts', 'missing.ts']
    })
    expect(existsBatch.ok).toBe(true)
    if (existsBatch.ok) {
      expect(existsBatch.result).toEqual([{ exists: true }, { exists: false }])
    }
  })

  it('lists recursive markdown documents via file.listAll with MarkdownDocument shape', async () => {
    const mock = createMockRuntime((method) => {
      if (method === 'file.listAll') {
        return {
          files: [
            { relativePath: 'docs/guide.mdx', basename: 'guide.mdx', sizeBytes: 120 },
            { relativePath: 'README.md', basename: 'README.md', sizeBytes: 80 },
            { relativePath: 'src/app.ts', basename: 'app.ts', sizeBytes: 200 }
          ],
          totalCount: 3,
          truncated: false
        }
      }
      return { ok: true }
    })

    await mock.client.call('repo.list')
    const res = await mock.client.call('files.listMarkdownDocuments', { worktree: 'ws-1' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.result).toEqual([
        {
          filePath: '/repo/docs/guide.mdx',
          relativePath: 'docs/guide.mdx',
          basename: 'guide.mdx',
          name: 'guide'
        },
        {
          filePath: '/repo/README.md',
          relativePath: 'README.md',
          basename: 'README.md',
          name: 'README'
        }
      ])
    }
  })
})

describe('Wave 2E: Global Search (Cmd+Shift+F) & Quick Open (Cmd+P)', () => {
  it('groups workspace.search matches by file with accurate 1-based column and forwards caseSensitive/regex', async () => {
    const mock = createMockRuntime((method) => {
      if (method === 'workspace.search') {
        return {
          matches: [
            { relativePath: 'src/a.ts', lineNumber: 12, lineText: 'const foo = FooBar()' },
            { relativePath: 'src/a.ts', lineNumber: 20, lineText: 'return foo' },
            { relativePath: 'src/b.ts', lineNumber: 3, lineText: 'export const foo = 1' }
          ],
          truncated: true,
          timedOut: false,
          elapsedMs: 4
        }
      }
      return { ok: true }
    })

    await mock.client.call('repo.list')
    const res = await mock.client.call('files.search', {
      worktree: 'ws-1',
      query: 'foo',
      caseSensitive: true,
      useRegex: true
    })
    expect(res.ok).toBe(true)
    const searchCall = mock.calls.find((c) => c.method === 'workspace.search')
    expect(searchCall?.params).toMatchObject({
      workspaceId: 'ws-1',
      query: 'foo',
      caseSensitive: true,
      regex: true
    })
    if (res.ok) {
      const data = res.result as {
        files: Array<{
          filePath: string
          relativePath: string
          matches: Array<{ line: number; column: number; matchLength: number; lineContent: string }>
        }>
        totalMatches: number
        truncated: boolean
      }
      expect(data.truncated).toBe(true)
      expect(data.totalMatches).toBe(3)
      expect(data.files).toHaveLength(2)
      expect(data.files[0].filePath).toBe('/repo/src/a.ts')
      expect(data.files[0].matches[0]).toEqual({
        line: 12,
        column: 7,
        matchLength: 3,
        lineContent: 'const foo = FooBar()'
      })
    }
  })

  it('uses file.listAll for files.searchPaths with quickOpenSearchVersion: 3 and returns string[] for files.listAll', async () => {
    const mock = createMockRuntime((method) => {
      if (method === 'file.listAll') {
        return {
          files: [
            { relativePath: 'src/bridge/harpia-runtime-client.ts', basename: 'harpia-runtime-client.ts', sizeBytes: 100 },
            { relativePath: 'src/index.ts', basename: 'index.ts', sizeBytes: 50 },
            { relativePath: 'README.md', basename: 'README.md', sizeBytes: 20 }
          ],
          totalCount: 3,
          truncated: false
        }
      }
      return { ok: true }
    })

    const searchPaths = await mock.client.call('files.searchPaths', {
      worktree: 'ws-1',
      query: 'runtime',
      limit: 10
    })
    expect(searchPaths.ok).toBe(true)
    expect(mock.calls.some((c) => c.method === 'workspace.search')).toBe(false)
    expect(mock.calls.some((c) => c.method === 'file.listAll')).toBe(true)
    if (searchPaths.ok) {
      expect(searchPaths.result).toMatchObject({
        quickOpenSearchVersion: 3,
        truncated: false,
        files: [
          {
            relativePath: 'src/bridge/harpia-runtime-client.ts',
            basename: 'harpia-runtime-client.ts',
            kind: 'file'
          }
        ]
      })
    }

    const listAll = await mock.client.call('files.listAll', { worktree: 'ws-1' })
    expect(listAll.ok).toBe(true)
    if (listAll.ok) {
      expect(listAll.result).toEqual([
        'src/bridge/harpia-runtime-client.ts',
        'src/index.ts',
        'README.md'
      ])
    }
  })
})

describe('Wave 2E: Git Source Control & Diff Viewer', () => {
  it('fetches live branch/ahead/behind and preserves oldPath on renamed entries in git.status', async () => {
    const mock = createMockRuntime((method) => {
      if (method === 'workspace.gitStatus') {
        return { branch: 'feat/wave2e', detached: false, ahead: 3, behind: 1, staged: 1, unstaged: 0, untracked: 0, dirty: true }
      }
      if (method === 'git.upstreamStatus') {
        return { hasUpstream: true, upstreamName: 'origin/feat/wave2e', ahead: 3, behind: 1 }
      }
      if (method === 'git.changedFiles') {
        return [
          {
            relativePath: 'src/new.ts',
            oldPath: 'src/old.ts',
            status: 'R ',
            staged: true,
            unstaged: false,
            untracked: false,
            conflicted: false
          }
        ]
      }
      return { ok: true }
    })

    const res = await mock.client.call('git.status', { worktree: 'ws-1' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.result).toMatchObject({
        branch: 'feat/wave2e',
        ahead: 3,
        behind: 1,
        upstreamStatus: {
          hasUpstream: true,
          upstreamName: 'origin/feat/wave2e',
          ahead: 3,
          behind: 1
        },
        entries: [
          {
            path: 'src/new.ts',
            oldPath: 'src/old.ts',
            area: 'staged',
            status: 'renamed'
          }
        ]
      })
    }
  })

  it('maps git.history, git.branchCompare, git.commitDiff, git.blame, and git.remote*Url accurately', async () => {
    const mock = createMockRuntime((method, p) => {
      if (method === 'git.log') {
        return [
          {
            hash: 'aaaa1111',
            shortHash: 'aaaa111',
            parents: ['bbbb2222'],
            author: 'Joao',
            dateIso: '2026-12-10T10:00:00Z',
            subject: 'feat: add bridge',
            refs: ['HEAD -> main', 'origin/main', 'tag: v1.0.0']
          }
        ]
      }
      if (method === 'git.upstreamStatus') {
        return { hasUpstream: true, upstreamName: 'origin/main', ahead: 1, behind: 0 }
      }
      if (method === 'git.branchCompare') {
        return {
          summary: {
            baseRef: 'main',
            headRef: 'HEAD',
            baseOid: '111',
            headOid: '222',
            mergeBaseOid: '111',
            commitCount: 2,
            fileCount: 1,
            additions: 10,
            deletions: 3
          },
          entries: [
            { path: 'src/a.ts', oldPath: 'src/old-a.ts', status: 'R', additions: 10, deletions: 3, isBinary: false }
          ]
        }
      }
      if (method === 'git.readBlob') {
        if (p.rev === 'parent-1') return { content: 'before\n', isBinary: false, exists: true }
        if (p.rev === 'commit-2') return { content: 'after\n', isBinary: false, exists: true }
        return { content: '', isBinary: false, exists: false }
      }
      if (method === 'git.blameFile') {
        return {
          lines: [
            {
              commitSha: 'aaaa1111',
              shortSha: 'aaaa111',
              author: 'Joao',
              authorEmail: 'joao@example.com',
              authorTime: 1700000000,
              summary: 'init',
              lineNumber: 1,
              originalLineNumber: 1,
              content: 'line 1'
            },
            {
              commitSha: 'aaaa1111',
              shortSha: 'aaaa111',
              author: 'Joao',
              authorEmail: 'joao@example.com',
              authorTime: 1700000000,
              summary: 'init',
              lineNumber: 2,
              originalLineNumber: 2,
              content: 'line 2'
            }
          ]
        }
      }
      if (method === 'git.hostedReview') {
        return {
          provider: 'github',
          webUrl: 'https://github.com/Harpia-Studio/harpia',
          branch: 'main'
        }
      }
      return { ok: true }
    })

    const hist = await mock.client.call('git.history', { worktree: 'ws-1', limit: 10 })
    expect(hist.ok).toBe(true)
    if (hist.ok) {
      expect(hist.result).toMatchObject({
        hasIncomingChanges: false,
        hasOutgoingChanges: true,
        hasMore: false,
        limit: 10,
        items: [
          {
            id: 'aaaa1111',
            parentIds: ['bbbb2222'],
            subject: 'feat: add bridge',
            displayId: 'aaaa111',
            author: 'Joao'
          }
        ]
      })
    }

    const compare = await mock.client.call('git.branchCompare', {
      worktree: 'ws-1',
      baseRef: 'main'
    })
    expect(compare.ok).toBe(true)
    if (compare.ok) {
      expect(compare.result).toMatchObject({
        summary: { baseRef: 'main', mergeBase: '111', changedFiles: 1, status: 'ready' },
        entries: [{ path: 'src/a.ts', oldPath: 'src/old-a.ts', status: 'renamed', added: 10, removed: 3 }]
      })
    }

    const commitDiff = await mock.client.call('git.commitDiff', {
      worktree: 'ws-1',
      commitOid: 'commit-2',
      parentOid: 'parent-1',
      filePath: 'src/a.ts',
      oldPath: 'src/old-a.ts'
    })
    expect(commitDiff.ok).toBe(true)
    if (commitDiff.ok) {
      expect(commitDiff.result).toMatchObject({
        kind: 'text',
        originalContent: 'before\n',
        modifiedContent: 'after\n',
        originalIsBinary: false,
        modifiedIsBinary: false
      })
    }

    const blame = await mock.client.call('git.blame', { worktree: 'ws-1', filePath: 'src/a.ts' })
    expect(blame.ok).toBe(true)
    if (blame.ok) {
      expect(blame.result).toMatchObject({
        kind: 'ready',
        headOid: 'aaaa1111',
        ranges: [1, 2, 0],
        headText: 'line 1\nline 2'
      })
    }

    const commitUrl = await mock.client.call('git.remoteCommitUrl', { worktree: 'ws-1', sha: 'aaaa1111' })
    expect(commitUrl.ok).toBe(true)
    if (commitUrl.ok) {
      expect(commitUrl.result).toBe('https://github.com/Harpia-Studio/harpia/commit/aaaa1111')
    }

    const fileUrl = await mock.client.call('git.remoteFileUrl', {
      worktree: 'ws-1',
      relativePath: 'src/a.ts',
      line: 5
    })
    expect(fileUrl.ok).toBe(true)
    if (fileUrl.ok) {
      expect(fileUrl.result).toBe('https://github.com/Harpia-Studio/harpia/blob/main/src/a.ts#L5')
    }
  })

  it('propagates real git errors on rebase/push/bulkDiscard, passes ontoRef, handles rebaseAutoStash, and rejects unsupported ops', async () => {
    const mock = createMockRuntime((method, p) => {
      if (method === 'git.rebase') {
        if (p.ontoRef === 'origin/conflict') {
          throw new Error('CONFLICT (content): Merge conflict in README.md')
        }
        return { output: 'Successfully rebased' }
      }
      if (method === 'git.rebaseAutoStash') {
        return { autoStash: true }
      }
      if (method === 'git.push') {
        throw new Error('non-fast-forward rejected')
      }
      if (method === 'git.discard') {
        return { discarded: p.relativePath }
      }
      return { ok: true }
    })

    const rebaseErr = await mock.client.call('git.rebaseFromBase', {
      worktree: 'ws-1',
      baseRef: 'origin/conflict'
    })
    expect(rebaseErr.ok).toBe(false)
    const rebaseCall = mock.calls.find((c) => c.method === 'git.rebase')
    expect(rebaseCall?.params).toMatchObject({
      workspaceId: 'ws-1',
      action: 'start',
      ontoRef: 'origin/conflict'
    })

    const autoStash = await mock.client.call('git.rebaseAutoStash', { worktree: 'ws-1' })
    expect(autoStash.ok).toBe(true)
    if (autoStash.ok) {
      expect(autoStash.result).toEqual({ autoStash: true })
    }

    const pushErr = await mock.client.call('git.push', {
      worktree: 'ws-1',
      publish: true,
      forceWithLease: true
    })
    expect(pushErr.ok).toBe(false)
    const pushCall = mock.calls.find((c) => c.method === 'git.push')
    expect(pushCall?.params).toMatchObject({
      workspaceId: 'ws-1',
      setUpstream: true,
      forceWithLease: true
    })

    const discardRes = await mock.client.call('git.bulkDiscard', {
      worktree: 'ws-1',
      filePaths: ['a.ts', 'b.ts']
    })
    expect(discardRes.ok).toBe(true)
    const discardCalls = mock.calls.filter((c) => c.method === 'git.discard')
    expect(discardCalls.map((c) => c.params)).toEqual([
      { workspaceId: 'ws-1', relativePath: 'a.ts' },
      { workspaceId: 'ws-1', relativePath: 'b.ts' }
    ])

    const cherryPickRes = await mock.client.call('git.cherryPick', {
      worktree: 'ws-1',
      commitId: 'abc'
    })
    expect(cherryPickRes.ok).toBe(true)
    expect(mock.calls.some((c) => c.method === 'git.cherryPick')).toBe(true)
  })
})

describe('Wave 2E: PTY Streaming & Agent Sessions', () => {
  it('supports terminal.create .handle, terminal.send shape, terminal.updateViewport, terminal.wait, and terminal.multiplex', async () => {
    const mock = createMockRuntime((method, p) => {
      if (method === 'terminal.create') {
        return { id: 'term-uuid-1', ptyId: 42, title: 'zsh', cols: 120, rows: 32, alive: true }
      }
      if (method === 'terminal.read') {
        return { id: p.id, content: 'initial prompt $ ', totalBytes: 17, nextOffsetBytes: 17, alive: true, exitCode: null }
      }
      if (method === 'terminal.wait') {
        return { matched: true, timedOut: false, exited: false, exitCode: null, tail: 'ready' }
      }
      return { ok: true }
    })

    const created = await mock.client.call('terminal.create', { worktree: 'ws-1' })
    expect(created.ok).toBe(true)
    let handle = ''
    if (created.ok) {
      const res = created.result as { handle: string; terminal: { handle: string; ptyId: string } }
      expect(res.handle).toBe('term-uuid-1')
      expect(res.terminal.handle).toBe('term-uuid-1')
      handle = res.handle
    }

    const sendRes = await mock.client.call('terminal.send', { terminal: handle, text: 'ls\n' })
    expect(sendRes.ok).toBe(true)
    if (sendRes.ok) {
      expect(sendRes.result).toMatchObject({ ok: true, send: { accepted: true, handle: 'term-uuid-1' } })
    }

    await mock.client.call('terminal.updateViewport', {
      terminal: handle,
      viewport: { cols: 100, rows: 40 }
    })
    expect(
      mock.calls.some(
        (c) =>
          c.method === 'terminal.resize' &&
          c.params.id === 'term-uuid-1' &&
          c.params.cols === 100 &&
          c.params.rows === 40
      )
    ).toBe(true)

    const waitRes = await mock.client.call('terminal.wait', {
      terminal: handle,
      pattern: 'ready',
      timeoutMs: 2000
    })
    expect(waitRes.ok).toBe(true)
    if (waitRes.ok) {
      expect(waitRes.result).toMatchObject({ matched: true, tail: 'ready' })
    }

    // terminal.multiplex must emit ready immediately and route binary frames
    const responses: Array<Record<string, unknown>> = []
    const binaryOut: Uint8Array[] = []
    const mux = await mock.client.subscribe(
      'terminal.multiplex',
      {},
      {
        onResponse: (r) => {
          if (r.ok) responses.push(r.result as Record<string, unknown>)
        },
        onBinary: (bytes) => {
          binaryOut.push(bytes)
        }
      }
    )

    expect(responses[0]).toEqual({ type: 'ready' })
    expect(typeof mux.sendBinary).toBe('function')

    mux.sendBinary?.(
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Subscribe,
        streamId: 0,
        seq: 0,
        payload: encodeTerminalStreamJson({
          streamId: 1,
          terminal: handle,
          viewport: { cols: 90, rows: 24 }
        })
      })
    )

    expect(responses.some((r) => r.type === 'subscribed' && r.streamId === 1)).toBe(true)
    expect(mock.hasBinaryListener(42)).toBe(true)

    // Input frame routes to terminal.write
    mux.sendBinary?.(
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Input,
        streamId: 1,
        seq: 0,
        payload: encodeTerminalStreamText('echo hi\n')
      })
    )
    expect(
      mock.calls.some(
        (c) => c.method === 'terminal.write' && c.params.id === 'term-uuid-1' && c.params.data === 'echo hi\n'
      )
    ).toBe(true)

    // Binary PTY data forwards as Output frame
    mock.emitBinary(42, {
      channelId: 42,
      opcode: BinaryOpcode.Data,
      payload: new TextEncoder().encode('hi\r\n')
    })
    const outputFrame = binaryOut
      .map((b) => decodeTerminalStreamFrame(b))
      .find((f) => f?.opcode === TerminalStreamOpcode.Output && f.streamId === 1)
    expect(outputFrame).toBeDefined()
    expect(decodeTerminalStreamText(outputFrame!.payload)).toBe('hi\r\n')

    // terminal.exited push event emits end with real exitCode
    mock.emitEvent('terminal.exited', {
      id: 'term-uuid-1',
      ptyId: 42,
      workspaceId: 'ws-1',
      exitCode: 137
    })
    expect(
      responses.some(
        (r) => r.type === 'end' && r.streamId === 1 && r.verdict === 'exited' && r.exitCode === 137
      )
    ).toBe(true)

    mux.unsubscribe()
  })

  it('hydrates persisted agent sessions, keeps agentSession.ensure idempotent, supports setOption, and aggregates nativeChat deltas', async () => {
    let createCount = 0
    const mock = createMockRuntime((method, p) => {
      if (method === 'chat.list') {
        return [
          {
            id: 'persisted-1',
            workspaceId: 'ws-1',
            agentId: 'claude',
            title: 'Persisted Chat',
            status: 'idle',
            runtimeFence: 2,
            contextEpoch: 1,
            tokenEstimate: 0,
            createdAtMs: 1700000000000,
            updatedAtMs: 1700000001000
          }
        ]
      }
      if (method === 'chat.messages') {
        if (p.sessionId === 'persisted-1') {
          return [
            {
              id: 'm1',
              sessionId: 'persisted-1',
              seq: 1,
              epoch: 1,
              role: 'user',
              content: 'hello persisted',
              createdAtMs: 1700000000500
            },
            {
              id: 'm2',
              sessionId: 'persisted-1',
              seq: 2,
              epoch: 1,
              role: 'assistant',
              content: 'welcome back',
              createdAtMs: 1700000000900
            }
          ]
        }
        return []
      }
      if (method === 'chat.create') {
        createCount += 1
        return { id: `created-${createCount}` }
      }
      if (method === 'agent.installed') {
        return [
          { definition: { id: 'claude', name: 'Claude Code' }, installed: true, resolvedPath: '/usr/bin/claude' },
          { definition: { id: 'codex', name: 'Codex' }, installed: false, resolvedPath: null }
        ]
      }
      if (method === 'agent.catalog') {
        return [
          { id: 'claude', name: 'Claude Code' },
          { id: 'codex', name: 'Codex' }
        ]
      }
      return { ok: true }
    })

    // Hydration on agentSession.list
    const listRes = await mock.client.call('agentSession.list')
    expect(listRes.ok).toBe(true)
    if (listRes.ok) {
      const sessions = (listRes.result as { sessions: Array<{ sessionId: string }> }).sessions
      expect(sessions.some((s) => s.sessionId === 'persisted-1')).toBe(true)
    }

    // Hydration on agentSession.history
    const histRes = await mock.client.call('agentSession.history', { sessionId: 'persisted-1' })
    expect(histRes.ok).toBe(true)
    if (histRes.ok) {
      const page = (histRes.result as { page: { items: Array<unknown> } }).page
      expect(page.items).toHaveLength(2)
    }

    // agentSession.ensure is idempotent and preserves existing items without calling chat.create
    const ensureRes = await mock.client.call('agentSession.ensure', {
      sessionId: 'persisted-1',
      agent: 'claude',
      workspaceId: 'ws-1'
    })
    expect(ensureRes.ok).toBe(true)
    expect(createCount).toBe(0)
    if (ensureRes.ok) {
      const ensured = ensureRes.result as { replayed: boolean; page: { items: Array<unknown> } }
      expect(ensured.replayed).toBe(true)
      expect(ensured.page.items).toHaveLength(2)
    }

    // agentSession.setOption persists option on session
    const optRes = await mock.client.call('agentSession.setOption', {
      sessionId: 'persisted-1',
      key: 'effort',
      value: 'high'
    })
    expect(optRes.ok).toBe(true)
    if (optRes.ok) {
      expect(optRes.result).toMatchObject({
        ok: true,
        value: {
          key: 'effort',
          value: 'high',
          options: { effort: 'high' }
        }
      })
    }

    // Separation of agent.installed vs agent.catalog
    const detected = await mock.client.call('preflight.detectAgents')
    expect(detected.ok).toBe(true)
    if (detected.ok) {
      expect(detected.result).toEqual(['claude'])
    }

    // nativeChat.subscribe aggregates deltas into one message ID with spec-compliant lifecycle
    const frames: Array<Record<string, unknown>> = []
    const sub = await mock.client.subscribe(
      'nativeChat.subscribe',
      { sessionId: 'live-chat-1' },
      {
        onResponse: (r) => {
          if (r.ok) frames.push(r.result as Record<string, unknown>)
        }
      }
    )

    mock.emitEvent('chat.delta', {
      sessionId: 'live-chat-1',
      event: { kind: 'text', text: 'Hello ' }
    })
    mock.emitEvent('chat.delta', {
      sessionId: 'live-chat-1',
      event: { kind: 'text', text: 'world!' }
    })
    mock.emitEvent('chat.delta', {
      sessionId: 'live-chat-1',
      event: { kind: 'turn_complete' }
    })

    const appended = frames.filter((f) => f.type === 'appended')
    expect(appended).toHaveLength(3)
    const msg1 = (appended[0].messages as Array<{ id: string; blocks: Array<{ text: string }> }>)[0]
    const msg2 = (appended[1].messages as Array<{ id: string; blocks: Array<{ text: string }> }>)[0]
    expect(msg1.id).toBe(msg2.id)
    expect(msg2.blocks[0].text).toBe('Hello world!')

    const workingLifecycle = parseRuntimeNativeChatTurnLifecycle(appended[0].lifecycle)
    const completedLifecycle = parseRuntimeNativeChatTurnLifecycle(appended[2].lifecycle)
    expect(workingLifecycle?.state).toBe('working')
    expect(completedLifecycle?.state).toBe('completed')
    expect(workingLifecycle?.turnId).toBe(completedLifecycle?.turnId)

    sub.unsubscribe()
    mock.client.close()
  })
})
