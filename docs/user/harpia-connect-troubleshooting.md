# Harpia Connect troubleshooting

A Harpia Connect connection passes through four stages:

1. **This device** reaches Harpia Connect over the internet.
2. **Harpia Connect** verifies your sign-in and host link.
3. **The host's tunnel** (`cloudflared`) forwards the request to the host.
4. **Harpia on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details**—the first failed stage identifies the cause below. On the host itself, run `harpia connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

Harpia Connect could not reach the host's tunnel (host is asleep/offline, Harpia isn't running, or outbound port 7844 is blocked).

1. Confirm the host is awake and running Harpia.
2. Run `harpia connect status` on the host.
3. If the host was offline for 7+ days on an older version, start and update Harpia on the host to recreate its tunnel.

## Port 7844 is blocked on the host

`cloudflared` connects outbound to Cloudflare on **TCP and UDP port 7844** (normal web traffic still works when 7844 is blocked).

- **Tailscale exit node**: Run `tailscale set --exit-node=` on the host or allow outbound 7844 on the exit node.
- **Work VPN / firewall**: Allow outbound TCP/UDP 7844, or bypass Harpia Connect by adding a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## The tunnel works, but Harpia does not answer

The tunnel is up, but Harpia didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `HARPIA_HOST` bound only a non-loopback IP).

Restart Harpia on the host (`harpia service restart` for a background service) and run `harpia connect status`.

## The Harpia Connect address does not resolve or answer

The host's Harpia Connect address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `harpia connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If the address no longer points to this host, re-link it: toggle **Harpia Connect** off and on in **Settings → Sharing & access**, or run `harpia connect link` and restart the server.

## This device can't reach Harpia Connect

The issue is on the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Temporarily disable VPNs, firewalls, ad blockers, or DNS filters (on iPhone, test turning off Wi-Fi **Connectivity Assist**).
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

- **Different account**: Sign in to the same Harpia Connect account on both sides (on host: `harpia connect logout && harpia connect`).
- **Harpia Connect disabled on host**: Turn on **Settings → Sharing & access → Harpia Connect** or run `harpia connect`.
- **Link not yet applied**: Restart Harpia on the host (`harpia service restart` or restart desktop app).
- **Expired session**: Sign out of Harpia Connect and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `harpia auth connect-device approve <code>` on the host ([Approve new devices](./remote-access.md#approve-new-devices)).
- **Machine limit reached**: Deregister an unused host or [link a paid Harpia Classic account](./remote-access.md#more-machines-with-harpia-classic), then restart the host.

## The clock is off

Harpia Connect uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older Harpia

Update Harpia on the host machine ([Updating Harpia](./updating.md)).

## Harpia Connect returned an error

| Error                                            | Fix                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` / tunnel limit | Deregister an unused host or link a paid Harpia Classic account, then restart the host.                                       |
| `auth_invalid` / `invalid_bearer`                | Run `harpia connect login` (or `harpia connect logout && harpia connect`), then restart the server.                           |
| Expired or invalid link proof                    | Sync system clock, update Harpia, and restart.                                                                                |
| HTTP 403 (unrecognized)                          | If device approval is on, update the client and approve it; otherwise check proxies/firewalls and save any Cloudflare Ray ID. |
| HTTP 408, 429, or 5xx                            | Temporary—wait a few minutes for automatic retry.                                                                             |

After fixing a permanent error, restart the host (`harpia service restart` or restart `harpia serve`). If Harpia stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).

## Report a problem

Open an issue on [GitHub](https://github.com/Harpia-Studio/harpia/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `harpia connect status` on the host
- Trace ID (if shown)
- `~/.harpia/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)
