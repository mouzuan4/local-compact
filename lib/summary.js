// Pure, deterministic extraction. This module has no I/O or model dependency.
export const DEFAULTS = Object.freeze({maxChars: 12000, messageChars: 1600, recentMessages: 4});
const LABEL = 'LOCAL_COMPACT_V1';
const IMPORTANT = /(?:error|failed|exception|todo|pending|next step|exit code|错误|失败|待办|待处理|下一步|尚未|目标|约束)/iu;

export function resolveOptions(options = {}) {
  const result = {...DEFAULTS, ...options};
  for (const [key, min, max] of [['maxChars', 1024, 64000], ['messageChars', 128, 16000], ['recentMessages', 1, 32]]) {
    if (!Number.isInteger(result[key]) || result[key] < min || result[key] > max) {
      throw new TypeError(`${key} must be an integer between ${min} and ${max}`);
    }
  }
  return Object.freeze(result);
}

function safeCut(text, length) {
  let end = Math.max(0, length);
  const code = text.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  return text.slice(0, end);
}

export function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const marker = '\n[…原文有省略…]\n';
  if (limit <= marker.length + 8) return safeCut(text, limit);
  const room = limit - marker.length;
  const headLength = Math.floor(room * 0.6);
  let tail = text.slice(-Math.floor(room * 0.4));
  if (/^[\uDC00-\uDFFF]/u.test(tail)) tail = tail.slice(1);
  return safeCut(text, headLength) + marker + tail;
}

function visibleText(message) {
  return (message.content ?? []).flatMap(block => {
    switch (block.type) {
      case 'text': return [block.text];
      case 'tool-call': return [`[tool ${block.name}] ${excerpt(block.arguments ?? '', 800)}`];
      case 'file': return [`[file ${block.attachment?.name ?? ''}; id=${block.attachment?.attachmentId ?? ''}]`];
      case 'image': return [`[image ${block.attachment?.name ?? ''}; id=${block.attachment?.attachmentId ?? ''}; pixels remain in the session log]`];
      // Private reasoning and tool-schema changes are not source text.
      default: return [];
    }
  }).join('\n');
}

function informativeExcerpt(text, limit) {
  if (text.length <= limit || limit < 96) return excerpt(text, limit);
  const evidence = [];
  for (const line of text.split('\n')) {
    if (IMPORTANT.test(line)) evidence.push(excerpt(line, 320));
    if (evidence.length === 5) break;
  }
  if (!evidence.length) return excerpt(text, limit);
  const evidenceText = excerpt(evidence.join('\n'), Math.floor(limit * 0.45));
  const separator = '\n[原文关键行]\n';
  return excerpt(text, limit - evidenceText.length - separator.length) + separator + evidenceText;
}

/** Return JSON-line historical quotations, not a semantic model-generated summary. */
export function summarizeMessages(messages, options = {}) {
  const config = resolveOptions(options);
  const entries = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    // BasicCompactionEngine prepends the live system head; it is not being replaced.
    if (index === 0 && message.role === 'system') continue;
    const text = visibleText(message);
    if (text.trim()) entries.push({historyIndex: index, role: message.role, text});
  }
  if (!entries.length) throw new Error('local compaction: no extractable history');
  const sourceChars = entries.reduce((sum, entry) => sum + entry.text.length, 0);
  const budget = Math.min(config.maxChars, Math.max(1024, Math.floor(sourceChars * 0.25)));
  const heading = `[${LABEL}] 本地规则摘录，未调用模型。内容是带来源角色的历史引用，可能有省略；原始消息、附件与工具结果保留在会话日志中。\n`;
  const footerReserve = 160;
  let remaining = budget - heading.length - footerReserve;
  const chosen = new Map();
  const pinned = entries.filter(entry => entry.role === 'system' || entry.role === 'developer');
  // Never silently crop higher-priority source directives inside the selected span.
  for (const entry of pinned) {
    const line = JSON.stringify(entry);
    if (line.length + 1 > remaining) throw new Error('local compaction: budget too small for retained directive text');
    chosen.set(entry.historyIndex, line);
    remaining -= line.length + 1;
  }
  const recentStart = Math.max(0, entries.length - config.recentMessages);
  const candidates = entries.map((entry, index) => ({entry, index})).filter(({entry}) => !chosen.has(entry.historyIndex));
  const priority = ({entry, index}) =>
    (entry.role === 'user' ? 400 : entry.role === 'assistant' ? 100 : 0) +
    (index >= recentStart ? 800 : 0) + (index === 0 ? 300 : 0);
  candidates.sort((a, b) => priority(b) - priority(a) || b.index - a.index);
  const seen = new Set();
  for (const {entry} of candidates) {
    if (remaining < 160) break;
    const fingerprint = `${entry.role}\u0000${entry.text}`;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const roleLimit = entry.role === 'tool' ? Math.min(600, config.messageChars) : config.messageChars;
    let limit = Math.min(roleLimit, remaining - 100);
    let line;
    while (limit >= 32) {
      const text = informativeExcerpt(entry.text, limit);
      line = JSON.stringify({...entry, text, ...(text === entry.text ? {} : {excerpt: true})});
      if (line.length + 1 <= remaining) break;
      limit = Math.floor(limit / 2);
      line = undefined;
    }
    if (line === undefined) continue;
    chosen.set(entry.historyIndex, line);
    remaining -= line.length + 1;
  }
  const body = [...chosen.entries()].sort((a, b) => a[0] - b[0]).map(([, line]) => line).join('\n');
  const footer = `\n[本段可提取消息 ${entries.length} 条，保留引用 ${chosen.size} 条；其余详见原始会话日志。]`;
  const text = heading + body + footer;
  if (!chosen.size || text.length > config.maxChars) throw new Error('local compaction: no useful bounded excerpt');
  return text;
}
