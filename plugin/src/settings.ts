import { Notice, PluginSettingTab, SecretComponent, Setting, type App } from "obsidian";
import type CfSyncPlugin from "./main.ts";

export class CfSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: CfSyncPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Cloudflare Sync (E2EE)" });

    new Setting(containerEl)
      .setName("Worker URL")
      .setDesc("HTTPS URL of your deployed obsidian-cf-sync Cloudflare Worker.")
      .addText((text) =>
        text
          .setPlaceholder("https://obsidian-cf-sync.your-subdomain.workers.dev")
          .setValue(this.plugin.settings.workerUrl)
          .onChange(async (value) => {
            this.plugin.settings.workerUrl = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Vault ID")
      .setDesc("Opaque vault identifier shared across your devices (letters, numbers, -, _).")
      .addText((text) =>
        text
          .setPlaceholder("vault-main")
          .setValue(this.plugin.settings.vaultId)
          .onChange(async (value) => {
            this.plugin.settings.vaultId = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Worker auth token (Keychain)")
      .setDesc("Stored securely in Obsidian Keychain — never saved to data.json.")
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(this.plugin.settings.authTokenSecretId)
          .onChange(async (secretId) => {
            this.plugin.settings.authTokenSecretId = secretId ?? "";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("E2EE passphrase (Keychain)")
      .setDesc("Stored securely in Obsidian Keychain. Must match across all devices.")
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(this.plugin.settings.passphraseSecretId)
          .onChange(async (secretId) => {
            this.plugin.settings.passphraseSecretId = secretId ?? "";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Test & connect")
      .setDesc("Verify Worker connectivity, unlock E2EE keys, and start live sync.")
      .addButton((btn) =>
        btn
          .setButtonText("Connect & sync now")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("Connecting...");
            try {
              await this.plugin.restartSync();
              new Notice("Connected and synced successfully!");
            } catch (err) {
              new Notice(
                `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            } finally {
              btn.setDisabled(false);
              btn.setButtonText("Connect & sync now");
            }
          }),
      );

    containerEl.createEl("h3", { text: "Sync behavior & selective sync" });

    new Setting(containerEl)
      .setName("Real-time WebSocket push")
      .setDesc("Keep a lightweight hibernatable WebSocket open while Obsidian is active.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.liveWebSocket).onChange(async (value) => {
          this.plugin.settings.liveWebSocket = value;
          await this.plugin.saveSettings();
          void this.plugin.restartSync().catch(() => {});
        }),
      );

    new Setting(containerEl)
      .setName("Sync images")
      .setDesc("Sync PNG, JPG, GIF, WebP, SVG, and HEIC attachments.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncImages).onChange(async (value) => {
          this.plugin.settings.syncImages = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Sync PDFs and other binaries")
      .setDesc("Sync non-image binary attachments (PDF, audio, etc.).")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncPdfsAndOther).onChange(async (value) => {
          this.plugin.settings.syncPdfsAndOther = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Max file size (MB)")
      .setDesc("Skip files larger than this size (0 = up to 200 MB).")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.maxFileSizeMb)).onChange(async (value) => {
          const parsed = Number(value);
          if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 200) {
            this.plugin.settings.maxFileSizeMb = parsed;
            await this.plugin.saveSettings();
          }
        }),
      );

    new Setting(containerEl)
      .setName("Excluded folders")
      .setDesc("One vault-relative folder path per line to exclude from sync.")
      .addTextArea((area) =>
        area
          .setPlaceholder("Private/LocalOnly\nArchive/Large")
          .setValue(this.plugin.settings.excludedFolders.join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.excludedFolders = value
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          }),
      );
  }
}
