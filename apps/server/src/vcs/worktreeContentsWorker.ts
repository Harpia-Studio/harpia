// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that, and everything moves back. Only a folder that is gone is deleted.
 */
export function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const moveTree = (from: string, to: string) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (entry.isDirectory()) moveTree(source, target);
      else fs.renameSync(source, target);
    }
    if (created) fs.chmodSync(to, mode);
    fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside);
  } catch (cause) {
    try {
      moveTree(aside, worktreePath);
    } catch (restoreCause) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
      throw new Error(`could not put back the files moved to '${aside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    throw cause;
  }
  // Clear read-only attributes (e.g., Git pack/object files on Windows) so rmSync can unlink them.
  const makeWritable = (target: string) => {
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        fs.chmodSync(target, stat.mode | 0o700);
        for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
          makeWritable(NodePath.join(target, entry.name));
        }
      } else {
        fs.chmodSync(target, stat.mode | 0o200);
      }
    } catch {
      // Best-effort; fs.rmSync below will handle remaining cleanup.
    }
  };
  try {
    // oxlint-disable-next-line harpia/no-global-process-runtime -- isolated CLI worker; no Effect runtime is loaded here
    if (process.platform === "win32") makeWritable(aside);
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EPERM" || code === "EACCES") {
      makeWritable(aside);
      try {
        fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // worktreePath is already gone; leave aside cleanup best-effort so Git still prunes metadata.
      }
    }
  }
}
