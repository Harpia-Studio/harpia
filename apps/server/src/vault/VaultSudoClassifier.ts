import type { VaultSudoCommandClass } from "@t3tools/contracts";

const ALWAYS_BLOCKED_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "su",
  "sudo",
  "sudoedit",
  "env",
  "chroot",
  "nsenter",
  "unshare",
  "passwd",
  "chpasswd",
  "visudo",
  "vipw",
  "usermod",
  "useradd",
  "userdel",
  "deluser",
  "dd",
  "fdisk",
  "parted",
  "gdisk",
  "wipefs",
  "shred",
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "init",
  "telinit",
]);

const PACKAGE_INSTALL_BINARIES = new Set([
  "apt",
  "apt-get",
  "dpkg",
  "dnf",
  "yum",
  "pacman",
  "zypper",
  "apk",
  "snap",
  "flatpak",
  "brew",
]);

const SERVICE_CONTROL_BINARIES = new Set(["systemctl", "service", "launchctl"]);

const READONLY_BINARIES = new Set([
  "ls",
  "stat",
  "ss",
  "lsof",
  "ps",
  "df",
  "du",
  "journalctl",
  "dmesg",
  "uname",
  "whoami",
  "id",
]);

function basename(command: string): string {
  const normalized = command.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

export interface SudoClassification {
  readonly commandClass: VaultSudoCommandClass;
  readonly blockedReason: string | null;
}

export function classifySudoCommand(
  command: string,
  args: ReadonlyArray<string>,
): SudoClassification {
  const bin = basename(command).toLowerCase();

  if (ALWAYS_BLOCKED_BINARIES.has(bin) || bin.startsWith("mkfs")) {
    return {
      commandClass: "destructive",
      blockedReason: `Command '${bin}' is blocked by Managed Sudo because it spawns an unrestricted root shell or performs irreversible system modification.`,
    };
  }

  if (bin === "rm") {
    const joined = args.join(" ");
    const hasRecursive = args.some((arg) => /^-[a-z]*[rR]/.test(arg) || arg === "--recursive");
    const touchesRoot = args.some(
      (arg) =>
        arg === "/" ||
        arg === "/*" ||
        arg === "--no-preserve-root" ||
        /^\/(etc|usr|bin|sbin|lib|boot|dev|proc|sys|var)\/?$/.test(arg),
    );
    if ((hasRecursive && touchesRoot) || joined.includes("--no-preserve-root")) {
      return {
        commandClass: "destructive",
        blockedReason: "Recursive removal of system root paths is blocked by Managed Sudo.",
      };
    }
  }

  if ((bin === "chmod" || bin === "chown") && args.some((arg) => arg === "/" || arg === "/*")) {
    return {
      commandClass: "destructive",
      blockedReason: `Modifying permissions recursively on '/' is blocked by Managed Sudo.`,
    };
  }

  if (SERVICE_CONTROL_BINARIES.has(bin)) {
    const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase();
    if (sub === "status" || sub === "is-active" || sub === "is-enabled" || sub === "list-units") {
      return { commandClass: "safe_readonly", blockedReason: null };
    }
    return { commandClass: "service_control", blockedReason: null };
  }

  if (bin === "ufw") {
    const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase();
    if (sub === "status") {
      return { commandClass: "safe_readonly", blockedReason: null };
    }
    return { commandClass: "system_modify", blockedReason: null };
  }

  if (READONLY_BINARIES.has(bin)) {
    return { commandClass: "safe_readonly", blockedReason: null };
  }

  if (PACKAGE_INSTALL_BINARIES.has(bin)) {
    return { commandClass: "package_install", blockedReason: null };
  }

  return { commandClass: "system_modify", blockedReason: null };
}
