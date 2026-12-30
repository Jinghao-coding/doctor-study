<div id="vllm"><h2>为什么三个请求只给两个人返回了结果？</h2></div>

有两条请求 A、B 正在逐字输出，又来了一条问题 C。C 的输入有 10 个 token，前 4 个已经命中缓存。设这一轮最多处理 6 个 token，序列数和显存够用。开启分块预填充，使用普通自回归解码，无投机、远端缓存、异步占位或额外长输入限制。

| 轮次 | A 和 B | C 做什么 | C 这一轮结束后 |
|---|---|---|---|
| 1 | 各处理上次生成的 1 个 | 命中 4 个，新算位置 4 到 7 | 已有 8 个位置的 KV，暂时没有可用答案 |
| 2 | 各处理 1 个 | 新算位置 8 和 9 | 提示词完整，采出第一个新 token |
| 3 | 各处理 1 个 | 用刚生成的 token 做下一步 | 采出第二个新 token |

第二轮已知工作量只有 4 个 token。单条普通请求在模型给出下一个 token 前，没法提前知道再下一个输入。剩余预算可以给别的就绪请求。

<div class="card card-m" data-lab="budget">
<h3>固定 C 的输入为 10 个 token</h3>
<p><label>单轮预算 <select name="budget"><option>2</option><option>4</option><option selected>6</option><option>8</option><option>12</option></select></label>　<label>已有解码条数 <select name="active"><option>0</option><option selected>2</option><option>4</option></select></label>　<label>已复用 token <select name="hit"><option>0</option><option selected>4</option><option>8</option></select></label></p>
<p>每格代表 C 的一个位置。绿色是进入本轮前已有的 KV，蓝色是本轮新算，灰色是仍在等待的位置。</p>
<div data-result aria-live="polite"></div>
</div>

算例中已有请求每轮都排在 C 前面且一直未结束。试着把预算调到 2，再想想为什么只盯着已有用户的流畅程度会让新用户等很久。轮数不等于毫秒数，大批和小批的一轮耗时通常不同。

## vLLM V1 如何把两种工作统一成一个差值？

以 v0.11.0 为例，[EngineCore.step](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/engine/core.py#L272-L289) 依次让调度器做计划、执行器跑模型、调度器消费结果。带批队列的路径可以重叠部分工作。调度器只要知道**序列已经有多长、哪些位置的状态已经算好**，就能算出这轮还欠多少计算。

```python
# 普通文本、无额外占位的简化关系
known = len(prompt_ids) + len(output_ids)
pending = known - num_computed_tokens
scheduled = min(pending, remaining_budget)
```

第一轮 C 的差值是 10 − 4 = 6，实际只分到 4。第二轮差值是 10 − 8 = 2。采样后序列已知长度变成 11，已有 KV 仍是 10，下一轮差值自然变成 1。**预填充和解码都能用这个差值描述。**

## 真正的三个限制

1. [先遍历 running](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L179-L258)。分块预填充做到一半的 C 下一轮也在 running 里。这里不能简单理解为先把全系统所有 decode 排完再做 prefill。
2. [再看 waiting](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L335-L482)。新请求要有序列名额。先找已算过的前缀，再看本轮剩多少 token。禁用分块时，大输入可能需要等一个能完整容纳它的机会。
3. [给新增位置申请 KV](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/kv_cache_manager.py#L260-L290)。token 预算管这一轮有多少工作，KV 容量管历史还能留多少，最大序列数管同时有多少条请求。三者任一不足都可能挡住新请求。

[计划下发后](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L634-L650)，调度器会推进计数以便组织后续工作。[结果回来](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L861-L923) 再处理实际输出、停止条件和必要的修正。投机候选可能被拒绝，所以源码里“已调度”不能一律当成最终有效输出。

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：为什么 8192 个输入 token，命中 8000 后还可能排队？</div>
<div class="qa-a"><p>只剩 192 个位置要新算，但它仍要占一个并发名额，要保护命中块，还要为新增位置申请空间。如果长请求占满并发，或剩余页不足，低计算量也不能保证马上开跑。</p></div>
</div>
<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：怎样在面试里解释连续批处理和分块预填充？</div>
<div class="qa-a"><p>前者决定哪些请求能在每轮进出，短请求完成后可以马上补进新用户。后者决定一条长输入在这一轮算多少，把一次大计算拆开，降低其他用户被长迭代拖住的风险。</p></div>
</div>
