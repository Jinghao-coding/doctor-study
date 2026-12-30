## 缓存明明命中了，为什么还在等？

一条请求复用了 12 个位置，既省了计算，也使这 12 个位置在使用期间不能被别人拿走。SGLang 的调度器要同时回答两个问题。现在能算多少新输入？把它接进来后，还有多少可用位置支撑接下来的生成？

以 v0.5.5 普通全注意力、页长 1、无主机缓存或投机为例。[PrefillAdder](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_policy.py#L367-L396) 从空闲槽和可淘汰槽中扣掉给在跑请求未来增长的估计。它是准入账本，尚未为每个还没生成的 token 实际分配一个槽。

| 操作 | 空闲 | 可淘汰 | 预估已承诺 | 剩余估算 |
|---|---|---|---|---|
| 初始 | 20 | 20 | 8 | 32 |
| 新请求保护 12 个原本可淘汰的位置 | 20 | 8 | 8 | 20 |

假设新请求另有 6 个未命中的输入，还允许生成 16 个 token。忽略截断上限等额外条件，需要按 22 个位置检查。第一次 22 小于 32，看似能放下。获得保护后 22 已超过 20，所以不能接纳。若命中路径原已被其他请求保护，第二次就不会再减同一份 12。

这解释了 [add_one_req](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_policy.py#L565-L615) 为什么要在临时保护命中节点后再检查一次。这个版本在该分支连等于剩余额度也会挡住。能接纳后还要看本轮可处理输入和分块额度，可能[只截取对齐的一段](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_policy.py#L619-L647)。

## 什么叫保护一个前缀？

`lock_ref` 是使用中路径的引用计数。两条活动请求分别用到 `ABCD / EF` 和 `ABCD / XY`，则公共段有两份引用，两条分支各一份。前者结束后 EF 可以成为淘汰候选，ABCD 仍有一份引用。

[inc_lock_ref 与 dec_lock_ref](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L511-L541) 会沿路径更新计数。只有从 0 到 1、1 到 0 的变化，才需要在受保护和可淘汰两类容量之间移动。[evict](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L482-L509) 按配置策略给叶子排序，跳过仍被保护的节点。孩子都删掉后父节点才成为新的叶子。以最近最少使用策略为例，长久不用的分支会优先退出。

## 排队次序和缓存查询是两个决定

选择先来先服务也可以命中缓存。最长前缀匹配策略 LPM 进一步利用命中长度给等待者排序。它有额外查询成本，持续涌入的热门前缀还可能挤压冷请求。这个版本在[等待队列超过 128 条](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_policy.py#L143-L147)时会让 LPM 退回先来先服务。128 是这里的实现取值，不能套到所有版本。

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：长前缀全命中的请求，一定比冷请求先完成吗？</div>
<div class="qa-a"><p>不一定。它可能排在更忙的副本上，也可能需要生成很长的回答。前缀命中省的是重复预填充，不能消除历史 KV 的读取、队列等待和后面的自回归步骤。</p></div>
</div>
