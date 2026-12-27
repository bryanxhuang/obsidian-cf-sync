/**
 * Strict vault path validation and normalization.
 *
 * Defends against:
 * - Path traversal (`..`, `.`)
 * - Leading/trailing slashes, backslashes, Windows drive prefixes (`C:`)
 * - Control characters / null bytes
 * - Case-insensitive `.obsidian` (or custom `configDir`) bypasses on macOS/Windows
 *   (e.g. `.OBSIDIAN/plugins/evil/main.js`)
 */

const TEXT_EXTENSIONS = new Set([
  "md",
  "markdown",
  "txt",
  "json",
  "canvas",
  "yaml",
  "yml",
  "csv",
  "tsv",
  "svg",
  "html",
  "htm",
  "xml",
  "css",
]);

export interface PathPolicyOptions {
  /** Obsidian's vault.configDir (usually ".obsidian"). */
  configDir?: string;
  /**
   * Optional allowlist of safe config subpaths (e.g. snippets/hotkeys) if the
   * user opts in. Executable plugin directories (`plugins/`) are ALWAYS blocked.
   */
  allowConfigSubpaths?: readonly string[];
}

/**
 * Validate a vault-relative path coming from remote decrypted metadata or local input.
 * Throws an Error if the path is unsafe or attempts to escape the vault or write to
 * protected configuration/plugin directories.
 */
export function validateSafeVaultPath(
  rawPath: string,
  options: PathPolicyOptions = {},
): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("Vault path must be a non-empty string");
  }

  // Canonicalize Unicode to NFC to avoid macOS/iOS NFD vs NFC duplicate paths.
  const inputPath = rawPath.normalize("NFC");

  // Reject ASCII control characters including NUL (\x00).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(inputPath)) {
    throw new Error("Vault path contains forbidden control characters");
  }

  // Reject backslashes (no Windows path separator smuggling).
  if (inputPath.includes("\\")) {
    throw new Error("Vault path must not contain backslashes");
  }

  // Reject absolute paths, URI schemes, or drive prefixes (e.g. C:, file:).
  if (inputPath.startsWith("/") || inputPath.endsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(inputPath)) {
    throw new Error(`Vault path must be relative without scheme or leading slash: ${inputPath}`);
  }

  const segments = inputPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`Vault path contains forbidden segment: ${rawPath}`);
    }
    // Reject trailing dots/spaces on segments (Windows normalization edge cases).
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      throw new Error(`Vault path segment has trailing dot or space: ${rawPath}`);
    }
  }

  const normalized = segments.join("/");
  const configDir = (options.configDir ?? ".obsidian").replace(/^\/+|\/+$/g, "");
  const lower = normalized.toLowerCase();
  const lowerConfig = configDir.toLowerCase();

  // Always block `.obsidian` (case-insensitive!) and any custom configDir unless
  // explicitly allowlisted — and NEVER allow `plugins/` (prevents RCE via synced JS).
  const isConfigRoot =
    lower === lowerConfig ||
    lower.startsWith(`${lowerConfig}/`) ||
    lower === ".obsidian" ||
    lower.startsWith(".obsidian/");

  if (isConfigRoot) {
    const subPath = lower.startsWith(`${lowerConfig}/`)
      ? lower.slice(lowerConfig.length + 1)
      : lower.startsWith(".obsidian/")
        ? lower.slice(".obsidian/".length)
        : "";

    if (subPath === "plugins" || subPath.startsWith("plugins/")) {
      throw new Error(`Blocked write to Obsidian plugins directory: ${rawPath}`);
    }

    const allowed = (options.allowConfigSubpaths ?? []).some((prefix) => {
      const p = prefix.toLowerCase().replace(/^\/+|\/+$/g, "");
      return subPath === p || subPath.startsWith(`${p}/`);
    });

    if (!allowed) {
      throw new Error(`Blocked access to vault configuration path: ${rawPath}`);
    }
  }

  return normalized;
}

export function isSafeVaultPath(
  rawPath: string,
  options: PathPolicyOptions = {},
): boolean {
  try {
    validateSafeVaultPath(rawPath, options);
    return true;
  } catch {
    return false;
  }
}

export function classifyFileKind(path: string): "text" | "binary" {
  const slash = path.lastIndexOf("/");
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "text";
  const ext = name.slice(dot + 1).toLowerCase();
  return TEXT_EXTENSIONS.has(ext) ? "text" : "binary";
}
