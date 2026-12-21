// oxlint-disable effecttsgo/node-builtin-import -- ephemeral loopback callback server for OAuth redirect_uri
// Harpia signs agents' MCP servers in itself and keeps the tokens in its secret store.
// Only the MCP gateway reads them, to add them to the upstream request; they never reach
// provider config, logs, transcripts or tool output.
import * as NodeHttp from "node:http";

import { mcpServerVariableRecord, type ResolvedMcpServer } from "@harpia/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Base64Url from "effect/encoding/Base64Url";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@harpia/shared/KeyedLock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Safe to show: never carries a URL with a code, a token or a secret. */
export class McpClientOAuthError extends Schema.TaggedError<McpClientOAuthError>()(
  "McpClientOAuthError",
  {
    server: Schema.String,
    detail: Schema.String,
    /** Harpia refused where the server sends its sign-in; no other client may sign it in either. */
    untrusted: Schema.optional(Schema.Boolean),
    /** The authorization server refused the grant or client; retrying won't help. */
    rejected: Schema.optional(Schema.Boolean),
  },
) {}

const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.optional(Schema.String),
    /** Epoch milliseconds. */
    expiresAt: Schema.optional(Schema.Number),
    tokenEndpoint: Schema.String,
    clientId: Schema.String,
    /** Only a secret the server issued at registration; a registered client's stays in settings. */
    issuedClientSecret: Schema.optional(Schema.String),
    /** The client came from settings, so its secret is read from there and only for this client. */
    configuredClient: Schema.optional(Schema.Boolean),
    /** The authorization server that issued the grant; refresh only goes to its token endpoint. */
    issuer: Schema.String,
    /** The token endpoint takes the client secret only as HTTP Basic. */
    basicAuth: Schema.optional(Schema.Boolean),
    resource: Schema.String,
    /** The server's URL when it was signed in; a changed URL needs a new sign-in. */
    url: Schema.String,
  }),
);
type StoredToken = typeof StoredToken.Type;
const decodeStored = Schema.decodeUnknownOption(StoredToken);
const encodeStored = Schema.encodeEffect(StoredToken);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

interface Discovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly basicAuthOnly: boolean;
}

interface LoopbackCallback {
  readonly callbackUrl: string;
  readonly respond: (outcome: { readonly ok: boolean; readonly detail?: string }) => void;
}

interface LoopbackListener {
  readonly port: number;
  readonly received: Deferred.Deferred<LoopbackCallback, McpClientOAuthError>;
  readonly close: () => void;
}

interface PendingSignIn {
  readonly startedAt: number;
  readonly configuredClient: boolean;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly issuedClientSecret: string | undefined;
  readonly discovery: Discovery;
  readonly url: string;
  readonly loopback: LoopbackListener | undefined;
}

const REFRESH_MARGIN_MS = 5 * 60_000;
/** The background refresh waits at least this long, so a short-lived or unrefreshable token never spins. */
const BACKGROUND_RETRY_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const LOOPBACK_ORPHAN_RESPONSE_MS = 20_000;
const INITIALIZE_PROBE_TIMEOUT = Duration.seconds(5);
const MAX_INITIALIZE_PROBE_BYTES = 32 * 1024;
const MCP_INITIALIZE_PROBE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "harpia", version: "0.1.0" },
  },
});

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

function mcpOAuthCallbackPage(options: {
  readonly ok: boolean;
  readonly serverName: string;
  readonly detail?: string;
  readonly nonce: string;
}): string {
  const title = options.ok ? `Signed in to ${options.serverName}` : "Sign-in couldn't finish";
  const description = options.ok
    ? "You can close this tab and return to Harpia."
    : (options.detail ?? "Return to Harpia and try signing in again.");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)} · Harpia</title>
