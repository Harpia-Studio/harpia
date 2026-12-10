import type { SettingsSearchEntry } from '../search/settings-search'

export function getHarpiaHubPaneSearchEntries(): SettingsSearchEntry[] {
  return [
    {
      id: 'harpia-hub-collab',
      title: 'Harpia Hub Collab',
      description: 'Team topics, interactive HTML artifact reviews, decision voting, and AI auto-resume.',
      keywords: ['hub', 'collab', 'team', 'topics', 'artifact', 'decision', 'auto-resume', 'kermit']
    },
    {
      id: 'harpia-hub-post-quantum',
      title: 'Post-Quantum Security (ML-KEM-1024 & ML-DSA-87)',
      description: 'Hybrid X25519 + ML-KEM-1024 channel encryption, Ed25519 + ML-DSA-87 signed decisions, Argon2id, and Vault sealing.',
      keywords: ['post-quantum', 'pqc', 'ml-kem', 'ml-dsa', 'quantum', 'fingerprint', 'encryption', 'argon2id']
    },
    {
      id: 'harpia-hub-server-host',
      title: 'Host Harpia Hub Server on this PC',
      description: 'Run a local Harpia Hub Server in one click with Tailscale and ngrok tunnel detection.',
      keywords: ['host', 'server', 'tailscale', 'ngrok', 'tunnel', 'local', 'port', '4270']
    },
    {
      id: 'harpia-hub-server-connect',
      title: 'Connect or Join a Harpia Hub Server',
      description: 'Join via PQ-pinned invite link or sign in with handle/email and password.',
      keywords: ['connect', 'join', 'invite', 'login', 'websocket', 'team']
    },
    {
      id: 'harpia-hub-server-download',
      title: 'Download & Self-Host Harpia Hub Server',
      description: 'Download standalone harpia-hub binary for Linux, macOS, and Windows or run on a VPS.',
      keywords: ['download', 'binary', 'linux', 'macos', 'windows', 'vps', 'self-host', 'cli']
    }
  ]
}
