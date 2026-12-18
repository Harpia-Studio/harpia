# Harpia Collab Server

Lightweight, zero-knowledge Post-Quantum Encrypted (`X25519 + ML-KEM-768` + `Ed25519 + ML-DSA-65` + `AES-256-GCM`) relay server backed by SQLite (WAL mode).

## Run Locally

```bash
node apps/collab-server/src/bin.ts --port 4773 --db ~/.harpia-collab/collab.sqlite
```

On first boot, the server prints a one-time **Admin Bootstrap Token**. Paste the server URL + bootstrap token in **Harpia -> Settings -> Collab** to create your Admin identity and generate invite links for teammates.

## Run with Docker

```bash
docker build -t harpia-collab-server apps/collab-server
docker run -d --name harpia-collab \
  -p 4773:4773 \
  -v harpia-collab-data:/data \
  harpia-collab-server
docker logs harpia-collab
```

## OTA Updates

Set `HARPIA_COLLAB_OTA_ENABLED=1` and `HARPIA_COLLAB_OTA_INSTALL_DIR=/opt/harpia-collab` to enable periodic SHA-256 verified OTA updates from GitHub Releases (`collab-server-latest`).

- `GET /health` includes `version` and `sha`.
- `GET /v1/admin/ota`, `POST /v1/admin/ota/check`, and `POST /v1/admin/ota/update` expose OTA status and on-demand updates to Admin identities.
- Run `node current/src/bin.ts ota-preflight --install-dir /opt/harpia-collab` in `ExecStartPre` to automatically roll back to `previous` if a new release fails to become healthy.
