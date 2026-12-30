<div id="compare"><h2>两台服务同样慢，为什么一个要查调度，另一个要查缓存？</h2></div>

给两台服务回放相同的三类请求。甲是一篇没有见过的新文档，乙是同一篇文档换了一个问题，丙是有数十轮历史的长对话。甲重点看第一次预填充成本，乙重点看能否少算公共前缀，丙即使命中整段历史，持续生成时仍可能受到历史 KV 读取限制。

| 决策 | vLLM V1 · v0.11.0 | SGLang · v0.5.5 |
|---|---|---|
| 这轮谁进来 | [Scheduler](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L179-L224) 用已知与已算位置之差分配预算，先处理运行列表 | [Scheduler](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L1630-L1686) 组织追加输入批与解码批，混合有额外条件 |
| 哪些位置不用重算 | 以完整块的链式哈希索引匹配前缀 | [RadixCache](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L251-L317) 沿树找公共路径，普通分页路径按页对齐 |
| 匹配后怎么保护 | [块池](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/block_pool.py#L322-L354) 将命中块移出空闲队列并增加引用 | [树节点](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L511-L540) 沿路径调整保护计数和可淘汰容量 |
| 空间不够怎么办 | 新请求可等待，运行请求分配失败可抢占并重新排队 | [PrefillAdder](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_policy.py#L565-L617) 估计后续增长，解码阶段仍可能撤回请求 |
| 如何喂给设备 | [GPUModelRunner](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/worker/gpu_model_runner.py#L923-L1045) 更新紧凑批、逻辑位置和写槽 | [ForwardBatch](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/model_executor/forward_batch_info.py#L322-L364) 携带执行张量，按模式准备前向 |
| 如何藏住主机开销 | 可用[批队列](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/engine/core.py#L300-L352)使提交和取结果部分重叠 | [重叠循环](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L977-L1002) 先发当前批再处理上一批，借助设备结果引用 |

这些差别反映的是特定版本的实现。两边都可以分页、共享前缀、分块处理长输入。比较框架时，先固定模型和执行路径，再问具体哪个开销还有下降空间。

## 反例一：命中率高的副本反而更慢

同一个请求发给 A，排队预计 120 ms，命中后实际预填充需 15 ms。发给 B，排队 10 ms，预填充 70 ms。忽略其他相同成本，A 首字约 135 ms，B 只要 80 ms。路由器需要估计等待加未命中计算，单看命中率会选错。单条请求用上游估计的剩余队列工作量，整体效果看实际延迟分布。

## 反例二：把预填充和解码拆开，首字快了，第二个字却很慢

在由预填充端发首个 token 的架构里，下一个 token 必须等解码端拿到 KV。8K 上下文若占 1 GiB，按端到端有效 25 GB/s 算，整份单链路传输下界约 43 ms。分层流水能隐藏部分传输。若预填充完才启动搬运，还要等接收侧显存和调度，首字和第二个字之间可能出现长停顿。

单独记录 P 端完成、KV 开始发、D 端数据可用、首次解码和用户收到第二个 token 的时间。跨机要对齐时钟或使用同一侧观测的区间。多卡分片传输要按每条链路实际字节与争用重算。[Mooncake 的 KV 传输与调度](https://arxiv.org/abs/2407.00079)

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：成熟框架已经做了很多优化，还有什么可以做？</div>
<div class="qa-a"><p>先找框架看不到的信息。比如网关知道每个副本排了多少工作、哪段前缀可能还在、请求有没有首字时限。用一份固定到达轨迹比较最短队列、最长匹配和预计首字最早三种路由。如果算上索引滞后和热点后仍能让更多用户按时收到结果，才说明值得部署。</p></div>
</div>
<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：怎么判断是引擎差异还是底层内核差异？</div>
<div class="qa-a"><p>先固定分词结果、精度、并行度、执行后端和有效批形状。比较单批前向时间，再打开在线到达和共享缓存。第一步差很多，优先查内核。单批接近而在线差很多，检查排队、组批、缓存和回收。后端无法对齐时，把差异写进结论。</p></div>
</div>
