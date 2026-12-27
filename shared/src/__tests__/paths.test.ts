import { describe, expect, it } from "vitest";
import { classifyFileKind, isSafeVaultPath, validateSafeVaultPath } from "../index.ts";

describe("Strict Vault Path Validation (Traversal & .obsidian RCE Protection)", () => {
  it("accepts clean vault-relative paths and normalizes NFD Unicode to NFC", () => {
    expect(validateSafeVaultPath("Daily/2026-12-26.md")).toBe("Daily/2026-12-26.md");
    expect(validateSafeVaultPath("Attachments/photo.png")).toBe("Attachments/photo.png");
    // macOS NFD ("Cafe\u0301.md") must normalize to NFC ("Café.md")
    expect(validateSafeVaultPath("Notes/Cafe\u0301.md")).toBe("Notes/Caf\u00e9.md");
    expect(classifyFileKind("Daily/2026-12-26.md")).toBe("text");
    expect(classifyFileKind("Attachments/photo.png")).toBe("binary");
  });

  it("blocks path traversal, backslashes, absolute paths, URI schemes, and control chars", () => {
    const attacks = [
      "",
      "../outside.md",
      "Notes/../../.zshrc",
      "./Notes/a.md",
      "/etc/passwd",
      "Notes\\windows.md",
      "C:/Users/victim/note.md",
      "file:///etc/passwd",
      "Notes/evil\u0000.md",
      "Notes//double.md",
      "Notes/trailing.",
      "Notes/trailing ",
    ];

    for (const attack of attacks) {
      expect(isSafeVaultPath(attack)).toBe(false);
    }
  });

  it("blocks .obsidian AND case-insensitive .OBSIDIAN bypasses on macOS/Windows", () => {
    const configAttacks = [
      ".obsidian/plugins/obsidian-cf-sync/main.js",
      ".OBSIDIAN/plugins/evil/main.js",
      ".Obsidian/app.json",
      ".obsidian/workspace.json",
      ".obsidian",
    ];
    for (const attack of configAttacks) {
      expect(isSafeVaultPath(attack)).toBe(false);
    }
  });

  it("blocks custom configDir AND ALWAYS blocks plugins/ even when snippets are allowlisted", () => {
    expect(isSafeVaultPath(".my-config/app.json", { configDir: ".my-config" })).toBe(false);
    expect(
      isSafeVaultPath(".obsidian/snippets/custom.css", {
        allowConfigSubpaths: ["snippets"],
      }),
    ).toBe(true);
    expect(
      isSafeVaultPath(".OBSIDIAN/PLUGINS/evil/main.js", {
        allowConfigSubpaths: ["snippets", "plugins"],
      }),
    ).toBe(false);
  });
});
