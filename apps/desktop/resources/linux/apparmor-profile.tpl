abi <abi/4.0>,
include <tunables/global>

profile "${executable}" "/opt/${sanitizedProductName}/${executable}" flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/${executable}>
}

profile "${executable}-desktop-chrome-headless-shell" "/**/tools/chrome-headless-shell/*/*/chrome-headless-shell" flags=(unconfined) {
  userns,

  include if exists <local/harpia-chrome-headless-shell>
}
