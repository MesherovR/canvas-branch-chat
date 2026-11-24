/**
 * providers/openai-provider.ts — ИИ-провайдер, совместимый с OpenAI (Исправленная версия для LM Studio через requestUrl)
 *
 * Перенесено из api.ts. Реализует интерфейс ChatProvider.
 * Полностью обходит CORS и OPTIONS-запросы браузера с помощью ядра Obsidian.
 */

import { requestUrl } from 'obsidian';
import { ChatRequest, StreamCallback, ModelConfig, ChatProvider, StreamOptions } from '../types';

export class OpenAIProvider implements ChatProvider {
  private model: ModelConfig;
  private apiKey: string;
  private abortController: AbortController | null = null;

  constructor(model: ModelConfig, apiKey: string) {
    this.model = model;
    this.apiKey = apiKey;
  }

  /** Отправка запроса к нейросети (Переписано под requestUrl для обхода OPTIONS/CORS) */
  async streamChat(
    messages: ChatRequest['messages'],
    onToken?: StreamCallback,
    signal?: AbortSignal,
    options?: StreamOptions
  ): Promise<string> {

    // Защита от пустого контекста Canvas для LM Studio
    let finalMessages = [...(messages || [])];
    try {
      finalMessages = finalMessages.map(m => ({
        role: (m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user')) as any,
        content: String(m.content || '').trim()
      })).filter(m => m.content !== "");

      // Если плагин потерял карточку и массив пуст, принудительно забираем текст из UI холста
      if (finalMessages.length === 0) {
        let fallbackText = "Привет! Как дела?";
        const activeInput = document.querySelector(".canvas-branch-chat-modal input, .canvas-node-content-block") as HTMLInputElement | HTMLElement;
        if (activeInput) {
          fallbackText = 'value' in activeInput ? ((activeInput as HTMLInputElement).value || fallbackText) : (activeInput.textContent || fallbackText);
        }
        finalMessages.push({ role: 'user', content: fallbackText } as any);
      }
    } catch {
      finalMessages = [{ role: 'user', content: "Привет!" } as any];
    }

    const systemPrompt = this.model.systemPrompt;
    if (systemPrompt && !finalMessages.some(m => m.role === 'system')) {
      finalMessages.unshift({ role: 'system', content: systemPrompt } as any);
    }

    // Автоматическая сборка правильного эндпоинта чата
    let targetUrl = this.model.baseUrl || 'http://127.0.0.1:1234';
    if (!targetUrl.endsWith('/v1/chat/completions')) {
      targetUrl = targetUrl.replace(/\/v1\/?$/, '') + '/v1/chat/completions';
    }

    // Формируем JSON-тело для LM Studio (стриминг отключаем для requestUrl)
    const requestBody: Record<string, unknown> = {
      messages: finalMessages,
      model: this.model.model,
      stream: false,
      temperature: this.model.temperature ?? 0.7,
      max_tokens: options?.maxTokens ?? this.model.maxTokens ?? 4096,
    };

    // Микро-запросы (фильтр/экстракт): reasoning только мешает —
    // съедает лимит и зацикливается. Основные ответы не трогаем.
    if (options?.disableThinking) {
      requestBody.reasoning_effort = 'none';
      requestBody.chat_template_kwargs = { enable_thinking: false };
    }

    let fullText = '';

    try {
      // ИСПОЛЬЗУЕМ ВСТРОЕННЫЙ ИНСТРУМЕНТ ОБСИДИАНА (Игнорирует CORS и не шлет OPTIONS-запросы)
      const response = await requestUrl({
        url: targetUrl,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=utf-8',
          'Authorization': `Bearer ${this.apiKey || 'local'}`
        },
        body: JSON.stringify(requestBody),
        throw: false
      });

      if (response.status !== 200) {
        throw new Error(`API error: ${response.status} ${response.text.slice(0, 200)}`);
      }

      // Разбираем стандартную структуру ответа OpenAI/LM Studio
      const resJson = response.json as {
        choices?: Array<{ message?: { content?: string } }>;
      };

      fullText = resJson.choices?.[0]?.message?.content || '';

      if (fullText && onToken) {
        onToken(fullText); // Отдаем текст плагину, чтобы он нарисовал карточку на холсте
      }

    } catch (error: unknown) {
      throw error;
    }

    return fullText;
  }

  /** Заглушка отмены (для requestUrl неактуально, но нужно для интерфейса) */
  abort(): void {
    this.abortController?.abort();
  }

  /** Получение настроек модели */
  getModel(): ModelConfig {
    return this.model;
  }

  /** Тест соединения: превращает URL чата в URL списка моделей */
  async testConnection(): Promise<{ ok: boolean; models?: string[]; error?: string }> {
    try {
      let modelsUrl = this.model.baseUrl;
      if (modelsUrl.endsWith('/chat/completions')) {
        modelsUrl = modelsUrl.replace('/chat/completions', '/models');
      } else if (modelsUrl.endsWith('/v1/chat/completions')) {
        modelsUrl = modelsUrl.replace('/v1/chat/completions', '/v1/models');
      } else {
        modelsUrl = modelsUrl.replace(/\/v1\/?$/, '') + '/v1/models';
      }

      const response = await requestUrl({
        url: modelsUrl,
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${this.apiKey || 'local'}`,
        },
      });

      const data = response.json as { data?: Array<{ id: string }> };
      const models: string[] = data?.data?.map(m => m.id) || [];
      return { ok: true, models };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Ошибка соединения';
      return { ok: false, error: msg };
    }
  }
}

export function createOpenAIProvider(model: ModelConfig, apiKey: string): OpenAIProvider {
  return new OpenAIProvider(model, apiKey);
}
