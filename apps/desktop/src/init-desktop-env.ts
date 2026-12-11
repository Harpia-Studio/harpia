type HarpiaRuntimeGlobal = typeof globalThis & {
  __HARPIA_RUNTIME_MODE__?: "desktop" | "web";
  __ORCA_WEB_CLIENT__?: boolean;
};

const runtimeGlobal = globalThis as HarpiaRuntimeGlobal;
runtimeGlobal.__HARPIA_RUNTIME_MODE__ = "desktop";
runtimeGlobal.__ORCA_WEB_CLIENT__ = false;