<style>
:root{font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#18181b;background:#fafafa;color-scheme:light dark}
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px}
main{width:100%;max-width:440px;background:#fff;border:1px solid #e4e4e7;border-radius:20px;padding:32px;box-shadow:0 12px 40px #00000008}
.brand{font-size:16px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;margin-bottom:32px;color:#71717a}
.status{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:${options.ok ? "#ecfdf5" : "#fef2f2"};color:${options.ok ? "#059669" : "#dc2626"};margin-bottom:20px}
h1{font-size:22px;font-weight:600;letter-spacing:-.5px;line-height:1.25;margin:0 0 10px}p{font-size:15px;line-height:1.6;color:#71717a;margin:0}
@media(prefers-color-scheme:dark){:root{color:#fafafa;background:#09090b}main{background:#18181b;border-color:#27272a;box-shadow:0 12px 40px #0003}.brand,p{color:#a1a1aa}.status{background:${options.ok ? "#064e3b" : "#450a0a"};color:${options.ok ? "#34d399" : "#f87171"}}}
</style></head><body><main><div class="brand">Harpia</div>
<div class="status" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${options.ok ? '<path d="m5 12 4 4L19 6"/>' : '<path d="m6 6 12 12M6 18 18 6"/>'}</svg></div>
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p>
</main><script nonce="${escapeHtml(options.nonce)}">history.replaceState(null,"","/callback");</script></body></html>`;
}

function startLoopbackListener(
  expectedState: string,
  serverName: string,
  nonce: string,
): Effect.Effect<LoopbackListener | undefined> {
  return Effect.tryPromise({
    try: () =>
      new Promise<LoopbackListener>((resolve, reject) => {
        const received = Deferred.makeUnsafe<LoopbackCallback, McpClientOAuthError>();
        let port = 0;
        let closed = false;
        let settled = false;
        let pendingRespond:
          | ((outcome: { readonly ok: boolean; readonly detail?: string }) => void)
          | undefined;

        const writeHtml = (
          response: NodeHttp.ServerResponse,
          status: number,
          ok: boolean,
          detail: string | undefined,
          onDone?: () => void,
        ) => {
          if (response.writableEnded) {
            onDone?.();
            return;
          }
          response.writeHead(status, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`,
            connection: "close",
          });
          response.end(
            mcpOAuthCallbackPage({
              ok,
              serverName,
              ...(detail === undefined ? {} : { detail }),
              nonce,
            }),
            onDone,
          );
        };

        const httpServer = NodeHttp.createServer((request, response) => {
          const parsed = new URL(request.url ?? "/", "http://127.0.0.1");
          if (request.method !== "GET" || parsed.pathname !== "/callback") {
            response.writeHead(404, { "content-type": "text/plain", connection: "close" });
            response.end("Not found");
            return;
          }
          if (parsed.searchParams.get("state") !== expectedState) {
            writeHtml(
              response,
              400,
              false,
              "This sign-in link has expired or doesn't match. Return to Harpia and try again.",
            );
            return;
          }
          if (settled) {
            writeHtml(response, 200, true, "You can close this tab and return to Harpia.");
            return;
          }
          settled = true;
          const callbackUrl = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
          let responded = false;
          const respond = (outcome: { readonly ok: boolean; readonly detail?: string }) => {
            if (responded) return;
            responded = true;
            pendingRespond = undefined;
            writeHtml(response, outcome.ok ? 200 : 400, outcome.ok, outcome.detail, () => {
              close();
              httpServer.closeAllConnections?.();
            });
          };
          pendingRespond = respond;
          response.setTimeout(LOOPBACK_ORPHAN_RESPONSE_MS, () => {
            respond({
              ok: false,
              detail: "Harpia stopped waiting for this sign-in. Return to Harpia and try again.",
            });
          });
          Effect.runSync(Deferred.succeed(received, { callbackUrl, respond }));
        });

        const close = () => {
          if (closed) return;
          closed = true;
          const respondPending = pendingRespond;
          pendingRespond = undefined;
          Effect.runSync(
            Deferred.fail(
              received,
              new McpClientOAuthError({
                server: serverName,
                detail: `Start the sign-in to ${serverName} again.`,
              }),
            ),
          );
          httpServer.close();
          if (respondPending !== undefined) {
            respondPending({
              ok: false,
              detail: "This sign-in was cancelled. Return to Harpia to try again.",
            });
          } else {
            httpServer.closeAllConnections?.();
          }
        };

        httpServer.once("error", reject);
        httpServer.listen(0, "127.0.0.1", () => {
          httpServer.off("error", reject);
          const address = httpServer.address();
          if (address === null || typeof address === "string") {
            close();
            reject(new Error("Loopback server did not bind to an IPv4 port."));
            return;
          }
          port = address.port;
          httpServer.unref();
          resolve({ port, received, close });
        });
      }),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));
}
/** RFC 6749 token error codes; anything else an upstream sends is not shown. */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const DISCOVERY_TTL_MS = 10 * 60_000;
/** Metadata and token responses are small JSON; a larger body is not one Harpia will hold. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Token errors that mean the grant itself is gone. A refused client (`invalid_client`,
 * `unauthorized_client`) is a settings problem: fixing the client recovers the same grant.
 */
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);
const REQUEST_TIMEOUT = "15 seconds";

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The body as text, or undefined once it passes `MAX_RESPONSE_BYTES`; it is read no further. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

/** A pasted address may lack its scheme. */
function parsePasted(text: string): URL | undefined {
  for (const candidate of [text.trim(), `http://${text.trim()}`]) {
    if (URL.canParse(candidate)) return new URL(candidate);
  }
  return undefined;
}

/** Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside. */
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

const configuredOAuth = (server: ResolvedMcpServer) =>
  server.transport.type === "http" ? server.transport.oauth : undefined;
const configuredSecret = (server: ResolvedMcpServer) =>
  configuredOAuth(server)?.clientSecret?.value || undefined;

/**
 * Where a client from settings may sign in: the issuer pinned in settings, else, when it has a
 * secret, only the server's own origin. Discovery alone never decides where a secret goes.
 */
