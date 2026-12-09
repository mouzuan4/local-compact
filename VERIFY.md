# /compact 验证记录

日期：2026-12-09，Asia/Shanghai。主机 DSH 版本：0.2.2-rc.1；模块：local-compact@0.1.0。

## 安装与运行状态

已通过 DSH 插件管理器将本地 bundle 安装到当前 `web` profile。管理器报告：

```json
{
  "name": "local-compact",
  "version": "0.1.0",
  "source": "link:/path/to/local-compact",
  "installed": true,
  "enabled": true
}
```

运行条目 `include:local-compact` 的 `fiberPhase` 为 `active`；Host Config Inspect 已读取该条目的配置 schema，确认 `maxChars`、`messageChars`、`recentMessages` 配置存在。该插件构造器注册 `/compact`，注册冲突会导致启动失败。官方 `compaction-basic` 和 `command-compact` 由 bundle patch 停用。

这项运行检查证明插件已成功加载。手机界面中发送 `/compact` 的真实会话端到端检查尚未执行；当前真实对话历史保持原状，未用它做测试。

## 离线测试

工作区测试解析器读取 `/opt/dsh` 中已安装的 peer 包。测试不请求模型，不修改真实用户会话。

```bash
node --experimental-loader ./test/runtime-loader.mjs \
  --test test/summary.test.mjs test/integration.test.mjs
```

最终复测：**15 项通过，0 项失败，exit code 0**。

8 项规则摘录测试覆盖：确定性与总长度、近期请求优先、指令保留、指令预算不足、推理排除与附件引用、工具输出中段错误、引用 JSON 转义、Unicode 与参数范围。

7 项集成测试覆盖：

1. DSH 命令路由、检查点替换、原始日志保留、flush、零模型访问。
2. 空历史与参数处理。
3. 忙碌会话即时返回且上下文保持原状。
4. 最新工具调用与结果成对保留。
5. 取消后上下文保持原状且事务闭合。
6. 保存失败的准确报告。
7. 自动压力入口不访问模型。

集成测试使用真实 Cordis、SessionStore、CommandRuntime 和 BasicCompactionEngine 事务。tokenMeter 是基于 DSH 官方 `estimateMessage` 纯估算器的隔离适配；LLM 服务使用一旦访问即抛错的测试代理。

长历史样本结果：

```json
{
  "check": "offline_compact",
  "beforeTokens": 28456,
  "afterTokens": 1339,
  "originalEvents": 42,
  "llmAccesses": 0
}
```

这些数值是隔离测试样本的启发式估算，约减少 95% 的样本上下文；它们不代表真实会话固定压缩率、计费 token 或服务吞吐量。

## 已解决的测试问题

早期夹具缺少 surfaceOp，随后又误写为对象 append。核对当前 DSH 契约后统一修正为：

```js
{surfaceOp: 'append'}
```

完整复测已覆盖该修正，以及摘录长度边界和指令空白保留。早期的 10/15 结果已由最终 15/15 通过结果替代。

## 相关文件

- [集成测试](test/integration.test.mjs)
- [规则摘录测试](test/summary.test.mjs)
- [测试专用 peer 解析器](test/runtime-loader.mjs)
- [使用说明](README.md)
