## 请求退出后，显存块还能命中吗？

假设每块容纳 4 个 token，请求甲的输入是 `ABCD | EFGH | IJ`，块表是 `[7, 2, 9]`。每个字母都是一个 token ID。计算结束后，甲不再占用这些块。只要完整块的缓存索引还在、物理位置未被覆盖，新请求就有机会复用它们。

| 发生的事 | 块 7 的引用数 | 在空闲队列中？ | 还能按原前缀找到吗？ |
|---|---|---|---|
| 甲正在使用，完整块已有索引 | 1 | 否 | 能 |
| 甲结束 | 0 | 是 | 能 |
| 乙命中并取得引用 | 1 | 否 | 能 |
| 乙结束，块被分给无关内容 | 新请求持有 | 否 | 原索引已失效 |

**空闲表示允许重新分配。** 它和“里面还有可用的数据”能同时成立。若甲和乙同时引用同一块，释放甲只会把引用数从 2 减到 1。

## 为什么同一段文字可能一次也没命中？

在 vLLM v0.11.0 的普通全注意力 APC（自动前缀缓存）中，块的身份包括前块身份、本块 token 和额外条件。第一个块不同，即使后面某一段完全相同，其历史上下文也变了。模板、前置时间戳、适配器或多模态输入都可能影响复用。[前缀索引设计](https://docs.vllm.ai/en/stable/design/prefix_caching/)

更隐蔽的例子是两次输入都恰好为 `ABCDEFGH`。假设只缓存 KV，仍要获得最后一个位置的输出分数。查找最多覆盖 7 个位置，再向下对齐到 4 的倍数，**只能复用 4 个，末尾 4 个重新算**。若新输入是 `ABCDEFGHX`，前 8 个都可命中，只需新算 X。多一个 token，实际计算反而更少。[命中长度上限](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/kv_cache_manager.py#L154-L184)

## 分配是一次有先后的状态变化

1. [allocate_slots](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/kv_cache_manager.py#L254-L302) 计算需要占用的块，包含即将从空闲队列重新激活的缓存块。空间不足就返回失败。
2. [touch](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/block_pool.py#L322-L337) 先把命中且引用为零的块从空闲队列取下，再增加引用。这样本次分配不会覆盖刚命中的数据。
3. [get_new_blocks](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/block_pool.py#L257-L307) 从可用块中取出新增块，有旧缓存身份就先移除。[free_blocks](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/block_pool.py#L338-L354) 在请求退出时递减引用，只有归零的块重新进入空闲队列。

## 为什么有时等一等，有时要把正在跑的请求退回去？

新用户还没进来，缺空间时可以延迟接纳。已在跑的用户每轮都在增长。若人人都恰好用完最后一格、没人有空间继续，就需要腾位置。

在 [V1 调度器的运行中请求分配失败路径](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L254-L288) 中，普通先来先服务策略从运行列表尾部挑请求，优先级策略另行选取。释放受害请求的块，置为 `PREEMPTED`，已计算计数重置，放回等待队列前端。它已生成的 token ID 保留，恢复时可以再查前缀，补算缺失的 KV。

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：一次抢占会把整个提示词重新生成给用户吗？</div>
<div class="qa-a"><p>不会。恢复时重建的是模型内部状态。已经发出的 token 仍在序列里，模型从已有输出之后继续生成。重算会消耗时间和吞吐，用户更可能看到一次长停顿。</p></div>
</div>
<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：为什么释放了一条占 10 块的请求，空闲块只多了 2 块？</div>
<div class="qa-a"><p>若其中 8 块被其他请求共享，引用没有归零。容量估算应按不同物理块的并集计算，不能把所有请求的逻辑长度直接相加。</p></div>
</div>