const configuredIssuerAllowed = (server: ResolvedMcpServer, issuer: string) => {
  const pinned = configuredOAuth(server)?.issuer;
  if (pinned !== undefined) return sameIdentifier(pinned, issuer);
  if (configuredSecret(server) === undefined || server.transport.type !== "http") return true;
  return new URL(issuer).origin === new URL(server.transport.url).origin;
};

/**
 * A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned
 * in settings. Without one, everything sent there (codes, verifiers, a secret the issuer itself
 * issued, refresh tokens) came from that issuer, so the token endpoint its verified metadata
 * names is trusted: providers such as PlanetScale serve it from another host.
 */
const tokenEndpointTrusted = (server: ResolvedMcpServer, issuer: string, endpoint: string) => {
  const pinned = configuredOAuth(server)?.tokenEndpoint;
  // Exactly the pinned address: secrets go where the request goes, slash and all.
  if (pinned !== undefined) return URL.canParse(pinned) && new URL(pinned).href === endpoint;
  if (configuredSecret(server) === undefined) return true;
  return new URL(endpoint).origin === new URL(issuer).origin;
};

/**
 * A grant serves the client and endpoints it was issued for: a settings change of client, issuer
 * or token endpoint retires it before anything is sent with it.
 */
const grantMatches = (
  server: ResolvedMcpServer,
  grant: {
    readonly configuredClient?: boolean | undefined;
    readonly clientId: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
  },
) => {
  const configured = configuredOAuth(server);
  if (!tokenEndpointTrusted(server, grant.issuer, grant.tokenEndpoint)) return false;
  if (grant.configuredClient !== true) return configured === undefined;
  return configured?.clientId === grant.clientId && configuredIssuerAllowed(server, grant.issuer);
};

function discoveryFrom(
  issuer: string,
  protectedResource: Readonly<Record<string, unknown>> | undefined,
  authServer: Readonly<Record<string, unknown>> | undefined,
): Discovery | null {
  // The metadata must name the issuer it was fetched for, or another server's endpoints could
  // stand in for it (RFC 8414 §3.3).
  const named = stringOf(authServer?.issuer);
  if (named === undefined || !sameIdentifier(named, issuer)) return null;
  // Codes, verifiers, client secrets and refresh tokens go to these, so each must pass the
  // same policy as the server itself; a discovery document can name any address.
  const endpoint = (value: unknown) => {
    const text = stringOf(value);
    return text === undefined ? undefined : parseCredentialDestination(text)?.toString();
  };
  const authorizationEndpoint = endpoint(authServer?.authorization_endpoint);
  const tokenEndpoint = endpoint(authServer?.token_endpoint);
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return null;
  const resourceScopes = Array.isArray(protectedResource?.scopes_supported)
    ? protectedResource.scopes_supported.filter(
        (scope): scope is string => typeof scope === "string",
      )
    : [];
  const authScopes = Array.isArray(authServer?.scopes_supported)
    ? authServer.scopes_supported.filter((scope): scope is string => typeof scope === "string")
    : [];
  const grantTypes = authServer?.grant_types_supported;
  const supportsRefreshToken =
    grantTypes === undefined || (Array.isArray(grantTypes) && grantTypes.includes("refresh_token"));
  // Request `offline_access` when the authorization server advertises it with refresh tokens so
  // providers such as Clerk (Context7) issue a refresh token instead of expiring after one hour.
  const scopes =
    supportsRefreshToken &&
    authScopes.includes("offline_access") &&
    !resourceScopes.includes("offline_access")
      ? [...resourceScopes, "offline_access"]
      : resourceScopes;
  const methods = authServer?.token_endpoint_auth_methods_supported;
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    // Like the token endpoint, wherever the issuer's verified metadata puts it: registration
    // sends no secret, and any secret it issues is the issuer's own.
    registrationEndpoint: endpoint(authServer?.registration_endpoint),
    scopes,
    // RFC 8414 §2: without the list, the server takes `client_secret_basic`.
    basicAuthOnly:
      methods === undefined ||
      (Array.isArray(methods) &&
        methods.includes("client_secret_basic") &&
        !methods.includes("client_secret_post")),
  };
}

