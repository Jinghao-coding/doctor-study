<div id="sglang"><h2>同样两个人在生成，第三个人带着长问题进来了</h2></div>

A、B 正在解码，C 有 10 个输入 token，前 4 个命中缓存，剩 6 个。设 C 这一轮实际可获得 4 个新输入位置，容量足够。**SGLang 里的 EXTEND 表示在已有前缀后追加一段计算。** 没有前缀时就是从头预填充。DECODE 则是通常每条序列推进一个位置。

以 SGLang v0.5.5 的普通文本请求、单流水线阶段、无投机路径为例。下面两种执行都可能发生。

| 轮次 | 不混合，且每轮预填充均获准 | 打开混合且条件满足 |
|---|---|---|
| 1 | C 算位置 4 到 7，A、B 等待 | C 算 4 到 7，A、B 各前进 1 |
| 2 | C 算 8、9 并采到首个输出 | C 完成输入，A、B 各前进 1 |
| 3 | C 加入 A、B，三条一起解码 | 三条一起解码 |

这里 4 是扣除相应开销后给 C 的额度。**分块决定 C 被切多长，混合决定 A、B 能否同行。** 两个开关解决不同问题，不能把 vLLM 的单轮 token 预算直接当成 SGLang 的分块参数。

## 一次请求要经过哪些对象？

```flow
TokenizerManager | 接收生成请求，分词后发送给调度器。使用工具模板时，实际 token 才决定前缀能否命中。
Req | 持有这条请求的输入、输出、已命中位置和采样设置。调度器把合适的请求放入等待队列。
ScheduleBatch | CPU 选择这一轮有哪些请求，区分追加输入和继续生成，准备请求槽位、序列长度与新 KV 的写入位置。
ModelWorkerBatch 与 ForwardBatch | 前者把执行所需字段交给模型工作进程。后者整理前向传播需要的设备张量、位置与注意力元数据。
ModelRunner | 选择可用的图重放或常规执行路径，模型工作进程获得输出并采样。调度器处理结果、结束条件和资源回收。
```

用对象名称区分三件事很有用。单个请求跨很多轮存活，批次只描述本次执行，物理 KV 还可能在请求结束后被其他请求复用。

## 调度器从哪选下一批？

[普通循环](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L958-L976) 接收新消息、处理请求、选择批次、运行、处理结果。[get_next_batch_to_run](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L1630-L1686) 会处理上一批的结果状态，保留还没预填完的分段请求，把可继续生成的请求合入运行批。接着尝试构造新预填充批。如果没有合适的新批，再更新运行中的解码批。

[混合分支](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L1870-L1888) 要求启用混合、有正在解码的请求、两边都不要求返回 logprob 等。满足时先给旧批准备解码输入，再并入新批。这个版本中，请求额外的逐 token 概率可能改变批次构造，连带改变性能。

源码可对照 [输入处理](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/tokenizer_manager.py#L405-L445)、[构造追加输入](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_batch.py#L1201-L1220)、[工作进程接收批次](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/tp_worker.py#L343-L359)、[ForwardBatch](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/model_executor/forward_batch_info.py#L322-L351)、[前向分派](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/model_executor/model_runner.py#L2173-L2220)。

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：已经缓存了前 4 个 token，还要把这 4 个重新送进模型吗？</div>
<div class="qa-a"><p>通常只把后 6 个作为新输入，前 4 个通过 KV 索引参与注意力。若分两次追加，第二次还能读到第一次算好的中间状态。不需要再次把前 4 个做一次线性投影。</p></div>
</div>
