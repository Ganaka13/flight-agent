import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PROFILE } from './config.js';

const HISTORY_LIMIT = 40;

const empty = () => ({ chats: {}, profiles: {}, history: {}, meta: {} });

/** 旧版把整条降级链记成一个名字（a+b+c）且混入缓存命中，数字不可信，不再展示 */
const perSourceOnly = (calls) => Object.fromEntries(Object.entries(calls || {}).filter(([name]) => !name.includes('+')));

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.data = empty();
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...empty(), ...parsed };
      this.data.chats ||= {};
      this.data.profiles ||= {};
      this.data.history ||= {};
      this.data.meta ||= {};
    } catch {
      this.data = empty();
    }
    return this.data;
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  profile(chatId) {
    return { ...DEFAULT_PROFILE, ...(this.data.profiles[String(chatId)] || {}) };
  }

  setProfile(chatId, patch) {
    const key = String(chatId);
    // 保存改之前的快照，支持 /undo 回退
    this.data.meta.prevProfiles ||= {};
    this.data.meta.prevProfiles[key] = this.profile(key);
    this.data.profiles[key] = { ...(this.data.profiles[key] || {}), ...patch };
    this.save();
    return this.profile(key);
  }

  subscribe(chatId, info = {}) {
    const key = String(chatId);
    this.data.chats[key] = { ...(this.data.chats[key] || {}), ...info, subscribed: true };
    this.save();
  }

  unsubscribe(chatId) {
    const key = String(chatId);
    if (this.data.chats[key]) {
      this.data.chats[key].subscribed = false;
      this.save();
    }
  }

  isSubscribed(chatId) {
    return Boolean(this.data.chats[String(chatId)]?.subscribed);
  }

  setChatFlag(chatId, key, value) {
    const k = String(chatId);
    this.data.chats[k] ||= {};
    this.data.chats[k][key] = value;
    this.save();
    return this.data.chats[k];
  }

  /** 记录已推送过的折扣条目，避免重复推（最多存 800 条） */
  markDealsSeen(keys) {
    const seen = (this.data.meta.dealsSeen ||= {});
    const now = new Date().toISOString();
    for (const k of keys) seen[k] = now;
    const entries = Object.entries(seen);
    if (entries.length > 800) {
      entries.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      for (const [k] of entries.slice(0, entries.length - 800)) delete seen[k];
    }
    this.save();
  }

  dealsSeen() {
    return this.data.meta.dealsSeen || {};
  }

  subscribers() {
    return Object.entries(this.data.chats)
      .filter(([, v]) => v.subscribed)
      .map(([chatId, v]) => ({ chatId, ...v }));
  }

  /** 记录报价，返回每个 key 相对上次的价格差（负数为降价） */
  recordQuotes(records) {
    const out = {};
    const now = new Date().toISOString();
    for (const { key, price } of records) {
      const list = this.data.history[key] || [];
      const prev = list.length ? list[list.length - 1].price : null;
      out[key] = prev == null ? null : Math.round((price - prev) * 100) / 100;
      list.push({ at: now, price });
      this.data.history[key] = list.slice(-HISTORY_LIMIT);
    }
    this.save();
    return out;
  }

  lastQuote(key) {
    const list = this.data.history[key] || [];
    return list.length ? list[list.length - 1].price : null;
  }

  /** 记录一次数据源调用（用于 /status 显示配额用量） */
  bumpApiCall(providerName) {
    const today = new Date().toISOString().slice(0, 10);
    const calls = (this.data.meta.apiCalls ||= {});
    calls[today] ||= {};
    calls[today][providerName] = (calls[today][providerName] || 0) + 1;
    // 至少留够一整个月，否则「本月」只统计得到最近几天
    const keys = Object.keys(calls).sort();
    while (keys.length > 62) delete calls[keys.shift()];
    this.save();
    return calls[today][providerName];
  }

  todayApiCalls() {
    const today = new Date().toISOString().slice(0, 10);
    return perSourceOnly((this.data.meta.apiCalls || {})[today]);
  }

  monthApiCalls() {
    const month = new Date().toISOString().slice(0, 7);
    const out = {};
    for (const [date, perProvider] of Object.entries(this.data.meta.apiCalls || {})) {
      if (!date.startsWith(month)) continue;
      for (const [name, n] of Object.entries(perSourceOnly(perProvider))) out[name] = (out[name] || 0) + n;
    }
    return out;
  }

  markDigest(dateStr) {
    this.data.meta.lastDigestDate = dateStr;
    this.data.meta.lastDigestAt = new Date().toISOString();
    this.save();
  }
}
