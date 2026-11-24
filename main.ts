/**
 * main.ts — Obsidian Canvas Branch Chat 插件入口
 *
 * 基于 fork: HinxCorporation/obsidian-canvas-ai (MIT)
 */

import { Plugin, Notice } from 'obsidian';
import SettingsManager from './settings';
import CanvasBranchExtension from './canvas-extension';
import { SkillScanner } from './skill-scanner';
import { t } from './locale';
import { CanvasChatSidebarView, VIEW_TYPE_CANVAS_CHAT_SIDEBAR } from './sidebar-view';

export default class CanvasBranchChatPlugin extends Plugin {
  settings: SettingsManager;
  canvasExtension: CanvasBranchExtension;
  skillScanner: SkillScanner;

  async onload() {
    console.log('[BranchChat] v0.4.6 context-budget build loaded');
    // 1. 加载设置
    this.settings = new SettingsManager(this);
    await this.settings.loadSettings();
    this.settings.addSettingsTab();

    // 2. 初始化 Skills 扫描器
    this.skillScanner = new SkillScanner(this.app.vault);
    this.skillScanner.scan().catch(() => {});

    // 3. 注册 Canvas 分支对话扩展
    this.canvasExtension = new CanvasBranchExtension(this);

    // 4. 注册 Sidebar 侧边栏 View
    this.registerView(
      VIEW_TYPE_CANVAS_CHAT_SIDEBAR,
      (leaf) => new CanvasChatSidebarView(leaf, this)
    );

    // 5. 注册左侧 Ribbon 图标（用于一键打开右侧 Chat 侧边栏）
    this.addRibbonIcon('bot', t('sidebar.title'), () => {
      void this.activateSidebarView();
    });

    // 6. 注册侧边栏 Command
    this.addCommand({
      id: 'open-canvas-chat-sidebar',
      name: t('sidebar.openCommand'),
      callback: () => {
        void this.activateSidebarView();
      },
    });

    // 7. 注册导出命令
    this.addCommand({
      id: 'export-canvas-conversation',
      name: t('command.exportName'),
      callback: () => {
        new Notice(t('notice.useMenu'));
      },
    });
  }

  /** Активация и открытие боковой панели справа */
  async activateSidebarView() {
    const { workspace } = this.app;

    let leaf = workspace.getLeavesOfType(VIEW_TYPE_CANVAS_CHAT_SIDEBAR)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        leaf = rightLeaf;
        await leaf.setViewState({
          type: VIEW_TYPE_CANVAS_CHAT_SIDEBAR,
          active: true,
        });
      }
    }

    if (leaf) {
      workspace.revealLeaf(leaf);
    }
  }
}
