import z from '@deepseek-ai/schemastery';
import {BasicCompactionEngine} from '@deepseek-ai/dsh-compaction-basic';
import {ManualCompactionError} from '@deepseek-ai/dsh-compaction';
import {resolveOptions, summarizeMessages} from './summary.js';

const EXPECTED = Object.freeze({
  busy: '当前对话仍在运行或整理中；请在本轮结束后输入 /compact。',
  cancelled: '本地整理已取消。',
  changed: '选中的历史已变化，本次整理未替换它；可在对话空闲时重新输入 /compact。',
  summary: '当前历史较短，或保留内容已接近摘录大小；本次未替换上下文。',
  commit: '整理提交未完整结束，部分历史状态可能已变更；请先检查会话与引擎日志。',
  persistence: '压缩已完成，但会话保存失败；请先检查引擎日志再继续。'
});

/** Only the deterministic summarize hook differs from the stock transaction. */
export default class LocalCompactionEngine extends BasicCompactionEngine {
  // The local backend deliberately does not inject or access the llm service.
  static inject = ['commands', 'tokenMeter', 'sessions'];
  static Config = z.object({
    maxChars: z.number().step(1).min(1024).max(64000),
    messageChars: z.number().step(1).min(128).max(16000),
    recentMessages: z.number().step(1).min(1).max(32)
  });

  constructor(ctx, config = {}) {
    // Disable every stock automatic/model-pressure listener before registration.
    super(ctx, {auto: false});
    this.localConfig = resolveOptions(config);
    const active = new Set();
    const handler = invocation => {
      const operation = this.executeLocalCommand(invocation);
      active.add(operation);
      const retire = () => active.delete(operation);
      operation.then(retire, retire);
      return operation;
    };
    ctx.effect(function* () {
      // Effects dispose in reverse order: unregister, then drain active commands.
      yield async () => { await Promise.allSettled(active); };
      yield ctx.commands.register({
        definitionId: 'local-compact/v1',
        name: 'compact',
        description: '本地压缩旧上下文，不调用 AI',
        handler
      });
    }, 'local-compact command lifecycle');
  }

  async compactIfNeeded(_agent, _trigger, signal) {
    signal.throwIfAborted();
    return null;
  }

  async compactPressure(_agent, _header, signal) {
    signal.throwIfAborted();
    return null;
  }

  async summarize(input, _agent, signal) {
    signal?.throwIfAborted();
    const text = summarizeMessages(input.messages, this.localConfig);
    signal?.throwIfAborted();
    return {
      summary: [{type: 'text', text}],
      provider: 'local',
      model: 'deterministic-extract-v1'
    };
  }

  regionDependencies() {
    return {
      meter: this.ctx.tokenMeter,
      summarize: (input, agent, signal) => this.summarize(input, agent, signal),
      // Keep third-party summary-error handlers out of this local-only command.
      recover: () => false
    };
  }

  async executeLocalCommand(invocation) {
    if (invocation.rawInput.trim()) return {kind: 'error', text: '用法：/compact（不带参数）。'};
    try {
      const before = this.ctx.tokenMeter.measure(invocation.agent.session).surfaceTokens;
      // Inherit idle admission, balanced tool-pair cuts, span validation,
      // append-only checkpoint replacement and sessions.flush from DSH.
      const result = await this.compactNow(invocation.agent, invocation.signal, invocation.commandId);
      if (result === null) return {kind: 'success', text: '目前没有可整理的旧上下文；未调用 AI。'};
      const after = this.ctx.tokenMeter.measure(invocation.agent.session).surfaceTokens;
      const saved = Math.max(0, before - after);
      const percentage = before > 0 ? Math.round(saved * 100 / before) : 0;
      return {
        kind: 'success',
        text: `本地压缩完成：整理 ${result.shadowedSeqs.length} 项，估算上下文 ${before} → ${after} tokens（减少 ${percentage}%）。AI 请求：0。原始日志已保留。`,
        sourceEventSeq: result.summarySeq
      };
    } catch (error) {
      if (invocation.signal.aborted) return {kind: 'error', text: '本地整理已取消。'};
      if (error instanceof ManualCompactionError && Object.hasOwn(EXPECTED, error.code)) {
        return {kind: error.code === 'summary' ? 'success' : 'error', text: EXPECTED[error.code]};
      }
      throw error;
    }
  }
}
