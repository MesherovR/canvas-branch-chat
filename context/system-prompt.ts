import { t } from '../locale';

/**
 * Собирает единый системный промпт для всех видов запросов.
 * Правила использования источников нужны всегда, а подробное резюме — только
 * при включённой настройке и если пользователь не задал собственный формат.
 */
export function buildSystemPrompt(basePrompt: string | undefined, summaryGuidance: boolean): string {
  return [
    basePrompt?.trim(),
    summaryGuidance ? t('context.summarySuffix').trim() : '',
    t('context.sourceGroundingSuffix').trim(),
  ].filter(Boolean).join('\n\n');
}
