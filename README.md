# dsh-auto-compact

给 DSH（DeepSeek Harness）增加自动上下文压缩：会话空闲且上下文超过 200000 token 时，自动触发一次 `/compact` 压缩该会话的上下文。

仅支持 DSH `0.2.x`。

读者：安装并使用插件的 DSH 用户。

## 功能

插件只在同时满足两个条件时触发压缩：

1. 会话进入空闲状态（当前回合已结束，没有进行中的任务）。
2. 该会话的上下文长度超过阈值（默认 200000 token）。

两个条件缺一不可。会话运行中或流式输出期间不会触发，也不会中断当前回合；上下文不超过阈值时不会触发。

单次越过阈值只触发一次。上下文回落到阈值以下并再次超过阈值后才会重新触发。

触发后插件调用 DSH 内置的 `/compact` 命令压缩该会话的上下文，只保留摘要继续后续工作。压缩失败时插件不向宿主抛错、不中断会话；因会话忙碌或已有压缩任务冲突而失败时，会在下次空闲时重试，其余错误消耗本次越阈机会。

其余时间插件不介入会话内容，不注入提示，不修改配置，不产生额外网络请求。

## 阈值为什么是 200K

默认阈值是 `200000` token（200K），定义在 `cordis.patch.yml` 的 `thresholdTokens` 中。该默认值与触发策略参考了开源项目 [opencode-auto-compact](https://github.com/xxmawhu/opencode-auto-compact) 的实测与成本分析：

- 成本：1.0M 上下文的单任务（981 次请求）在 200K 阈值下约 $1.40，不压缩约 $7.39，节省约 81.0%。
- 窗口：200K 是实测首请求中位上下文 26,876 token 的 7.4 倍，是压缩后中位上下文 56,910 token 的 3.5 倍。
- 时点：该实测中宿主原生压缩中位约 169,407 token，200K 高于该点，通常由宿主先压缩。

代价是长上下文：阈值越高，每次正常请求携带的上下文越长，每请求成本随之上升。

与 `opencode-auto-compact` 的固定阈值不同，DSH 允许在 profile 中覆盖 `thresholdTokens`，见下方「配置」。调低阈值可进一步降低长任务成本，但压缩次数会增加；调高阈值则相反。

## 成本分析

阈值决定长任务的 API 成本。基于真实使用记录（135 个会话库、119 个任务、13,055 次请求、12,820 对相邻请求增量，另有 184 个 ai 用户项目的运行日志）与 DeepSeek Flash 官方定价的测算见 opencode-auto-compact 的[成本分析](https://github.com/xxmawhu/opencode-auto-compact/blob/main/docs/cost-analysis.md)。

要点：达到 1.0M 上下文的长任务（981 次请求）不压缩约 $7.39，阈值 200K 压缩到 57K 约 $1.40，节省 81.0%。100K 更便宜，但压缩次数升到 21 次，且优势依赖压缩输入命中缓存。统计只读 token 计数与时间戳，不含会话内容。

## 安装

插件发布到 npm：`@mashinwhu/dsh-auto-compact`。

```sh
dsh plugin --profile <profile> add @mashinwhu/dsh-auto-compact
```

该命令把插件加入对应 profile 的依赖和 bundle 列表，由插件自带的 patch 层加入插件行。安装后启动对应 profile：

```sh
dsh --profile <profile>
```

需要固定版本时写 `@mashinwhu/dsh-auto-compact@<版本>`，例如 `@mashinwhu/dsh-auto-compact@0.1.1`。

npm 上未加 scope 的同名包 `dsh-auto-compact` 是另一个项目，不是本仓库的发布产物。

## 更新与卸载

```sh
dsh plugin --profile <profile> add @mashinwhu/dsh-auto-compact@latest
```

```sh
dsh plugin --profile <profile> remove @mashinwhu/dsh-auto-compact
```

更新和卸载后都需要重启对应 profile。

## 配置

默认配置随插件提供：

```yaml
- insert:
    - id: auto-compact
      name: '@mashinwhu/dsh-auto-compact'
      config:
        thresholdTokens: 200000
```

如需修改，可在 profile 的 `cordis.patch.yml` 中覆盖 `auto-compact` 行的 `config`（patch 会整体替换 `config`，需写全需要的键）：

```yaml
- id: auto-compact
  config:
    thresholdTokens: 200000
```

| 字段              | 默认值   | 说明                                          |
| ----------------- | -------- | --------------------------------------------- |
| `thresholdTokens` | `200000` | 触发自动压缩的上下文 token 阈值，必须为正整数 |

## 验证

1. 启动对应 profile。
2. 确认 `@mashinwhu/dsh-auto-compact` 已出现在该 profile 的依赖中，或用 `dsh plugin --profile <profile> list` 查看已安装插件。
3. 让任一长会话的上下文超过 200000 token。多轮读不同内容才能累积上下文。
4. 结束当前回合、会话进入空闲状态后自动压缩，无需手动执行 `/compact`。
5. 压缩后上下文回落到阈值以下，插件重新进入待触发状态；再次超过阈值时才会再次压缩。

## 运行记录

插件不单独创建日志文件，运行记录写入 DSH 宿主日志，消息前缀为 `dsh-auto-compact:`：

- `context length <token 数> tokens exceeds <阈值>; waiting for agent <id> to be idle`：上下文已超过阈值，等待会话空闲。
- `/compact triggered for agent <id>: <结果>`：已触发压缩。
- `/compact failed for agent <id>: <原因>`：压缩失败。

## 兼容性

- DSH：`>=0.2.0 <0.3.0`。
- Node.js：`>=24.9.0`。
- 运行时只依赖 DSH 自身接口，没有第三方运行时依赖。
- 插件在会话运行中不触发压缩；触发前会再次检查会话是否空闲。

## 参考与致谢

- 功能与默认阈值参考 [xxmawhu/opencode-auto-compact](https://github.com/xxmawhu/opencode-auto-compact)，成本与窗口数据来自该仓库的成本分析。
- DSH 插件初版实现参考 [mashineotrito/dsh-auto-compact](https://gitee.com/mashineotrito/dsh-auto-compact)。
