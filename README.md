# local-compact

给 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 用的确定性上下文压缩插件：发送 `/compact`，在**本地**按规则摘录较早的消息，复用 DSH 原生压缩事务替换上下文投影——**不请求 AI，不注册模型工具，不自动触发**。

同一份代码也用于 dsh go（DSH 的移动端移植版）。

- 目标引擎：DSH `0.2.2-rc.1`
- 退出码级别的验证记录：[VERIFY.md](VERIFY.md)
- 原始消息、附件与工具输出完整保留在会话日志中，被替换的只是后续请求使用的上下文投影

## 和官方压缩的区别

官方 `compaction-basic` 用模型写摘要。本插件把摘要这一步换成纯函数规则摘录（`lib/summary.js`，无 I/O、无模型调用），其余全部继承官方实现：空闲维护锁、工具配对边界、区间校验、append-only 检查点替换、`sessions.flush`、取消处理。

因为 `/compact` 命令名与官方 `command-compact` 冲突，本包通过 `cordis.patch.yml` 停用官方两项配置并装载本地条目：

```yaml
- id: compaction-basic
  disabled: true
- id: command-compact
  disabled: true
- insert:
    - id: local-compact
      name: local-compact
      config:
        maxChars: 12000
        messageChars: 1600
        recentMessages: 4
```

装载后该 patch 作用于所选 profile 的所有会话，官方自动压缩压力入口由本地实现接管并直接返回空转（`compactIfNeeded` / `compactPressure` 返回 `null`），不会偷偷调模型。

## 安装

从 GitHub：

```bash
dsh plugin --profile <profile> add github:<owner>/local-compact
```

从本地目录：

```bash
dsh plugin --profile <profile> add link:/path/to/local-compact
```

装好后在对话**空闲**时输入：

```text
/compact
```

命令由 DSH commands 服务在引擎侧接收，记录为 `command/run`、`command/done`，不作为聊天内容交给模型。

## 行为

- 把较旧的消息摘录为带角色和来源序号的 JSON 行；近期请求、初始目标、报错和待办优先。
- 摘录有损：长文本保留首尾与部分关键行（`error` / `失败` / `待办` / `下一步` 等命中行），重复内容去重；文件和图片只保留名称与附件 ID。
- 活跃 system 消息维持原状；选中范围内后续的 system/developer 文本完整保留，预算不足时本次不替换而是报错。
- 最后一个工具配对平衡的消息单元保留原文；`recentMessages` 是摘录优先级参数，不等于原文保留轮数。
- 若摘录比原文还大，本次不替换。
- 忙碌会话即时返回；取消后上下文保持原状，事务正常闭合。

## 配置

```yaml
maxChars: 12000        # 摘录字符上限，1024–64000
messageChars: 1600     # 单条可裁剪摘录上限，128–16000（tool 消息另限 600）
recentMessages: 4      # 近期消息优先摘录的数量，1–32
```

`maxChars` 只是上限：实际预算约为可提取原文字数的 25%，另有 1024 字符下限。字符数不等于 tokenizer 的真实 token 数，最终是否缩短由当前 DSH `tokenMeter` 再量一次。

## 包结构

- `package.json`：本地 bundle 声明与 peer 版本约束
- `cordis.patch.yml`：停用官方 AI 压缩后端与重复的 `/compact`，装载本地实现
- `lib/index.js`：命令注册、压缩服务、生命周期
- `lib/summary.js`：无 I/O 的规则摘录逻辑
- `locale/`、`icon.svg`：插件管理界面用的文案与图标
- `test/`：规则摘录单测 + 真实 Cordis/Session/Compaction 事务的集成测试

## 测试

规则摘录单测只依赖 Node，可直接跑：

```bash
node --test test/summary.test.mjs
```

集成测试需要宿主已安装的 DSH peer 包，测试用 loader 从宿主解析（`test/runtime-loader.mjs` 里的 `/opt/dsh` 改成你自己的 DSH 安装路径）：

```bash
node --experimental-loader ./test/runtime-loader.mjs \
  --test test/summary.test.mjs test/integration.test.mjs
```

集成测试里 LLM 服务是一个「一旦访问就抛错」的代理，所以测试通过即证明零模型访问。记录见 [VERIFY.md](VERIFY.md)。

## 已知限制

- 摘录是有损压缩，细节靠会话日志回溯，不靠摘录。
- 降低的是后续请求的上下文体积；中转站/供应商的硬配额、并发限制和服务端故障不会因此消失。
- 上述估算比例来自隔离测试样本，不代表真实会话的固定压缩率或计费 token。
- 真机界面上的端到端 `/compact` 会话检查尚未纳入自动化验证。

## License

GPL-3.0-or-later，全文见 [LICENSE](LICENSE)。

Copyright (C) 2026 mouzuan4
