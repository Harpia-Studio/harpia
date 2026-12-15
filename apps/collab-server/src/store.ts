// oxlint-disable effecttsgo/node-builtin-import -- Standalone zero-knowledge collab relay server using Node 26 built-in SQLite.
/* oxlint-disable effecttsgo/global-date -- Standalone non-Effect relay server uses native JS Date for SQLite timestamps. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export type CollabRole = "admin" | "member";

export interface CollabUserRecord {
  readonly userId: string;
  readonly displayName: string;
  readonly role: CollabRole;
  readonly keyId: string;
  readonly ed25519PublicKeyDer: string;
  readonly mlDsa65PublicKeyDer: string | null;
  readonly x25519PublicKeyDer: string;
  readonly mlKem768PublicKeyDer: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface CollabInviteRecord {
  readonly inviteId: string;
  readonly label: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly usedBy: string | null;
  readonly usedAt: string | null;
  readonly revokedAt: string | null;
}

export interface CollabThreadRecord {
  readonly threadId: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly encryptedMetaJson: string;
  readonly keyEnvelopeJson: string;
  readonly memberCount: number;
  readonly revisionCount: number;
  readonly openPinCount: number;
}

export interface CollabRevisionRecord {
  readonly revisionId: string;
  readonly threadId: string;
  readonly revisionNumber: number;
  readonly domain: "ui" | "db";
  readonly authorId: string;
  readonly createdAt: string;
  readonly encryptedPayloadJson: string;
}

export interface CollabMessageRecord {
  readonly messageId: string;
  readonly threadId: string;
  readonly authorId: string;
  readonly createdAt: string;
  readonly encryptedBodyJson: string;
}

export interface CollabPinRecord {
  readonly pinId: string;
  readonly threadId: string;
  readonly revisionId: string;
  readonly authorId: string;
  readonly status: "open" | "resolved";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly encryptedPinJson: string;
  readonly replies: ReadonlyArray<{
    readonly replyId: string;
    readonly authorId: string;
    readonly createdAt: string;
    readonly encryptedBodyJson: string;
  }>;
}

export interface CollabVerdictRecord {
  readonly verdictId: string;
  readonly threadId: string;
  readonly revisionId: string;
  readonly authorId: string;
  readonly updatedAt: string;
  readonly encryptedVerdictJson: string;
}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export class CollabSqliteStore {
  readonly db: NodeSqlite.DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new NodeSqlite.DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS server_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
        key_id TEXT NOT NULL,
        ed25519_pub TEXT NOT NULL,
        mldsa65_pub TEXT,
        x25519_pub TEXT NOT NULL,
        mlkem768_pub TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS invites (
        invite_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_by TEXT,
        used_at TEXT,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS auth_challenges (
        challenge_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL REFERENCES users(user_id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        encrypted_meta_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_members (
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        key_envelope_json TEXT NOT NULL,
        added_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS revisions (
        revision_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        revision_number INTEGER NOT NULL,
        domain TEXT NOT NULL CHECK(domain IN ('ui', 'db')),
        author_id TEXT NOT NULL REFERENCES users(user_id),
        created_at TEXT NOT NULL,
        encrypted_payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        author_id TEXT NOT NULL REFERENCES users(user_id),
        created_at TEXT NOT NULL,
        encrypted_body_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pins (
        pin_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        revision_id TEXT NOT NULL REFERENCES revisions(revision_id) ON DELETE CASCADE,
        author_id TEXT NOT NULL REFERENCES users(user_id),
        status TEXT NOT NULL CHECK(status IN ('open', 'resolved')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        encrypted_pin_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pin_replies (
        reply_id TEXT PRIMARY KEY,
        pin_id TEXT NOT NULL REFERENCES pins(pin_id) ON DELETE CASCADE,
        author_id TEXT NOT NULL REFERENCES users(user_id),
        created_at TEXT NOT NULL,
        encrypted_body_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS verdicts (
        verdict_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        revision_id TEXT NOT NULL REFERENCES revisions(revision_id) ON DELETE CASCADE,
        author_id TEXT NOT NULL REFERENCES users(user_id),
        updated_at TEXT NOT NULL,
        encrypted_verdict_json TEXT NOT NULL,
        UNIQUE(thread_id, revision_id, author_id)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  ensureBootstrapToken(
    explicitToken?: string,
    options?: { readonly forceRotateIfNoUsers?: boolean },
  ): {
    readonly token: string | null;
    readonly hasUsers: boolean;
  } {
    const countRow = this.db.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    if (countRow.c > 0) {
      return { token: null, hasUsers: true };
    }
    if (explicitToken && explicitToken.trim().length > 0) {
      const trimmed = explicitToken.trim();
      this.db
        .prepare(
          "INSERT INTO server_meta(key, value) VALUES('bootstrap_token_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(sha256Hex(trimmed));
      return { token: trimmed, hasUsers: false };
    }
    const existing = this.db
      .prepare("SELECT value FROM server_meta WHERE key = 'bootstrap_token_hash'")
      .get() as { value: string } | undefined;
    if (existing && !options?.forceRotateIfNoUsers) {
      return { token: null, hasUsers: false };
    }
    const generated = `hcb_${NodeCrypto.randomBytes(24).toString("base64url")}`;
    this.db
      .prepare(
        "INSERT INTO server_meta(key, value) VALUES('bootstrap_token_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(sha256Hex(generated));
    return { token: generated, hasUsers: false };
  }

  verifyBootstrapToken(token: string): boolean {
    const countRow = this.db.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    if (countRow.c > 0) return false;
    const row = this.db
      .prepare("SELECT value FROM server_meta WHERE key = 'bootstrap_token_hash'")
      .get() as { value: string } | undefined;
    if (!row) return false;
    const a = Buffer.from(row.value, "hex");
    const b = Buffer.from(sha256Hex(token.trim()), "hex");
    return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
  }

  createUser(input: {
    readonly displayName: string;
    readonly role: CollabRole;
    readonly keyId: string;
    readonly ed25519PublicKeyDer: string;
    readonly mlDsa65PublicKeyDer: string | null;
    readonly x25519PublicKeyDer: string;
    readonly mlKem768PublicKeyDer: string;
  }): CollabUserRecord {
    const userId = `usr_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO users(user_id, display_name, role, key_id, ed25519_pub, mldsa65_pub, x25519_pub, mlkem768_pub, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userId,
        input.displayName.trim(),
        input.role,
        input.keyId,
        input.ed25519PublicKeyDer,
        input.mlDsa65PublicKeyDer,
        input.x25519PublicKeyDer,
        input.mlKem768PublicKeyDer,
        createdAt,
      );
    if (input.role === "admin") {
      this.db.prepare("DELETE FROM server_meta WHERE key = 'bootstrap_token_hash'").run();
    }
    return {
      userId,
      displayName: input.displayName.trim(),
      role: input.role,
      keyId: input.keyId,
      ed25519PublicKeyDer: input.ed25519PublicKeyDer,
      mlDsa65PublicKeyDer: input.mlDsa65PublicKeyDer,
      x25519PublicKeyDer: input.x25519PublicKeyDer,
      mlKem768PublicKeyDer: input.mlKem768PublicKeyDer,
      createdAt,
      revokedAt: null,
    };
  }

  getUser(userId: string): CollabUserRecord | null {
    const row = this.db.prepare("SELECT * FROM users WHERE user_id = ?").get(userId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapUser(row) : null;
  }

  listUsers(): ReadonlyArray<CollabUserRecord> {
    const rows = this.db.prepare("SELECT * FROM users ORDER BY created_at ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapUser(r));
  }

  revokeUser(userId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE users SET revoked_at = ? WHERE user_id = ? AND role != 'admin'")
      .run(now, userId);
    if (Number(res.changes) > 0) {
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
      return true;
    }
    return false;
  }

  private mapUser(row: Record<string, unknown>): CollabUserRecord {
    return {
      userId: String(row.user_id),
      displayName: String(row.display_name),
      role: row.role === "admin" ? "admin" : "member",
      keyId: String(row.key_id),
      ed25519PublicKeyDer: String(row.ed25519_pub),
      mlDsa65PublicKeyDer: typeof row.mldsa65_pub === "string" ? row.mldsa65_pub : null,
      x25519PublicKeyDer: String(row.x25519_pub),
      mlKem768PublicKeyDer: String(row.mlkem768_pub),
      createdAt: String(row.created_at),
      revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
    };
  }

  createInvite(
    createdBy: string,
    label: string,
    ttlHours = 72,
  ): {
    readonly invite: CollabInviteRecord;
    readonly token: string;
  } {
    const inviteId = `inv_${NodeCrypto.randomBytes(6).toString("hex")}`;
    const token = `hci_${NodeCrypto.randomBytes(24).toString("base64url")}`;
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlHours * 3600_000).toISOString();
    this.db
      .prepare(
        `INSERT INTO invites(invite_id, token_hash, label, created_by, created_at, expires_at)
         VALUES(?, ?, ?, ?, ?, ?)`,
      )
      .run(inviteId, sha256Hex(token), label.trim() || "Teammate", createdBy, createdAt, expiresAt);
    return {
      invite: {
        inviteId,
        label: label.trim() || "Teammate",
        createdBy,
        createdAt,
        expiresAt,
        usedBy: null,
        usedAt: null,
        revokedAt: null,
      },
      token,
    };
  }

  consumeInvite(token: string, usedBy: string): boolean {
    const hash = sha256Hex(token.trim());
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE invites SET used_by = ?, used_at = ?
         WHERE token_hash = ? AND used_by IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      )
      .run(usedBy, now, hash, now);
    return Number(res.changes) > 0;
  }

  isInviteValid(token: string): boolean {
    const hash = sha256Hex(token.trim());
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT invite_id FROM invites
         WHERE token_hash = ? AND used_by IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(hash, now);
    return row !== undefined;
  }

  listInvites(): ReadonlyArray<CollabInviteRecord> {
    const rows = this.db
      .prepare("SELECT * FROM invites ORDER BY created_at DESC LIMIT 50")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      inviteId: String(r.invite_id),
      label: String(r.label),
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      usedBy: typeof r.used_by === "string" ? r.used_by : null,
      usedAt: typeof r.used_at === "string" ? r.used_at : null,
      revokedAt: typeof r.revoked_at === "string" ? r.revoked_at : null,
    }));
  }

  revokeInvite(inviteId: string): boolean {
    const res = this.db
      .prepare("UPDATE invites SET revoked_at = ? WHERE invite_id = ? AND used_by IS NULL")
      .run(new Date().toISOString(), inviteId);
    return Number(res.changes) > 0;
  }

  createChallenge(userId: string): { readonly challengeId: string; readonly nonce: string } {
    const challengeId = `chl_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const nonce = NodeCrypto.randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    this.db
      .prepare(
        "INSERT INTO auth_challenges(challenge_id, user_id, nonce, expires_at) VALUES(?, ?, ?, ?)",
      )
      .run(challengeId, userId, nonce, expiresAt);
    return { challengeId, nonce };
  }

  takeChallenge(challengeId: string): { readonly userId: string; readonly nonce: string } | null {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        "SELECT user_id, nonce FROM auth_challenges WHERE challenge_id = ? AND expires_at > ?",
      )
      .get(challengeId, now) as { user_id: string; nonce: string } | undefined;
    this.db.prepare("DELETE FROM auth_challenges WHERE challenge_id = ?").run(challengeId);
    if (!row) return null;
    return { userId: row.user_id, nonce: row.nonce };
  }

  createSession(userId: string): string {
    const token = `hcs_${NodeCrypto.randomBytes(32).toString("base64url")}`;
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
    this.db
      .prepare(
        "INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)",
      )
      .run(sha256Hex(token), userId, now, expiresAt);
    return token;
  }

  authenticateSession(token: string): CollabUserRecord | null {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT u.* FROM sessions s
         JOIN users u ON u.user_id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.revoked_at IS NULL`,
      )
      .get(sha256Hex(token), now) as Record<string, unknown> | undefined;
    return row ? this.mapUser(row) : null;
  }

  createThread(input: {
    readonly createdBy: string;
    readonly encryptedMetaJson: string;
    readonly memberKeyEnvelopes: ReadonlyArray<{
      readonly userId: string;
      readonly keyEnvelopeJson: string;
    }>;
  }): string {
    const threadId = `cthr_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "INSERT INTO threads(thread_id, created_by, created_at, updated_at, encrypted_meta_json) VALUES(?, ?, ?, ?, ?)",
        )
        .run(threadId, input.createdBy, now, now, input.encryptedMetaJson);
      const insertMember = this.db.prepare(
        "INSERT OR IGNORE INTO thread_members(thread_id, user_id, key_envelope_json, added_at) VALUES(?, ?, ?, ?)",
      );
      for (const member of input.memberKeyEnvelopes) {
        insertMember.run(threadId, member.userId, member.keyEnvelopeJson, now);
      }
      this.db.exec("COMMIT");
      return threadId;
    } catch (cause) {
      this.db.exec("ROLLBACK");
      throw cause;
    }
  }

  isThreadMember(threadId: string, userId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?")
      .get(threadId, userId);
    return row !== undefined;
  }

  listThreadMemberIds(threadId: string): ReadonlyArray<string> {
    const rows = this.db
      .prepare(
        `SELECT tm.user_id FROM thread_members tm
         JOIN users u ON u.user_id = tm.user_id
         WHERE tm.thread_id = ? AND u.revoked_at IS NULL`,
      )
      .all(threadId) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id);
  }

  addThreadMember(threadId: string, userId: string, keyEnvelopeJson: string): boolean {
    const target = this.db
      .prepare("SELECT 1 FROM users WHERE user_id = ? AND revoked_at IS NULL")
      .get(userId);
    if (!target) return false;
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        "INSERT OR IGNORE INTO thread_members(thread_id, user_id, key_envelope_json, added_at) VALUES(?, ?, ?, ?)",
      )
      .run(threadId, userId, keyEnvelopeJson, now);
    if (Number(res.changes) === 0) return false;
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(now, threadId);
    return true;
  }

  listThreadsForUser(userId: string): ReadonlyArray<CollabThreadRecord> {
    const rows = this.db
      .prepare(
        `SELECT
           t.thread_id,
           t.created_by,
           t.created_at,
           t.updated_at,
           t.encrypted_meta_json,
           tm.key_envelope_json,
           (SELECT COUNT(*) FROM thread_members m WHERE m.thread_id = t.thread_id) AS member_count,
           (SELECT COUNT(*) FROM revisions r WHERE r.thread_id = t.thread_id) AS revision_count,
           (SELECT COUNT(*) FROM pins p WHERE p.thread_id = t.thread_id AND p.status = 'open') AS open_pin_count
         FROM threads t
         JOIN thread_members tm ON tm.thread_id = t.thread_id AND tm.user_id = ?
         ORDER BY t.updated_at DESC`,
      )
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      threadId: String(r.thread_id),
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      encryptedMetaJson: String(r.encrypted_meta_json),
      keyEnvelopeJson: String(r.key_envelope_json),
      memberCount: Number(r.member_count ?? 0),
      revisionCount: Number(r.revision_count ?? 0),
      openPinCount: Number(r.open_pin_count ?? 0),
    }));
  }

  getThreadDetail(
    threadId: string,
    userId: string,
  ): {
    readonly thread: CollabThreadRecord;
    readonly members: ReadonlyArray<CollabUserRecord>;
    readonly revisions: ReadonlyArray<CollabRevisionRecord>;
    readonly messages: ReadonlyArray<CollabMessageRecord>;
    readonly pins: ReadonlyArray<CollabPinRecord>;
    readonly verdicts: ReadonlyArray<CollabVerdictRecord>;
  } | null {
    const threadRow = this.db
      .prepare(
        `SELECT
           t.thread_id, t.created_by, t.created_at, t.updated_at, t.encrypted_meta_json,
           tm.key_envelope_json,
           (SELECT COUNT(*) FROM thread_members m WHERE m.thread_id = t.thread_id) AS member_count,
           (SELECT COUNT(*) FROM revisions r WHERE r.thread_id = t.thread_id) AS revision_count,
           (SELECT COUNT(*) FROM pins p WHERE p.thread_id = t.thread_id AND p.status = 'open') AS open_pin_count
         FROM threads t
         JOIN thread_members tm ON tm.thread_id = t.thread_id AND tm.user_id = ?
         WHERE t.thread_id = ?`,
      )
      .get(userId, threadId) as Record<string, unknown> | undefined;
    if (!threadRow) return null;

    const memberRows = this.db
      .prepare(
        `SELECT u.* FROM thread_members tm
         JOIN users u ON u.user_id = tm.user_id
         WHERE tm.thread_id = ? ORDER BY tm.added_at ASC`,
      )
      .all(threadId) as Array<Record<string, unknown>>;

    const revRows = this.db
      .prepare("SELECT * FROM revisions WHERE thread_id = ? ORDER BY revision_number ASC")
      .all(threadId) as Array<Record<string, unknown>>;

    const msgRows = this.db
      .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC")
      .all(threadId) as Array<Record<string, unknown>>;

    const pinRows = this.db
      .prepare("SELECT * FROM pins WHERE thread_id = ? ORDER BY created_at ASC")
      .all(threadId) as Array<Record<string, unknown>>;

    const replyRows = this.db
      .prepare(
        `SELECT r.* FROM pin_replies r
         JOIN pins p ON p.pin_id = r.pin_id
         WHERE p.thread_id = ? ORDER BY r.created_at ASC`,
      )
      .all(threadId) as Array<Record<string, unknown>>;

    const repliesByPin = new Map<
      string,
      Array<{
        readonly replyId: string;
        readonly authorId: string;
        readonly createdAt: string;
        readonly encryptedBodyJson: string;
      }>
    >();
    for (const rr of replyRows) {
      const pid = String(rr.pin_id);
      const list = repliesByPin.get(pid) ?? [];
      list.push({
        replyId: String(rr.reply_id),
        authorId: String(rr.author_id),
        createdAt: String(rr.created_at),
        encryptedBodyJson: String(rr.encrypted_body_json),
      });
      repliesByPin.set(pid, list);
    }

    const verdictRows = this.db
      .prepare("SELECT * FROM verdicts WHERE thread_id = ? ORDER BY updated_at DESC")
      .all(threadId) as Array<Record<string, unknown>>;

    return {
      thread: {
        threadId: String(threadRow.thread_id),
        createdBy: String(threadRow.created_by),
        createdAt: String(threadRow.created_at),
        updatedAt: String(threadRow.updated_at),
        encryptedMetaJson: String(threadRow.encrypted_meta_json),
        keyEnvelopeJson: String(threadRow.key_envelope_json),
        memberCount: Number(threadRow.member_count ?? 0),
        revisionCount: Number(threadRow.revision_count ?? 0),
        openPinCount: Number(threadRow.open_pin_count ?? 0),
      },
      members: memberRows.map((r) => this.mapUser(r)),
      revisions: revRows.map((r) => ({
        revisionId: String(r.revision_id),
        threadId: String(r.thread_id),
        revisionNumber: Number(r.revision_number),
        domain: r.domain === "db" ? "db" : "ui",
        authorId: String(r.author_id),
        createdAt: String(r.created_at),
        encryptedPayloadJson: String(r.encrypted_payload_json),
      })),
      messages: msgRows.map((r) => ({
        messageId: String(r.message_id),
        threadId: String(r.thread_id),
        authorId: String(r.author_id),
        createdAt: String(r.created_at),
        encryptedBodyJson: String(r.encrypted_body_json),
      })),
      pins: pinRows.map((r) => ({
        pinId: String(r.pin_id),
        threadId: String(r.thread_id),
        revisionId: String(r.revision_id),
        authorId: String(r.author_id),
        status: r.status === "resolved" ? "resolved" : "open",
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        encryptedPinJson: String(r.encrypted_pin_json),
        replies: repliesByPin.get(String(r.pin_id)) ?? [],
      })),
      verdicts: verdictRows.map((r) => ({
        verdictId: String(r.verdict_id),
        threadId: String(r.thread_id),
        revisionId: String(r.revision_id),
        authorId: String(r.author_id),
        updatedAt: String(r.updated_at),
        encryptedVerdictJson: String(r.encrypted_verdict_json),
      })),
    };
  }

  addRevision(input: {
    readonly threadId: string;
    readonly domain: "ui" | "db";
    readonly authorId: string;
    readonly encryptedPayloadJson: string;
  }): CollabRevisionRecord {
    const revId = `crev_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const maxRow = this.db
      .prepare("SELECT COALESCE(MAX(revision_number), 0) as m FROM revisions WHERE thread_id = ?")
      .get(input.threadId) as { m: number };
    const revisionNumber = Number(maxRow.m) + 1;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO revisions(revision_id, thread_id, revision_number, domain, author_id, created_at, encrypted_payload_json)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revId,
        input.threadId,
        revisionNumber,
        input.domain,
        input.authorId,
        now,
        input.encryptedPayloadJson,
      );
    this.db
      .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
      .run(now, input.threadId);
    return {
      revisionId: revId,
      threadId: input.threadId,
      revisionNumber,
      domain: input.domain,
      authorId: input.authorId,
      createdAt: now,
      encryptedPayloadJson: input.encryptedPayloadJson,
    };
  }

  addMessage(input: {
    readonly threadId: string;
    readonly authorId: string;
    readonly encryptedBodyJson: string;
  }): CollabMessageRecord {
    const messageId = `cmsg_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO messages(message_id, thread_id, author_id, created_at, encrypted_body_json) VALUES(?, ?, ?, ?, ?)",
      )
      .run(messageId, input.threadId, input.authorId, now, input.encryptedBodyJson);
    this.db
      .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
      .run(now, input.threadId);
    return {
      messageId,
      threadId: input.threadId,
      authorId: input.authorId,
      createdAt: now,
      encryptedBodyJson: input.encryptedBodyJson,
    };
  }

  addPin(input: {
    readonly threadId: string;
    readonly revisionId: string;
    readonly authorId: string;
    readonly encryptedPinJson: string;
  }): CollabPinRecord | null {
    const revExists = this.db
      .prepare("SELECT 1 FROM revisions WHERE revision_id = ? AND thread_id = ?")
      .get(input.revisionId, input.threadId);
    if (!revExists) return null;
    const pinId = `cpin_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pins(pin_id, thread_id, revision_id, author_id, status, created_at, updated_at, encrypted_pin_json)
         VALUES(?, ?, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        pinId,
        input.threadId,
        input.revisionId,
        input.authorId,
        now,
        now,
        input.encryptedPinJson,
      );
    this.db
      .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
      .run(now, input.threadId);
    return {
      pinId,
      threadId: input.threadId,
      revisionId: input.revisionId,
      authorId: input.authorId,
      status: "open",
      createdAt: now,
      updatedAt: now,
      encryptedPinJson: input.encryptedPinJson,
      replies: [],
    };
  }

  addPinReply(input: {
    readonly threadId: string;
    readonly pinId: string;
    readonly authorId: string;
    readonly encryptedBodyJson: string;
  }): {
    readonly replyId: string;
    readonly authorId: string;
    readonly createdAt: string;
    readonly encryptedBodyJson: string;
  } | null {
    const pinExists = this.db
      .prepare("SELECT 1 FROM pins WHERE pin_id = ? AND thread_id = ?")
      .get(input.pinId, input.threadId);
    if (!pinExists) return null;
    const replyId = `crep_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO pin_replies(reply_id, pin_id, author_id, created_at, encrypted_body_json) VALUES(?, ?, ?, ?, ?)",
      )
      .run(replyId, input.pinId, input.authorId, now, input.encryptedBodyJson);
    this.db.prepare("UPDATE pins SET updated_at = ? WHERE pin_id = ?").run(now, input.pinId);
    this.db
      .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
      .run(now, input.threadId);
    return {
      replyId,
      authorId: input.authorId,
      createdAt: now,
      encryptedBodyJson: input.encryptedBodyJson,
    };
  }

  setPinStatus(threadId: string, pinId: string, status: "open" | "resolved"): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE pins SET status = ?, updated_at = ? WHERE pin_id = ? AND thread_id = ?")
      .run(status, now, pinId, threadId);
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(now, threadId);
    return Number(res.changes) > 0;
  }

  upsertVerdict(input: {
    readonly threadId: string;
    readonly revisionId: string;
    readonly authorId: string;
    readonly encryptedVerdictJson: string;
  }): CollabVerdictRecord | null {
    const revExists = this.db
      .prepare("SELECT 1 FROM revisions WHERE revision_id = ? AND thread_id = ?")
      .get(input.revisionId, input.threadId);
    if (!revExists) return null;
    const candidateId = `cvrd_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `INSERT INTO verdicts(verdict_id, thread_id, revision_id, author_id, updated_at, encrypted_verdict_json)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, revision_id, author_id)
         DO UPDATE SET updated_at = excluded.updated_at, encrypted_verdict_json = excluded.encrypted_verdict_json
         RETURNING verdict_id`,
      )
      .get(
        candidateId,
        input.threadId,
        input.revisionId,
        input.authorId,
        now,
        input.encryptedVerdictJson,
      ) as { verdict_id: string };
    const persistedId = row?.verdict_id ?? candidateId;
    this.db
      .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
      .run(now, input.threadId);
    return {
      verdictId: persistedId,
      threadId: input.threadId,
      revisionId: input.revisionId,
      authorId: input.authorId,
      updatedAt: now,
      encryptedVerdictJson: input.encryptedVerdictJson,
    };
  }
}
