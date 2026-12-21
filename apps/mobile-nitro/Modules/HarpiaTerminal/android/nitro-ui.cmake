set(HARPIA_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(HARPIA_GHOSTTY_JNILIBS "${HARPIA_REPO_ROOT}/apps/mobile/modules/harpia-terminal/android/src/main/jniLibs")

add_library(harpia-ghostty-vt SHARED IMPORTED)
set_target_properties(
  harpia-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${HARPIA_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  HarpiaTerminal
  PRIVATE "${HARPIA_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(HarpiaTerminal harpia-ghostty-vt log)

# HarpiaTerminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops HarpiaTerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/HarpiaTerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${HARPIA_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE harpia-ghostty-vt log)
