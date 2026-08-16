/**
 * sidebar-view.ts — Боковая панель (Right Sidebar Panel) для Canvas Branch Chat
 */

import { ItemView, WorkspaceLeaf, Notice, Setting, DropdownComponent } from 'obsidian';
import type CanvasBranchChatPlugin from './main';
import type { CanvasRuntimeView, CanvasRuntimeNode } from './types';
import { t } from './locale';

export const VIEW_TYPE_CANVAS_CHAT_SIDEBAR = 'canvas-branch-chat-sidebar';

export class CanvasChatSidebarView extends ItemView {
  private plugin: CanvasBranchChatPlugin;
  private selectedModelId: string = '';
  private currentTargetNode: CanvasRuntimeNode | null = null;
  private targetPreviewEl!: HTMLElement;
  private promptInputEl!: HTMLTextAreaElement;
  private sendBtnEl!: HTMLButtonElement;
  private isSending: boolean = false;
  private pollInterval: number | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: CanvasBranchChatPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.selectedModelId = this.plugin.settings.getDefaultModel()?.id || '';
  }

  getViewType(): string {
    return VIEW_TYPE_CANVAS_CHAT_SIDEBAR;
  }

  getDisplayText(): string {
    return t('sidebar.title');
  }

  getIcon(): string {
    return 'bot';
  }

  async onOpen() {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass('canvas-branch-chat-sidebar-container');

    // 1. Заголовок и Выбор Модели
    const headerEl = container.createDiv({ cls: 'sidebar-header' });
    headerEl.createEl('h4', { text: '🔀 Canvas Branch Chat', cls: 'sidebar-title' });

    const models = this.plugin.settings.getModels();
    new Setting(container)
      .setName(t('sidebar.model'))
      .addDropdown((dropdown: DropdownComponent) => {
        for (const m of models) {
          dropdown.addOption(m.id, `${m.icon || '🤖'} ${m.alias || m.model || m.id}`);
        }
        dropdown.setValue(this.selectedModelId || (models[0]?.id || ''));
        dropdown.onChange((val) => {
          this.selectedModelId = val;
        });
      });

    // 2. Блок целевой карточки (Target Node Indicator)
    const targetSection = container.createDiv({ cls: 'sidebar-target-section' });
    targetSection.createEl('div', { text: t('sidebar.targetNode'), cls: 'sidebar-section-label' });
    this.targetPreviewEl = targetSection.createDiv({ cls: 'sidebar-target-preview' });

    // 3. Быстрые шаблоны (Quick Template Chips)
    const templatesEl = container.createDiv({ cls: 'sidebar-quick-templates' });
    const quickPrompts = [
      'Проанализировать с точки зрения...',
      'Подробнее о...',
      'Какие есть альтернативы?',
      'Обобщи ключевые тезисы',
    ];
    for (const q of quickPrompts) {
      const chip = templatesEl.createEl('button', { text: q, cls: 'sidebar-chip' });
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        this.insertPromptText(q);
      });
    }

    // 4. Текстовое поле ввода (Prompt Input)
    const inputWrapper = container.createDiv({ cls: 'sidebar-input-wrapper' });
    this.promptInputEl = inputWrapper.createEl('textarea', {
      cls: 'sidebar-prompt-textarea',
      placeholder: t('sidebar.inputPlaceholder'),
    });
    this.promptInputEl.rows = 4;

    this.promptInputEl.addEventListener('keydown', (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void this.handleSend();
      }
    });

    // 5. Кнопка отправки
    const btnRow = container.createDiv({ cls: 'sidebar-btn-row' });
    this.sendBtnEl = btnRow.createEl('button', {
      text: t('sidebar.send'),
      cls: 'sidebar-send-btn mod-cta',
    });
    this.sendBtnEl.addEventListener('click', () => {
      void this.handleSend();
    });

    // Периодическое отслеживание выделенного узла на Canvas
    this.updateTargetNode();
    this.pollInterval = window.setInterval(() => {
      this.updateTargetNode();
    }, 800);
  }

  async onClose() {
    if (this.pollInterval !== null) {
      window.clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  private insertPromptText(text: string) {
    if (!this.promptInputEl) return;
    const current = this.promptInputEl.value;
    if (current.includes('...')) {
      this.promptInputEl.value = current.replace('...', text);
    } else {
      this.promptInputEl.value = current ? `${current} ${text}` : text;
    }
    this.promptInputEl.focus();
  }

  /** Находит текущий активный Canvas и выделенный на нем узел */
  private updateTargetNode() {
    const activeCanvas = this.getActiveCanvasView();
    if (!activeCanvas) {
      this.currentTargetNode = null;
      if (this.targetPreviewEl) {
        this.targetPreviewEl.textContent = t('sidebar.noCanvasActive');
        this.targetPreviewEl.addClass('is-empty');
      }
      return;
    }

    const selectedNodes = this.plugin.canvasExtension.getSelectedNodes(activeCanvas);
    if (selectedNodes.length > 0) {
      this.currentTargetNode = selectedNodes[selectedNodes.length - 1];
    } else if (!this.currentTargetNode) {
      // Fallback: взять любой узел с Canvas если ничего не выбрано
      const internal = activeCanvas as unknown as { nodes?: Map<string, CanvasRuntimeNode> | Record<string, CanvasRuntimeNode> };
      const nodesMap = internal.nodes;
      if (nodesMap) {
        const all = nodesMap instanceof Map ? Array.from(nodesMap.values()) : Object.values(nodesMap);
        if (all.length > 0) {
          this.currentTargetNode = all[all.length - 1];
        }
      }
    }

    if (this.targetPreviewEl) {
      if (this.currentTargetNode) {
        const textSnippet = (this.currentTargetNode.text || '').trim().substring(0, 55);
        this.targetPreviewEl.textContent = t('sidebar.selectedTarget', {
          text: textSnippet ? `${textSnippet}...` : '(Пустая карточка)',
        });
        this.targetPreviewEl.removeClass('is-empty');
      } else {
        this.targetPreviewEl.textContent = t('sidebar.noTarget');
        this.targetPreviewEl.addClass('is-empty');
      }
    }
  }

  private getActiveCanvasView(): CanvasRuntimeView | null {
    const leaves = this.app.workspace.getLeavesOfType('canvas');
    if (leaves.length === 0) return null;

    // Сначала ищем активную вкладку
    const activeLeaf = this.app.workspace.getActiveViewOfType(ItemView);
    if (activeLeaf && activeLeaf.getViewType() === 'canvas') {
      return (activeLeaf as unknown as { canvas: CanvasRuntimeView }).canvas || (activeLeaf as unknown as CanvasRuntimeView);
    }

    // Иначе берём первый открытый Canvas
    const canvasView = leaves[0].view as unknown as { canvas: CanvasRuntimeView };
    return canvasView.canvas || (leaves[0].view as unknown as CanvasRuntimeView);
  }

  private async handleSend() {
    if (this.isSending) return;
    const promptText = (this.promptInputEl.value || '').trim();
    if (!promptText) {
      new Notice(t('notice.emptyContent'));
      return;
    }

    const activeCanvas = this.getActiveCanvasView();
    if (!activeCanvas) {
      new Notice(t('sidebar.noCanvasActive'));
      return;
    }

    if (!this.currentTargetNode) {
      new Notice(t('sidebar.noTarget'));
      return;
    }

    this.isSending = true;
    this.sendBtnEl.disabled = true;
    this.sendBtnEl.textContent = t('sidebar.sending');

    try {
      const newAnswerNode = await this.plugin.canvasExtension.sendPromptToNode(
        activeCanvas,
        this.currentTargetNode,
        promptText,
        this.selectedModelId,
      );

      if (newAnswerNode) {
        this.currentTargetNode = newAnswerNode;
        this.promptInputEl.value = '';
        this.updateTargetNode();
      }
    } catch (err) {
      new Notice(`❌ Ошибка: ${err}`);
    } finally {
      this.isSending = false;
      this.sendBtnEl.disabled = false;
      this.sendBtnEl.textContent = t('sidebar.send');
    }
  }
}
