import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../../api-types'
import type { FolderWorkspaceCreateProgressEvent } from '../../../shared/folder-workspaces/folder-workspace-create'

export const folderWorkspacesApi = {
  list: () => ipcRenderer.invoke('folderWorkspaces:list'),
  get: (args) => ipcRenderer.invoke('folderWorkspaces:get', args),
  getPathStatus: (args) => ipcRenderer.invoke('folderWorkspaces:getPathStatus', args),
  create: (args) => ipcRenderer.invoke('folderWorkspaces:create', args),
  update: (args) => ipcRenderer.invoke('folderWorkspaces:update', args),
  delete: (args) => ipcRenderer.invoke('folderWorkspaces:delete', args),
  addRepo: (args) => ipcRenderer.invoke('folderWorkspaces:addRepo', args),
  removeRepo: (args) => ipcRenderer.invoke('folderWorkspaces:removeRepo', args),
  onCreateProgress: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: FolderWorkspaceCreateProgressEvent
    ) => callback(data)
    ipcRenderer.on('folderWorkspaceCreate:progress', listener)
    return () => ipcRenderer.removeListener('folderWorkspaceCreate:progress', listener)
  }
} satisfies PreloadApi['folderWorkspaces']
