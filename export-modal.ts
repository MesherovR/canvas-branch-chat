/**
 * 导出配置弹窗 — 使用 Obsidian Setting API（与其他 Modal 保持一致）
 */

import { App, Modal, Notice, Setting, DropdownComponent } from 'obsidian';
import type { ExportConfig } from './export-types';
import { DEFAULT_CONFIG } from './export-types';
import { t } from './locale';

export class ExportConfigModal extends Modal {
  private config: ExportConfig;
  private onConfirm: (config: ExportConfig) => void;
  private nodeCount: number;
  private estimatedSize: string;

  constructor(
    app: App,
    nodeCount: number,
    onConfirm: (config: ExportConfig) => void
  ) {
    super(app);
    this.config = { ...DEFAULT_CONFIG };
    this.onConfirm = onConfirm;
    this.nodeCount = nodeCount;
    this.estimatedSize = this.calcEstimatedSize();
  }

  private calcEstimatedSize(): string {
    const baseSize = 35;
    const perNodeSize = 0.5;
    const total = baseSize + this.nodeCount * perNodeSize;
    if (total < 100) return `~${Math.round(total)} KB`;
    return `~${(total / 1000).toFixed(1)} MB`;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass('export-config-modal');
    contentEl.empty();

    // 标题
    new Setting(contentEl)
      .setName(t('exportHTML.title'))
      .setHeading();

    // 视图模式
    new Setting(contentEl)
      .setName(t('exportHTML.viewMode'))
      .setDesc(t('exportHTML.viewModeDesc'))
      .addDropdown((dropdown: DropdownComponent) => {
        dropdown
          .addOption('flow', t('exportHTML.flowView'))
          .addOption('tree', t('exportHTML.treeView'))
          .setValue(this.config.viewMode)
          .onChange(value => {
            this.config.viewMode = value as 'flow' | 'tree';
          });
      });

    // 主题
    new Setting(contentEl)
      .setName(t('exportHTML.theme'))
      .setDesc(t('exportHTML.themeDesc'))
      .addDropdown((dropdown: DropdownComponent) => {
        dropdown
          .addOption('auto', t('exportHTML.themeAuto'))
          .addOption('light', t('exportHTML.themeLight'))
          .addOption('dark', t('exportHTML.themeDark'))
          .setValue(this.config.theme)
          .onChange(value => {
            this.config.theme = value as 'light' | 'dark' | 'auto';
          });
      });

    // 分隔
    new Setting(contentEl).setName(t('exportHTML.features')).setHeading();

    // 节点展开/收起
    new Setting(contentEl)
      .setName(t('exportHTML.toggle'))
      .addToggle(toggle => {
        toggle
          .setValue(this.config.includeToggle)
          .onChange(value => {
            this.config.includeToggle = value;
          });
      });

    // 对话回放
    new Setting(contentEl)
      .setName(t('exportHTML.replay'))
      .addToggle(toggle => {
        toggle
          .setValue(this.config.includeReplay)
          .onChange(value => {
            this.config.includeReplay = value;
          });
      });

    // 搜索功能
    new Setting(contentEl)
      .setName(t('exportHTML.search'))
      .addToggle(toggle => {
        toggle
          .setValue(this.config.includeSearch)
          .onChange(value => {
            this.config.includeSearch = value;
          });
      });

    // 导出信息
    new Setting(contentEl).setName(t('exportHTML.info')).setHeading();

    new Setting(contentEl)
      .setName(t('exportHTML.nodeCount'))
      .setDesc(t('exportHTML.nodeCountDesc', { n: this.nodeCount }));

    new Setting(contentEl)
      .setName(t('exportHTML.estSize'))
      .setDesc(this.estimatedSize);

    new Setting(contentEl)
      .setName(t('exportHTML.markdown'))
      .setDesc(t('exportHTML.markdownDesc'));

    new Setting(contentEl)
      .setName(t('exportHTML.mobile'))
      .setDesc(t('exportHTML.mobileDesc'));

    // 按钮
    new Setting(contentEl)
      .addButton(btn => {
        btn
          .setButtonText(t('common.cancel'))
          .onClick(() => this.close());
        return btn;
      })
      .addButton(btn => {
        btn
          .setButtonText(t('exportHTML.exportBtn'))
          .setCta()
          .onClick(() => {
            this.onConfirm(this.config);
            this.close();
          });
        return btn;
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * 保存导出 HTML 到 Vault
 */
export async function saveExportFile(
  app: App,
  content: string,
  defaultName: string
): Promise<void> {
  try {
    const vault = app.vault;
    await vault.create(defaultName, content);
    new Notice(t('notice.exportedToVault', { path: defaultName }));
  } catch (error) {
    console.error('Export failed:', error);
    new Notice(t('notice.exportError', { error: (error as Error).message }));
  }
}