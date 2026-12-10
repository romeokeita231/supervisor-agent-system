# 判定链固定顺序、硬失败短路，可疑由意图层仲裁

M2 把判定链固定为「机械 → 范围 → 意图」，每层至多产出一条判定结论，supervisor 汇总本次尝试的各层结论后统一路由。硬失败（机械不通过、范围越界）短路后续层，避免为必然退回的补丁付意图模型成本；范围层的「记录」档命中不阻断链路，只随范围层事件留痕。

范围层的「可疑」是形态判断，不是语义裁决。第一次可疑退回重试并附规则名与位置；同一签名连续第二次命中时调用意图检查仲裁：通过即接受（可疑命中只留痕），不通过才升级为需人介入。这取代了「两次即可疑即需人介入」的字面表述，兑现「合法同步的最终裁决交意图检查」，同时保留人工兜底。

事件维持既有形状：每执行一层写一条 `verdict.recorded`，层级由 `verdict.layer` 表达，`passed` / `errorSummary` / `feedbackToWorker` 按层解释；范围层命中清单进 `violations`，意图层备注进 `verdict.reasons`。M1 的 attempt 级 `passed` 语义自此改为层内语义，事件消费者按 `taskId + attemptNo` 聚合。

## 判定链伪代码

```text
attempt(plan, patch):
  verdicts = []
  mec = mec.verify(...)
  if mec.error -> infra(needs_human, infrastructure_error)
  verdicts.push(mec)
  if mec.outcome == fail -> routeMec(mec)

  scope = scope.verify(...)
  if scope.error -> infra(needs_human, infrastructure_error)
  verdicts.push(scope)
  if scope has out_of_scope -> needs_human(out_of_scope_change)
  if scope has suspicious and consecutiveSameSignature(scope) >= 2:
      intent = intent.verify(...)
      if intent.error -> infra(needs_human, infrastructure_error)
      verdicts.push(intent)
      if intent.pass -> accept(verdicts)
      else -> needs_human(suspicious_unresolved)
  else if scope has suspicious:
      -> retry(scope feedback)
  else:
      intent = intent.verify(...)
      if intent.error -> infra(needs_human, infrastructure_error)
      verdicts.push(intent)
      if intent.pass -> accept(verdicts)
      else -> routeIntent(intent)

emit(verdicts)  // 每层一条；feedbackToWorker 只填在实际退回的那一条
```

## 路由表

| 触发 | 后续层 | 路由 |
|---|---|---|
| 机械层不通过 | 不跑范围、意图 | 退回重试；机械签名连续 2 次 → failed / `same_error_twice`；尝试耗尽 → failed / `max_attempts` |
| 范围层越界 | 不跑意图 | needs_human / `out_of_scope_change` |
| 范围层仅有「记录」命中 | 跑意图 | 正常判定，命中清单留痕 |
| 范围层可疑（首次或签名变化） | 不跑意图 | 退回重试（反馈带规则名与位置）；尝试耗尽 → needs_human / `suspicious_unresolved` |
| 范围层可疑（同一签名连续第 2 次） | 跑意图仲裁 | 意图通过 → 接受，可疑命中只留痕；意图不通过 → needs_human / `suspicious_unresolved`；意图不可用 → needs_human / `infrastructure_error` |
| 机械、范围通过，意图通过 | — | 接受；备注随判定结论留痕，不进反馈与汇总 |
| 机械、范围通过，意图不通过 | — | 退回重试（反馈为意图失败理由）；意图签名连续 2 次 → needs_human / `intent_unresolved`；尝试耗尽 → needs_human / `intent_unresolved` |
| 任一层基础设施错误 | 短路后续层 | needs_human / `infrastructure_error` |

判定顺序固定，检查顺序为：基础设施错误 → 越界 → 同签名升级 → 尝试耗尽。

## 判重签名

签名按层加前缀，避免跨层误判为同错；备注永不参与。

- 机械层：沿用 M1，理由码 + `target_diagnostic_remaining` 的目标 `文件:错误码` 集合。
- 范围层：命中清单中可疑命中的 `policyId` 集合（按规则判重）；「记录」档命中不参与。
- 意图层：只用理由码 `intent_failed`，不含自由文本措辞。
- 连续同错计数与 M1 相同：签名变化即重置。

## 停机原因

任务级 `TaskStopReason` 新增两个值：`suspicious_unresolved`、`intent_unresolved`。越界复用 `out_of_scope_change`，基础设施错误复用 `infrastructure_error`，机械层同错复用 `same_error_twice`。

`max_attempts` 按最后一次阻断层归属：机械层 → failed / `max_attempts`；范围层可疑或意图层 → needs_human 并落到对应 unresolved 原因，避免误杀被「耗尽尝试」重新判死。

运行级 `StopReason` 闭集不动，仍只有 `queue_empty` 与 `infrastructure_error`。

## 事件形态

- 每执行一层写一条 `verdict.recorded`，同 `taskId + attemptNo`，按层序排列。
- `passed` 为该层结论是否为通过；`verdict` 为该层判定结论；`violations` 为该层命中清单（仅范围层非空）；`errorSummary` 为该层失败说明，通过时为空串。
- `feedbackToWorker` 只在实际退回时填写，且只填在导致退回的那条层事件上；其余层为 `null`。仲裁后接受的尝试，两条事件都不带反馈。
- `usage` 只在有模型调用的意图层事件上出现；机械层、范围层不填。M2 不据此熔断，M3 再消费。
- 不新增事件类型、不新增字段；跨层聚合由 `taskId + attemptNo` 完成。

## 装配

- supervisor 依赖改为有序的 `verifiers: Verifier[]`，按数组顺序执行，按 `layer` 路由；不再直接依赖 `guard`。
- 组合根组装 `[mec, scope, intent]`，并在开跑前校验：三层各出现一次且顺序正确、意图检查配置齐全、意图模型名与执行方模型名不同；任一不满足即退出码 2 拒绝启动。
- 范围层内部持有规则引擎与规则配置；意图层内部持有独立模型客户端。
- 测试按层注入确定性假判定器；e2e 使用假链，不依赖真实模型。
- M2 不做预算与熔断，只把用量透传到事件。

## Considered Options

- 可疑直接短路、两次即需人介入（#29 字面）：最简单，但合法同步修改会被人为打断，意图层不参与仲裁。
- 可疑每次都交意图仲裁：自动化最彻底，但第一次可疑就付意图模型成本，且取消两次命中的升级兜底，意图误判通过时会放走削弱测试的补丁。
- 每次尝试只写一条决定性判定事件：保留 attempt 级 `passed`，但非决定性层的结论无法审计，且可疑与意图同时失败时无法唯一选层。
- 复用 `same_error_twice` 表达可疑收敛：不需要扩建停机原因闭集，但该原因语义是「失败」，与「需人介入」冲突。

## Consequences

- 意图层成为可疑升级路径上的单点依赖；模型故障会阻断可疑仲裁，这是有意接受的代价。
- 每次尝试的判定事件从 1 条增至最多 3 条；按 `taskId + attemptNo` 聚合后与 M1 消费方式兼容。
- 意图层不通过的重试与机械层共用尝试上限；同签名两次即转人工，不再消耗第三次尝试。
- 范围层「记录」档与意图层备注都只留痕，不进入退回反馈、失败摘要与运行汇总。
- M3 可基于分层事件做预算与按层归因，无需再改事件形状。