export class McpClientOAuth extends Context.Service<
  McpClientOAuth,
  {
    /**
     * The page to approve on. When `loopbackListening` is true, an ephemeral local HTTP listener
     * on the redirect URI captures the callback automatically; callers may still pass a pasted URL.
     */
    readonly start: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<
      { readonly authorizationUrl: string; readonly loopbackListening?: boolean },
      McpClientOAuthError
    >;
    readonly complete: (
      server: ResolvedMcpServer,
      callbackUrl?: string,
    ) => Effect.Effect<void, McpClientOAuthError>;
    /**
     * `optionalSignIn`: works anonymously, but also offers OAuth sign-in; `noSignIn`: answers
     * without OAuth (or authenticated via configured headers); `unreachable`: nothing answered.
     * Undefined for a server with no address, which runs as a command.
     */
    readonly status: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<
      "signedIn" | "signedOut" | "optionalSignIn" | "noSignIn" | "unreachable" | undefined
    >;
    /** A fresh access token; undefined when Harpia holds no usable sign-in for the server's URL. */
    readonly accessToken: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<string | undefined>;
    readonly holdsToken: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Forgets Harpia's sign-in to the server, and any sign-in still waiting for its address. */
    readonly signOut: (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;
  }
>()("harpia/mcp/McpClientOAuth") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const pending = new Map<string, PendingSignIn>();
  const discovered = new Map<string, { readonly at: number; readonly value: Discovery | null }>();
  // Per server, so one slow sign-in server never holds another server's requests.
  const refreshLock = yield* KeyedLock.make<string>();
  /** Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved. */
  const unsaved = new Map<string, StoredToken>();
  /** Sign-outs per server, so a start that began before one never publishes its attempt. */
  const signOuts = new Map<string, number>();
  /**
   * The grant each background refresh waits on and the latest config to refresh it with. A read
   * that finds the grant unusable under newer settings removes it, so none goes out stale.
   */
  const backgroundGrants = new Map<
    string,
    { readonly server: ResolvedMcpServer; readonly expiresAt: number }
  >();
  const backgroundRefreshes = yield* FiberMap.make<string>();
  const pendingExpiries = yield* FiberMap.make<string>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const attempt of pending.values()) {
        attempt.loopback?.close();
      }
      pending.clear();
    }),
  );

  const retirePending = Effect.fn("McpClientOAuth.retirePending")(function* (
    key: string,
    expected?: PendingSignIn,
  ) {
    const current = pending.get(key);
    if (current === undefined) return;
    if (expected !== undefined && current !== expected) return;
    pending.delete(key);
    current.loopback?.close();
    yield* FiberMap.remove(pendingExpiries, key);
  });

  // Name and URL: two projects can give one name different servers, each with its own grant.
  const keyOf = (server: ResolvedMcpServer) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${urlOf(server) ?? ""}`),
      )
      .pipe(Effect.map((hex) => `mcp-client-oauth-${hex.slice(0, 32)}`));
  const urlOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? server.transport.url : undefined;
  const fail = (server: ResolvedMcpServer, detail: string) =>
    new McpClientOAuthError({ server: server.name, detail });
  const refuseTrust = (server: ResolvedMcpServer) =>
    new McpClientOAuthError({
      server: server.name,
      detail: `${server.name} sends its sign-in to a server it doesn't trust. Set its OAuth issuer and token endpoint to trust them.`,
      untrusted: true,
    });
  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));

  /** Status and a JSON object body; redirects are never followed, so a token can't leave. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record discovered and configured URLs.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
    );

  /**
   * A server may name its resource metadata only in the challenge to an unauthenticated request
   * (MCP authorization, RFC 9728 §5.1). Only an address on the server's own origin is followed.
   */
  const challengedMetadata = (resource: URL) =>
    http.execute(HttpClientRequest.get(resource.toString())).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map((response) => {
        const challenge = response.headers["www-authenticate"] ?? "";
        const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
        const url = named === undefined ? undefined : parseCredentialDestination(named);
        return response.status === 401 && url?.origin === resource.origin ? url : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) => (url === undefined ? Effect.undefined : metadata(url.toString()))),
    );

  const metadata = (url: string) =>
    send(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => (response.status === 200 ? response.body : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  /** RFC 9728 resource metadata, then RFC 8414 server metadata; null when it takes no OAuth. */
  const discover = Effect.fn("McpClientOAuth.discover")(function* (url: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = discovered.get(url);
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const resource = parseCredentialDestination(url);
    if (resource === undefined) return null;
    const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
    const protectedResource =
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource${resourcePath}`)) ??
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource`)) ??
      (yield* challengedMetadata(resource));
    // A resource document naming another resource describes some other server (RFC 9728 §3.3).
    const named = stringOf(protectedResource?.resource);
    if (named !== undefined && !sameIdentifier(named, url)) {
      discovered.set(url, { at: now, value: null });
      return null;
    }
    const servers = protectedResource?.authorization_servers;
    const issuerText =
      Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : resource.origin;
    const issuer = parseCredentialDestination(issuerText);
    if (issuer === undefined) return null;
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    const authServer =
      (yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)) ??
      (yield* metadata(`${issuer.origin}/.well-known/openid-configuration${issuerPath}`)) ??
      // OpenID Connect Discovery appends to an issuer's path instead.
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`));
    const value = discoveryFrom(issuer.toString(), protectedResource, authServer);
    discovered.set(url, { at: now, value });
    return value;
  });

  const readStored = Effect.fn("McpClientOAuth.readStored")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const held = unsaved.get(key);
    const stored =
      held !== undefined
        ? Option.some(held)
        : Option.flatMap(
            yield* store.get(key).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
            (value) => decodeStored(new TextDecoder().decode(value)),
          );
    return stored.pipe(
      Option.filter((token) => token.url === urlOf(server) && grantMatches(server, token)),
    );
  });
  const writeStored = Effect.fn("McpClientOAuth.writeStored")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const text = yield* encodeStored(token);
    yield* store.set(yield* keyOf(server), new TextEncoder().encode(text));
  });
  const forget = (server: ResolvedMcpServer) =>
    keyOf(server).pipe(
      Effect.tap((key) => Effect.sync(() => unsaved.delete(key))),
      Effect.flatMap(store.remove),
      Effect.ignore,
    );

  /** Only for a grant `readStored` matched to the current client. */
  const clientSecretOf = (server: ResolvedMcpServer, token: StoredToken) =>
    token.issuedClientSecret ??
    (token.configuredClient === true ? configuredSecret(server) : undefined);

  const tokenRequest = Effect.fn("McpClientOAuth.tokenRequest")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    form: Record<string, string>,
    client: { readonly id: string; readonly secret: string | undefined },
    basicAuthOnly: boolean,
  ) {
    const fields: Record<string, string> = { ...form, client_id: client.id };
    let request = HttpClientRequest.post(endpoint);
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        request = HttpClientRequest.basicAuth(
          request,
          encodeURIComponent(client.id),
          encodeURIComponent(client.secret),
        );
      } else {
        fields.client_secret = client.secret;
      }
    }
    const response = yield* send(HttpClientRequest.bodyUrlParams(request, fields)).pipe(
      Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    // The server's error code only: some descriptions echo the request.
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    return yield* new McpClientOAuthError({
      server: server.name,
      ...((response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code)
        ? { rejected: true }
        : {}),
      detail:
        code === "invalid_client"
          ? `${server.name} didn't accept the client. Check its client ID and secret.`
          : `${server.name} didn't accept the sign-in${code ? ` (${code})` : ""}. Start again.`,
    });
  });

  const register = Effect.fn("McpClientOAuth.register")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    redirectUri: string,
  ) {
    const body = yield* encodeRegistration({
      client_name: "Harpia",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }).pipe(Effect.orDie);
    const response = yield* send(
      HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyText(body, "application/json")),
    ).pipe(Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)));
    const clientId = stringOf(response.body?.client_id);
    if (clientId === undefined) {
      return yield* fail(server, `${server.name} didn't register Harpia as a client.`);
    }
    return { clientId, issuedClientSecret: stringOf(response.body?.client_secret) };
  });

  const start = Effect.fn("McpClientOAuth.start")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const signOutsAtStart = signOuts.get(key) ?? 0;
    const url = urlOf(server);
    if (url === undefined) {
      return yield* fail(server, `${server.name} runs locally; it has no sign-in.`);
    }
    const discovery = yield* discover(url);
    if (discovery === null) {
      return yield* fail(server, `${server.name} doesn't offer an OAuth sign-in.`);
    }
    if (!tokenEndpointTrusted(server, discovery.issuer, discovery.tokenEndpoint)) {
      return yield* refuseTrust(server);
    }
    const state = yield* randomText(16);
    const nonce = yield* randomText(16);
    const loopback = yield* startLoopbackListener(state, server.name, nonce);
    const port = loopback?.port ?? (yield* random.intBetween(20_000, 60_000));
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const registered =
      server.transport.type === "http" ? server.transport.oauth?.clientId : undefined;
    const finishStart = Effect.gen(function* () {
      let client: { readonly clientId: string; readonly issuedClientSecret: string | undefined };
      if (registered !== undefined) {
        if (!configuredIssuerAllowed(server, discovery.issuer)) return yield* refuseTrust(server);
        client = { clientId: registered, issuedClientSecret: undefined };
      } else if (discovery.registrationEndpoint !== undefined) {
        client = yield* register(server, discovery.registrationEndpoint, redirectUri);
      } else {
        return yield* fail(
          server,
          `${server.name} needs a client you register with it. Add its client ID (and secret) to the server.`,
        );
      }
      const verifier = yield* randomText(32);
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
      );
      const authorization = new URL(discovery.authorizationEndpoint);
      const params = authorization.searchParams;
      params.set("response_type", "code");
      params.set("client_id", client.clientId);
      params.set("redirect_uri", redirectUri);
      params.set("state", state);
      params.set("code_challenge", challenge);
      params.set("code_challenge_method", "S256");
      params.set("resource", url);
      if (discovery.scopes.length > 0) params.set("scope", discovery.scopes.join(" "));
      // Google issues a refresh token only when asked for offline access.
      if (authorization.hostname.endsWith("google.com")) {
        params.set("access_type", "offline");
        params.set("prompt", "consent");
      }
      const startedAt = yield* Clock.currentTimeMillis;
      // Checked and published with nothing in between, so a sign-out can't land between the two.
      if ((signOuts.get(key) ?? 0) !== signOutsAtStart) {
        return yield* fail(server, `Start the sign-in to ${server.name} again.`);
      }
      const previous = pending.get(key);
      const nextAttempt: PendingSignIn = {
        startedAt,
        configuredClient: registered !== undefined,
        state,
        verifier,
        redirectUri,
        clientId: client.clientId,
        issuedClientSecret: client.issuedClientSecret,
        discovery,
        url,
        loopback,
      };
      pending.set(key, nextAttempt);
      previous?.loopback?.close();
      if (loopback !== undefined) {
        yield* FiberMap.run(
          pendingExpiries,
          key,
          Effect.sleep(Duration.millis(PENDING_TTL_MS)).pipe(
            Effect.andThen(retirePending(key, nextAttempt)),
          ),
        );
      }
      return {
        authorizationUrl: authorization.toString(),
        loopbackListening: loopback !== undefined,
      };
    });
    return yield* finishStart.pipe(
      Effect.onError(() => Effect.sync(() => loopback?.close())),
      Effect.onInterrupt(() => Effect.sync(() => loopback?.close())),
    );
  });

  const complete = Effect.fn("McpClientOAuth.complete")(function* (
    server: ResolvedMcpServer,
    callbackUrl?: string,
  ) {
    const key = yield* keyOf(server);
    const attempt = pending.get(key);
    const isFreshAndMatching = (candidate: PendingSignIn | undefined, now: number) =>
      candidate !== undefined &&
      now - candidate.startedAt <= PENDING_TTL_MS &&
      candidate.url === urlOf(server) &&
      grantMatches(server, {
        configuredClient: candidate.configuredClient,
        clientId: candidate.clientId,
        issuer: candidate.discovery.issuer,
        tokenEndpoint: candidate.discovery.tokenEndpoint,
      });

    const initialNow = yield* Clock.currentTimeMillis;
    // The attempt must still be fresh, for the same URL, client and trusted issuer.
    if (!isFreshAndMatching(attempt, initialNow)) {
      if (attempt !== undefined) yield* retirePending(key, attempt);
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    const currentAttempt = attempt!;

    let loopbackCallback: LoopbackCallback | undefined;
    let resolvedCallbackUrl = callbackUrl;
    if (resolvedCallbackUrl === undefined) {
      if (currentAttempt.loopback === undefined) {
        return yield* fail(server, "Paste the address your browser went to after you approved.");
      }
      loopbackCallback = yield* Deferred.await(currentAttempt.loopback.received);
      resolvedCallbackUrl = loopbackCallback.callbackUrl;
    }

    const finalize = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (pending.get(key) !== currentAttempt || !isFreshAndMatching(currentAttempt, now)) {
        yield* retirePending(key, currentAttempt);
        return yield* fail(server, `Start the sign-in to ${server.name} again.`);
      }
      const callback = parsePasted(resolvedCallbackUrl);
      if (callback === undefined) {
        return yield* fail(
          server,
          "That isn't an address. Paste the whole address from your browser.",
        );
      }
      if (
        `${callback.origin}${callback.pathname}` !== currentAttempt.redirectUri ||
        callback.searchParams.get("state") !== currentAttempt.state
      ) {
        return yield* fail(
          server,
          "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
        );
      }
      const code = callback.searchParams.get("code");
      if (code === null) {
        return yield* fail(
          server,
          callback.searchParams.get("error") === "access_denied"
            ? `The sign-in to ${server.name} was declined.`
            : `${server.name} didn't finish the sign-in. Start again.`,
        );
      }
      const granted = yield* tokenRequest(
        server,
        currentAttempt.discovery.tokenEndpoint,
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: currentAttempt.redirectUri,
          code_verifier: currentAttempt.verifier,
          resource: currentAttempt.url,
        },
        {
          id: currentAttempt.clientId,
          secret:
            currentAttempt.issuedClientSecret ??
            (currentAttempt.configuredClient ? configuredSecret(server) : undefined),
        },
        currentAttempt.discovery.basicAuthOnly,
      );
      const grant: StoredToken = {
        ...granted,
        tokenEndpoint: currentAttempt.discovery.tokenEndpoint,
        clientId: currentAttempt.clientId,
        issuer: currentAttempt.discovery.issuer,
        ...(currentAttempt.configuredClient ? { configuredClient: true } : {}),
        ...(currentAttempt.discovery.basicAuthOnly ? { basicAuth: true } : {}),
        ...(currentAttempt.issuedClientSecret === undefined
          ? {}
          : { issuedClientSecret: currentAttempt.issuedClientSecret }),
        resource: currentAttempt.url,
        url: currentAttempt.url,
      };
      // Under the refresh lock: a refresh already running must not overwrite the new grant. The
      // attempt must still be the current one, or a sign-out or a newer sign-in came meanwhile.
      yield* refreshLock.withLock(
        key,
        Effect.gen(function* () {
          if (pending.get(key) !== currentAttempt) {
            return yield* fail(server, `Start the sign-in to ${server.name} again.`);
          }
          yield* writeStored(server, grant).pipe(
            Effect.mapError(() => fail(server, `Couldn't save the sign-in to ${server.name}.`)),
          );
          unsaved.delete(key);
          // A newer sign-in may have started while this one saved; leave its attempt alone.
          if (pending.get(key) === currentAttempt) pending.delete(key);
        }),
      );
      yield* FiberMap.remove(pendingExpiries, key);
      if (loopbackCallback !== undefined) {
        loopbackCallback.respond({ ok: true });
      } else {
        currentAttempt.loopback?.close();
      }
      yield* keepFresh(key, server, grant);
    });

    if (loopbackCallback === undefined) {
      return yield* finalize;
    }
    const received = loopbackCallback;
    return yield* finalize.pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          received.respond({ ok: false, detail: error.detail });
          yield* retirePending(key, currentAttempt);
        }),
      ),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          received.respond({
            ok: false,
            detail: "Sign-in was interrupted. Return to Harpia and try again.",
          });
        }).pipe(Effect.andThen(retirePending(key, currentAttempt))),
      ),
    );
  });

  /**
   * A token good for a few more minutes, refreshed when it isn't or when the upstream just
   * refused it; none once it can't be.
   */
  const freshToken = (
    server: ResolvedMcpServer,
    refused?: string,
  ): Effect.Effect<StoredToken | undefined> =>
    keyOf(server).pipe(
      Effect.flatMap((key) =>
        refreshLock
          .withLock(
            key,
            Effect.gen(function* () {
              const stored = yield* readStored(server);
              if (Option.isNone(stored)) return undefined;
              const token = stored.value;
              if (unsaved.has(key)) {
                yield* writeStored(server, token).pipe(
                  Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                  Effect.ignore,
                );
              }
              const now = yield* Clock.currentTimeMillis;
              const rejected = refused !== undefined && refused === token.accessToken;
              if (
                !rejected &&
                (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
              ) {
                return token;
              }
              if (token.refreshToken === undefined) {
                // A token that still works lasts until it expires; then the user signs in again.
                if (!rejected && token.expiresAt !== undefined && token.expiresAt > now)
                  return token;
                yield* forget(server);
                return undefined;
              }
              const refreshed = yield* tokenRequest(
                server,
                token.tokenEndpoint,
                {
                  grant_type: "refresh_token",
                  refresh_token: token.refreshToken,
                  resource: token.resource,
                },
                { id: token.clientId, secret: clientSecretOf(server, token) },
                token.basicAuth === true,
              ).pipe(Effect.result);
              if (refreshed._tag === "Failure") {
                // The request took time: the old token must still be good now, not when it began.
                const after = yield* Clock.currentTimeMillis;
                const usable =
                  !rejected && token.expiresAt !== undefined && token.expiresAt > after
                    ? token
                    : undefined;
                // Only a refused grant is forgotten; an outage keeps it for the next try.
                if (refreshed.failure.rejected === true && usable === undefined) {
                  yield* forget(server);
                }
                return usable;
              }
              // A refresh without `expires_in` leaves no expiry, not the old token's.
              const { expiresAt: _previous, ...kept } = token;
              const next: StoredToken = {
                ...kept,
                ...refreshed.success,
                refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
              };
              // The issuer may already have retired the old refresh token: until the new grant is
              // saved, it stays the one this process uses.
              yield* writeStored(server, next).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.catch(() =>
                  Effect.sync(() => unsaved.set(key, next)).pipe(
                    Effect.andThen(
                      Effect.logWarning("mcp-client-oauth.save-failed", { server: server.name }),
                    ),
                  ),
                ),
              );
              return next;
              // A caller that stops must not abandon a refresh between the issuer rotating the
              // grant and its save. Waiting for the lock stays interruptible, and each request
              // still ends at its own timeout.
            }).pipe(Effect.uninterruptible),
          )
          .pipe(Effect.tap((token) => keepFresh(key, server, token))),
      ),
    );

  /**
   * Refreshes a grant ahead of its expiry even while nothing calls the server, so a request
   * rarely waits on the issuer and an idle refresh token doesn't lapse. One per server, timed
   * to the newest grant; it ends when the grant can no longer be refreshed, and a sign-out stops it.
   */
  const keepFresh = (key: string, server: ResolvedMcpServer, token: StoredToken | undefined) =>
    Effect.suspend(() => {
      if (token?.refreshToken === undefined || token.expiresAt === undefined) {
        backgroundGrants.delete(key);
        return Effect.void;
      }
      const waitingOn = backgroundGrants.get(key)?.expiresAt;
      backgroundGrants.set(key, { server, expiresAt: token.expiresAt });
      if (waitingOn === token.expiresAt) return Effect.void;
      // Replaces the refresh timed to an older grant, even when this runs inside it.
      return FiberMap.run(backgroundRefreshes, key, refreshAhead(key, token.expiresAt)).pipe(
        Effect.asVoid,
      );
    });

  // Untraced: one span would last as long as the sign-in.
  const refreshAhead = Effect.fnUntraced(function* (key: string, expiresAt: number) {
    for (;;) {
      const due = expiresAt - REFRESH_MARGIN_MS - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Duration.millis(Math.max(due, BACKGROUND_RETRY_MS)));
      const grant = backgroundGrants.get(key);
      if (grant?.expiresAt !== expiresAt) return;
      // Only an unchanged grant (the issuer was unreachable) is retried here; a new one has
      // its own refresh, and a lapsed one has none.
      if ((yield* freshToken(grant.server))?.expiresAt !== expiresAt) return;
    }
  });

  /**
   * Whether anything answers at the server's address, whatever the status. HEAD, since a GET to
   * an MCP endpoint may open an event stream nobody reads; even a 405 is an answer.
   */
  const answers = (url: string) =>
    http.execute(HttpClientRequest.head(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  /**
   * Whether the server accepts an MCP `initialize` handshake with only its configured headers
   * (no OAuth token). Servers with optional OAuth (such as Context7) or a configured API-key
   * header answer 2xx with a JSON-RPC result and don't require signing in.
   */
  const acceptsWithoutOAuth = (server: ResolvedMcpServer, url: string) => {
    const headers: Record<string, string> = {
      ...(server.transport.type === "http"
        ? mcpServerVariableRecord(server.transport.headers)
        : {}),
      accept: "application/json, text/event-stream",
    };
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClientRequest.bodyText(MCP_INITIALIZE_PROBE_BODY, "application/json"),
    );
    return http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) => {
        const contentType = (response.headers["content-type"] ?? "").toLowerCase();
        if (
          response.status < 200 ||
          response.status >= 300 ||
          (!contentType.includes("application/json") && !contentType.includes("text/event-stream"))
        ) {
          return response.stream.pipe(
            Stream.take(0),
            Stream.runDrain,
            Effect.ignore,
            Effect.as(false),
          );
        }
        return Effect.suspend(() => {
          const decoder = new TextDecoder();
          let text = "";
          let bytes = 0;
          const hasResult = () => text.includes('"jsonrpc"') && text.includes('"result"');
          const hasError = () => text.includes('"jsonrpc"') && text.includes('"error"');
          return response.stream.pipe(
            Stream.takeWhile((chunk) => {
              bytes += chunk.byteLength;
              text += decoder.decode(chunk, { stream: true });
              return bytes <= MAX_INITIALIZE_PROBE_BYTES && !hasResult() && !hasError();
            }),
            Stream.runDrain,
            Effect.map(() => {
              text += decoder.decode();
              return hasResult();
            }),
          );
        });
      }),
      Effect.timeout(INITIALIZE_PROBE_TIMEOUT),
      Effect.orElseSucceed(() => false),
    );
  };

  const status = Effect.fn("McpClientOAuth.status")(function* (server: ResolvedMcpServer) {
    const url = urlOf(server);
    if (url === undefined) return undefined;
    if ((yield* freshToken(server)) !== undefined) return "signedIn" as const;
    if ((yield* discover(url)) !== null) {
      if (yield* acceptsWithoutOAuth(server, url)) {
        const hasHeaders = server.transport.type === "http" && server.transport.headers.length > 0;
        return hasHeaders ? ("noSignIn" as const) : ("optionalSignIn" as const);
      }
      return "signedOut" as const;
    }
    if (yield* answers(url)) return "noSignIn" as const;
    // Asked again next time, rather than reporting a server that's back as having no sign-in.
    discovered.delete(url);
    return "unreachable" as const;
  });

  /** A token a request can carry now; one the upstream just refused is refreshed first. */
  const accessToken = Effect.fn("McpClientOAuth.accessToken")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ) {
    return (yield* freshToken(server, refused))?.accessToken;
  });

  /** Whether Harpia holds a sign-in for this server at its current URL; reads only the store. */
  const holdsToken = Effect.fn("McpClientOAuth.holdsToken")(function* (server: ResolvedMcpServer) {
    const stored = yield* readStored(server);
    if (Option.isNone(stored)) return false;
    const { expiresAt, refreshToken } = stored.value;
    return (
      refreshToken !== undefined ||
      expiresAt === undefined ||
      expiresAt > (yield* Clock.currentTimeMillis)
    );
  });

  const signOut = Effect.fn("McpClientOAuth.signOut")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    backgroundGrants.delete(key);
    yield* FiberMap.remove(backgroundRefreshes, key);
    yield* FiberMap.remove(pendingExpiries, key);
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        signOuts.set(key, (signOuts.get(key) ?? 0) + 1);
        pending.get(key)?.loopback?.close();
        pending.delete(key);
        // Unlike a lapsed grant's cleanup, a sign-out the user asked for must not pretend.
        yield* store
          .remove(key)
          .pipe(Effect.mapError(() => fail(server, `Couldn't sign out of ${server.name}.`)));
        // Only now: if the removal failed, a rotated grant held here is still the current one.
        unsaved.delete(key);
      }),
    );
  });

  return McpClientOAuth.of({ start, complete, status, accessToken, holdsToken, signOut });
});

export const layer = Layer.effect(McpClientOAuth, make);
