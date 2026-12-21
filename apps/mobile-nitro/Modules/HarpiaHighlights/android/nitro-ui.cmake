set(HARPIAH_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")

add_library(HarpiaHighlightsLexer STATIC
  "${HARPIAH_LEXER}/harpia_highlights.c"
  "${HARPIAH_LEXER}/Vendor/highlights/highlights.c"
  "${HARPIAH_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${HARPIAH_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

set_target_properties(HarpiaHighlightsLexer PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
)

target_include_directories(HarpiaHighlightsLexer
  PUBLIC "${HARPIAH_LEXER}/include"
  PRIVATE
    "${HARPIAH_LEXER}"
    "${HARPIAH_LEXER}/Vendor"
    "${HARPIAH_LEXER}/Vendor/highlights"
    "${HARPIAH_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(HarpiaHighlightsLexer PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(HarpiaHighlightsLexer PRIVATE -O2)

target_link_libraries(HarpiaHighlights HarpiaHighlightsLexer)
