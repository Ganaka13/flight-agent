// 极简 LLM 客户端：只支持 OpenAI 兼容的 /chat/completions
// 兼容 OpenAI、DeepSeek、Moonshot、Groq、OpenRouter、本地 Ollama(/v1)
import { shortId } from './util.js';

export function createLlm(cfg, { log = () => {} } = {}) {
  const enabled = Boolean(cfg?.enabled !== false && cfg?.apiKey && cfg?.baseUrl && cfg?.model);
  const base = (cfg?.baseUrl || '').replace(/\/$/, '');
  const timeoutMs = Number(cfg?.timeoutMs) || 8000;

  async function complete(messages, { maxTokens = 400, temperature = 0 } = {}) {
    if (!enabled) throw new Error('LLM 未配置');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({ model: cfg.model, messages, temperature, max_tokens: maxTokens }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`LLM ${res.status}: ${text.slice(0, 200)}`);
      const json = JSON.parse(text);
      const content = json.choices?.[0]?.message?.content || '';
      const usage = json.usage || null;
      if (usage) log(`[llm] tokens: prompt ${usage.prompt_tokens} + completion ${usage.completion_tokens}`);
      return content;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    enabled,
    model: cfg?.model || '',
    complete,
    /** 用于日志里区分每次调用 */
    tag: () => shortId(`${Date.now()}`),
  };
}
