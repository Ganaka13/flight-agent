// 极简 Telegram Bot API 客户端（fetch 长轮询，零依赖）
import { sleep } from './util.js';

export function createTelegram(token, { log = console.error } = {}) {
  const base = `https://api.telegram.org/bot${token}`;

  async function call(method, payload = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${base}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const json = await res.json();
        if (!json.ok) {
          const desc = json.description || '';
          // 429 限流：按 retry_after 等待后重试
          if (res.status === 429) {
            await sleep((json.parameters?.retry_after ?? 3) * 1000);
            continue;
          }
          // 消息太长/无法解析等，属于业务错误，不重试
          if (/too long|can't parse|chat not found|blocked/i.test(desc)) {
            log(`telegram ${method} 被拒：${res.status} ${desc}`);
            return json;
          }
          throw new Error(`${method}: ${res.status} ${desc}`);
        }
        return json;
      } catch (err) {
        if (attempt === 2) throw err;
        await sleep(1200 * (attempt + 1));
      }
    }
    return { ok: false };
  }

  return {
    call,

    async me() {
      const r = await call('getMe');
      return r.result;
    },

    async send(chatId, html, extra = {}) {
      const chunks = chunk(html, 3900);
      let last;
      for (const part of chunks) {
        last = await call('sendMessage', {
          chat_id: chatId,
          text: part,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...extra,
        });
      }
      return last;
    },

    async typing(chatId) {
      return call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    },

    /** 长轮询主循环 */
    async startPolling(onUpdate, { signal } = {}) {
      let offset = 0;
      log('telegram: polling started');
      while (!signal?.aborted) {
        try {
          const res = await fetch(`${base}/getUpdates`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ offset, timeout: 50, allowed_updates: ['message'] }),
            signal,
          });
          const json = await res.json();
          if (!json.ok) {
            if (json.error_code === 409) {
              log('telegram: 409 Conflict（另一个实例在轮询），10 秒后重试');
              await sleep(10000);
              continue;
            }
            throw new Error(json.description || 'getUpdates failed');
          }
          for (const update of json.result) {
            offset = update.update_id + 1;
            try {
              await onUpdate(update);
            } catch (err) {
              log(`telegram: update handler error: ${err.message}`);
            }
          }
        } catch (err) {
          if (signal?.aborted) break;
          log(`telegram: polling error: ${err.message}`);
          await sleep(3000);
        }
      }
      log('telegram: polling stopped');
    },
  };
}

function chunk(text, size) {
  if (text.length <= size) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) parts.push(rest);
  return parts;
}
