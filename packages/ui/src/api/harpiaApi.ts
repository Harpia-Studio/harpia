import type {
  AddProjectParams,
  BinaryFrameHandler,
  CreateWorkspaceParams,
  DoctorReport,
  DiagnosticBundleResult,
  HarpiaTransport,
  ProjectRecord,
  PushEventHandler,
  SettingsGetParams,
  SettingsMapResult,
  SettingsSetParams,
  SettingsSetResult,
  SystemInfo,
  UiStateGetParams,
  UiStateGetResult,
  UiStateSaveParams,
  UiStateSaveResult,
  UpdateProjectParams,
  UpdateWorkspaceParams,
  WorkspaceRecord,
  WorkspaceSpaceReport,
} from "@harpia/protocol";

export interface HarpiaApi {
  readonly transport: HarpiaTransport;
  readonly system: {
    info: () => Promise<SystemInfo>;
    ping: (message?: string) => Promise<unknown>;
  };
  readonly settings: {
    get: (params?: SettingsGetParams) => Promise<SettingsMapResult>;
    set: (params: SettingsSetParams) => Promise<SettingsSetResult>;
  };
  readonly uiState: {
    get: (params: UiStateGetParams) => Promise<UiStateGetResult>;
    save: (params: UiStateSaveParams) => Promise<UiStateSaveResult>;
  };
  readonly projects: {
    list: () => Promise<ProjectRecord[]>;
    add: (params: AddProjectParams) => Promise<ProjectRecord>;
    update: (params: UpdateProjectParams) => Promise<ProjectRecord>;
    remove: (id: string) => Promise<boolean>;
  };
  readonly workspaces: {
    list: () => Promise<WorkspaceRecord[]>;
    listDeleted: () => Promise<WorkspaceRecord[]>;
    create: (params: CreateWorkspaceParams) => Promise<WorkspaceRecord>;
    update: (params: UpdateWorkspaceParams) => Promise<WorkspaceRecord>;
    archive: (id: string) => Promise<WorkspaceRecord>;
    restore: (id: string) => Promise<WorkspaceRecord>;
    sleep: (id: string, sleeping: boolean) => Promise<WorkspaceRecord>;
    deletePermanent: (id: string) => Promise<boolean>;
    spaceAnalysis: () => Promise<WorkspaceSpaceReport>;
  };
  readonly diagnostics: {
    doctor: () => Promise<DoctorReport>;
    exportBundle: () => Promise<DiagnosticBundleResult>;
  };
  readonly events: {
    subscribe: (topic: string, handler: PushEventHandler) => () => void;
    subscribeBinary: (channelId: number, handler: BinaryFrameHandler) => () => void;
  };
}

export function createHarpiaApi(transport: HarpiaTransport): HarpiaApi {
  return {
    transport,
    system: {
      info: () => transport.systemInfo(),
      ping: (message = "ui") => transport.ping({ message }),
    },
    settings: {
      get: (params = { keys: null }) => transport.call<SettingsMapResult>("settings.get", params),
      set: (params) => transport.call<SettingsSetResult>("settings.set", params),
    },
    uiState: {
      get: (params) => transport.call<UiStateGetResult>("uiState.get", params),
      save: (params) => transport.call<UiStateSaveResult>("uiState.save", params),
    },
    projects: {
      list: () => transport.call<ProjectRecord[]>("project.list", null),
      add: (params) => transport.call<ProjectRecord>("project.add", params),
      update: (params) => transport.call<ProjectRecord>("project.update", params),
      remove: (id) => transport.call<boolean>("project.remove", { id }),
    },
    workspaces: {
      list: () => transport.call<WorkspaceRecord[]>("workspace.list", null),
      listDeleted: () => transport.call<WorkspaceRecord[]>("workspace.listDeleted", null),
      create: (params) => transport.call<WorkspaceRecord>("workspace.create", params),
      update: (params) => transport.call<WorkspaceRecord>("workspace.update", params),
      archive: (id) => transport.call<WorkspaceRecord>("workspace.archive", { id }),
      restore: (id) => transport.call<WorkspaceRecord>("workspace.restore", { id }),
      sleep: (id, sleeping) => transport.call<WorkspaceRecord>("workspace.sleep", { id, sleeping }),
      deletePermanent: (id) => transport.call<boolean>("workspace.deletePermanent", { id }),
      spaceAnalysis: () => transport.call<WorkspaceSpaceReport>("workspace.spaceAnalysis", null),
    },
    diagnostics: {
      doctor: () => transport.call<DoctorReport>("diagnostics.doctor", null),
      exportBundle: () => transport.call<DiagnosticBundleResult>("diagnostics.bundle.export", null),
    },
    events: {
      subscribe: (topic, handler) => {
        if (!transport.subscribe) return () => {};
        return transport.subscribe(topic, handler);
      },
      subscribeBinary: (channelId, handler) => {
        if (!transport.subscribeBinary) return () => {};
        return transport.subscribeBinary(channelId, handler);
      },
    },
  };
}
