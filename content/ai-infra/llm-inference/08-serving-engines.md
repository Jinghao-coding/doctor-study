<div class="card card-m">
<h3>AI Infra 视角：推理引擎 = 调度器 + 内存系统 + 计算后端 + 分布式策略 + Serving 工程</h3>
<p>一条请求进入服务后，调度器决定它什么时候运行，缓存管理器决定哪些状态还能用，计算后端执行模型。并行策略决定哪些设备一起算，服务层负责接入、取消和交付结果。</p>
</div>

<div class="card card-s">
<h3>掌握深度分层</h3>
<table>
<tr><th>层级</th><th>定位</th><th>典型岗位</th><th>必须能回答</th></tr>
<tr><td>L1 会用</td><td>启服务、调参、压测</td><td>算法工程师</td><td>怎么起 vLLM、怎么调 max-num-seqs</td></tr>
<tr><td>L2 会调优</td><td>读懂指标，定位瓶颈</td><td>应用侧 Infra</td><td>TTFT 高怎么排查、batch 满了为什么吞吐反降</td></tr>
<tr><td>L3 懂原理</td><td>解释 PagedAttention、continuous batching、chunked prefill</td><td>AI Infra 初级</td><td>KV 块为什么分页，prefill 和 decode 怎么共存</td></tr>
<tr><td>L4 会改源码</td><td>读 vLLM/SGLang 调度器，写自定义 sampler、kernel</td><td>AI Infra 中高级</td><td>vLLM V1 的调度、抢占与重入</td></tr>
<tr><td>L5 能设计</td><td>从零设计推理系统、做 PD 分离、做多机调度</td><td>资深 / 专家</td><td>千卡 serving 集群怎么做请求路由、KV 迁移、容灾</td></tr>
</table>
<p>AI Infra 岗一般要求 L3-L4，资深岗要求 L4-L5。</p>
</div>

<div class="card card-w">
<h3>子系统一：调度器（Scheduler）</h3>
<p>调度器决定本轮运行哪些请求、各推进多少位置。早期 vLLM 的 SequenceGroup 与 waiting/running/swapped 三队列属于旧实现。下面采用 v0.11.0 的 V1 普通文本路径。</p>
<p><strong>状态变化</strong>　等待中的请求获准后进入运行列表。运行中的请求可能还在分段处理提示词，也可能在解码。请求完成后解除 KV 引用。</p>
<p><strong>调度循环</strong>　先在运行列表里按已知位置与已算位置的差值分工作，再尝试接纳等待中的请求。并发序列上限、单轮 token 预算和可分配 KV 块分别限制不同资源。</p>
<p><strong>抢占</strong>　运行中请求无法申请新块时，可能选取受害请求，释放其块，保留 token ID 并重新排队，恢复时补算缺少的状态。</p>
<p>对照 <a href="https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L179-L335">vLLM V1 调度循环</a>和 <a href="https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L1630-L1686">SGLang 批次选择</a>，两者的组批顺序和预算语义不同。</p>
</div>

<div class="card card-s">
<h3>子系统二：KV Cache 内存管理（PagedAttention 详解）</h3>
<p>KV Cache 是显存第一稀缺资源。PagedAttention 把 KV 像 OS 虚拟内存一样按 block 管理，把碎片率从 60-80% 压到 &lt; 4%。</p>

<img src="../../../resources/images/llm-inference/pagedattention-fig2-memory-waste.png" alt="PagedAttention 论文：不同推理系统 KV Cache 内存浪费对比" style="width:100%;max-width:640px;margin:8px 0 8px 0;border-radius:8px;border:1px solid var(--border);" loading="lazy"/>
<p style="font-size:0.85em;color:var(--text-secondary);margin:0 0 12px 0;">来源：PagedAttention 论文（SOSP'23）Figure 2：现有系统 KV Cache 利用率仅 20-38%</p>

<p><strong>核心数据结构：</strong></p>
<ul>
<li><code>BlockManager</code>：维护物理 block 池（gpu_blocks、cpu_blocks），用 free list 管理空闲块，引用计数管理共享。</li>
<li><code>BlockTable</code>：每个 SequenceGroup 一张表，逻辑块号 → 物理块号。生成新 token 时，<code>logical_block_id = pos // block_size</code>，满了就 <code>allocate</code> 一块新物理块挂到表尾。</li>
<li><code>block_size</code>：例如 16。太小 block table 大、kernel 访存碎；太大内部碎片回到老问题、prefix 共享粒度变粗。</li>
</ul>
<p><strong>分支共享</strong>　多个候选可以共同引用相同的只读前缀。实现若允许共享未填满的可写块，分叉写入前要复制或分配独立后缀。能节省的空间取决于公共前缀比例。</p>
<p><strong>前缀复用</strong>　对完整 KV 块建立带前缀依赖的索引。请求开头匹配且块仍在时，后面的请求能跳过对应的预填充计算。</p>
<p><strong>FP8 KV：</strong>显存减半，可翻倍 batch 或上下文长度。需要 SM89+（Ada/Hopper），attention kernel 需支持 FP8 反量化；长上下文（&gt;32k）和数学/代码任务要做精度回归。</p>
</div>

<div class="card card-w">
<h3>子系统三：计算后端与 Kernel</h3>
<p>同一算法不同 kernel 实现吞吐能差 2-5 倍。AI Infra 必须能看懂下面这些 kernel 的优化点。</p>
<p><strong>FlashAttention v2：</strong>把 attention 拆成外层 query block、内层 K/V block，按 K/V 维度做 online softmax，所有中间 S=QK^T、P=softmax(S) 不落 HBM，全部留在 SRAM；并行维度从 batch×head 加到 batch×head×seq_q，长序列也能打满 SM。</p>
<p><strong>FlashAttention v3：</strong>针对 H100。① warp specialization（生产者 warp 跑 TMA load，消费者 warp 跑 GEMM/softmax）；② async copy（TMA + cp.async）让 load 和 compute overlap；③ FP8 路径用 incoherent processing 抵消量化误差；典型 H100 SXM 上接近 75% MFU。</p>
<p><strong>PagedAttention kernel：</strong>不同于 FlashAttention 的 contiguous KV，它每个 query token 要按 block table 间接寻址 KV 块；用 <code>__ldg</code> 做 read-only cache，每个 thread block 处理一个 query token 的多个 head，KV 按 block 顺序加载。</p>
<p><strong>FlashInfer：</strong>把 PagedAttention + FlashAttention 合并实现，支持 ragged batch、多种 KV layout（NHD/HND）、动态 block size，vLLM v0.6+ 默认 backend 之一。</p>
<p><strong>CUDA Graphs</strong>　把兼容形状的内核和依赖捕获成图，重复执行时减少 CPU 提交开销。动态批次可能需要填充、选择不同捕获规格或走普通执行路径。</p>
<p><strong>算子融合：</strong>fused RMSNorm + QKV proj、fused SiLU + gate proj、fused MoE（top-k + dispatch + grouped GEMM）；TensorRT-LLM 通过 plugin 把 attention + rotary + KV append 融成一个 kernel。</p>
</div>

<div class="card card-s">
<h3>子系统四：并行与分布式策略</h3>
<p>大模型推理必然涉及多卡多机，下面是 4 种并行的具体含义和通信开销。</p>
<p><strong>Tensor Parallel（TP）：</strong>按列切权重矩阵。Attention：QKV 投影按 head 切，attention 内部不通信，output 投影按行切，每层 attention 末尾一次 all-reduce。FFN：第一层按列切，第二层按行切，FFN 末尾一次 all-reduce。每层 2 次 all-reduce，单 token 通信量 ≈ 2 × hidden_dim × dtype_size。Llama-70B TP=8 在 A100 NVLink 上 all-reduce 占 forward 时间 15-25%；跨机走 IB 会到 50%+，所以 TP 不跨机。</p>
<p><strong>Pipeline Parallel（PP）：</strong>按层切到不同 GPU，micro-batch 流水。推理 decode 阶段每次只生成 1 个 token，micro-batch 数受限，bubble 严重，所以推理很少单独用 PP，通常和 TP 混合或仅用于跨机。</p>
<p><strong>Expert Parallel（EP）：</strong>MoE 模型把专家分到不同 GPU。每层 2 次 all-to-all：dispatch（按路由结果把 token 发给对应 expert 卡）、combine（算完再聚回原卡）。瓶颈是 all-to-all 跨机带宽和路由不均；DeepSeek 用 DeepEP 在 H800 NVLink 上做了大量优化，redundant experts 解决热点。</p>
<p><strong>Data Parallel（DP）：</strong>多副本，配请求路由层；推理服务的横向扩展默认就是 DP。Attention DP + FFN/MoE EP 是当前 MoE 大模型部署的常见组合（SGLang/DeepSeek-V3）。</p>
<p><strong>Sequence Parallel：</strong>长上下文场景把序列维度切到不同卡，配合 Ring Attention 或 Striped Attention 做 KV 通信，主要解决单卡放不下超长 prompt 的 KV。</p>
</div>

<div class="card card-w">
<h3>子系统五：Serving 工程化</h3>
<p>这部分决定能不能扛生产流量。</p>

<div class="flow">
<div class="flow-step"><div class="flow-index">01</div><div class="flow-title">HTTP/gRPC 入口</div><div class="flow-desc">接收请求、鉴权、限流和协议适配</div></div>
<div class="flow-step"><div class="flow-index">02</div><div class="flow-title">Tokenizer</div><div class="flow-desc">独立进程或 worker 处理文本，避免阻塞 GPU 调度</div></div>
<div class="flow-step"><div class="flow-index">03</div><div class="flow-title">调度器队列</div><div class="flow-desc">排队、batching、KV Cache 预算和优先级决策</div></div>
<div class="flow-step"><div class="flow-index">04</div><div class="flow-title">Forward</div><div class="flow-desc">GPU worker 执行 prefill/decode 前向计算</div></div>
<div class="flow-step"><div class="flow-index">05</div><div class="flow-title">Detokenizer</div><div class="flow-desc">逐 token 反解码，准备流式输出</div></div>
<div class="flow-step"><div class="flow-index">06</div><div class="flow-title">SSE/WebSocket 推流</div><div class="flow-desc">按协议持续返回增量结果</div></div>
</div>

<p><strong>OpenAI 兼容协议：</strong>路径 <code>/v1/chat/completions</code>、<code>/v1/completions</code>、<code>/v1/embeddings</code>；流式用 SSE，<code>data: {...}\n\n</code>，结束 <code>data: [DONE]</code>。tool calling、structured output（JSON schema、正则约束）走 Outlines/XGrammar。</p>
<p><strong>核心指标（Prometheus）：</strong></p>
<ul>
<li><code>vllm:time_to_first_token_seconds</code>：TTFT 直方图，p50/p95/p99 都要看。</li>
<li><code>vllm:inter_token_latency_seconds</code> 为相邻输出间隔。<code>vllm:request_time_per_output_token_seconds</code> 按请求统计平均后续输出时间。</li>
<li><code>vllm:e2e_request_latency_seconds</code>：端到端。</li>
<li><code>vllm:request_queue_time_seconds</code>：队列时长，TTFT 涨先看这个。</li>
<li><code>vllm:num_preemptions_total</code>：抢占次数，常见瓶颈信号。</li>
<li><code>vllm:kv_cache_usage_perc</code> 表示缓存占用比例。对同一时窗的前缀命中和查询 token 计数增量求比值。</li>
<li><code>vllm:num_requests_running</code> 与 <code>vllm:num_requests_waiting</code> 是运行和等待数量。见 <a href="https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/metrics/loggers.py#L190-L441">V1 指标定义</a>。</li>
</ul>
<p><strong>容错与隔离</strong>　区分 KV 池不足与其他显存分配失败。前者可通过等待或抢占缓解。后者要单独核查权重、激活峰值和工作区。请求取消后要通知引擎停止后续调度并安全回收引用。</p>
<p><strong>滚动升级：</strong>weight 持久化到本地 NVMe，新副本起来读完再切流量；KV 一般不持久化（除非 PD 分离场景做 KV migration）。</p>
</div>

<div class="card card-m">
<h3>关键技术点 1：Continuous Batching</h3>
<p>调度粒度从 request 级降到 iteration（token）级。Static batching 整批进出，最长那条没结束全 batch 都得等；continuous batching（Orca OSDI'22 提出）每个 forward step 都重组 batch：完成的请求立即返回 finish 槽位，等待中的请求立即加入。</p>
<p><strong>关键实现点：</strong>① 不同请求 KV 长度不同，必须配 PagedAttention 这种支持 ragged batch 的内存管理才能真正落地；② 每个 step 重新构建 attention mask 和位置索引；③ token budget 控制单 step 最多处理 N 个 token，避免 prefill 把 step 拉爆。</p>
<p><strong>瓶颈：</strong>当 batch 已打满 token budget 或 KV 块用满，新请求触发 preemption；<code>max_num_batched_tokens</code> 太小吞吐上不去，太大 TPOT 抖动。Llama-3-8B BF16 在 H100 上典型设 8192-16384。</p>
</div>

<div class="card card-s">
<h3>关键技术点 2：Chunked Prefill</h3>
<p>一个长输入可能拉长整个批次的迭代时间，已有用户会观察到输出停顿。分块预填充把它拆成多轮推进。</p>
<p><strong>算法：</strong>每个 step 给一个 token budget（如 2048），先用 decode 请求填（每个 decode 1 token），剩余预算用来跑 prefill chunk；长 prompt 分多个 step 完成 prefill。</p>
<p><strong>权衡</strong>　小块可能降低已在生成的请求的间隔，但新用户需要更多轮才能看到第一个输出。必须同时比较两组用户。</p>
<p><strong>控制量</strong>　启用分块时，<code>max_num_batched_tokens</code> 限制总预算，实际分块还取决于已分配的工作、长输入限制和缓存容量。</p>
</div>

<div class="card card-w">
<h3>关键技术点 3：PD 分离（Disaggregated Prefill-Decode）</h3>
<p>Chunked Prefill 治标不治本：prefill 和 decode 仍共享同一组 GPU，扩缩容耦合。DistServe（OSDI'24）和 Splitwise（ISCA'24）提出物理拆分。</p>
<p><strong>架构：</strong>① Prefill 集群：高算力卡（H100/H200），追求 TTFT，TP 较大、batch 较小。② Decode 集群：可以用算力略低但显存大的卡，追求吞吐和 TPOT，batch 大、KV 多。③ KV 传输：prefill 完后通过 NVLink/RDMA 把整段 KV 传给 decode 节点；H100 NVLink 900GB/s、CX-7 IB 400Gb/s，10k token Llama-70B 的 KV ~1.4GB，传输 &lt; 5ms。</p>
<p><strong>关键工程问题：</strong>① 路由层要根据 prompt 长度和当前两端负载决定走哪个 prefill 节点；② KV layout 跨节点要兼容，常用 NVSHMEM 或自研 RDMA 库；③ decode 节点要能接收 streaming KV，第一块到了就能开始 decode 第一个 token，进一步压低 TTFT。</p>
<p><strong>vLLM/SGLang 实现：</strong>vLLM v0.6+ 实验性支持 disaggregated serving；DeepSeek/月之暗面/Mooncake 都是 PD 分离生产实践。</p>
</div>

<div class="card card-s">
<h3>关键技术点 4：投机解码（Speculative Decoding）</h3>
<p>Decode 是 memory-bound，瓶颈在权重从 HBM 读到 SM。一次 forward 验证多个 token 几乎不增加权重读取，是无损加速的关键洞察。</p>
<p><strong>原理：</strong>用便宜的 draft 模型生成 K 个候选 token，大模型对 K+1 个位置并行做一次 forward，得到大模型在每个位置的真实分布；按拒绝采样接受最长前缀，第一个被拒绝的位置按 max(目标概率 − 草稿概率, 0) 归一化后补采。数学上等价于直接从大模型采样，无损。</p>
<p><strong>变体：</strong></p>
<ul>
<li><strong>Draft model：</strong>用一个小模型（如 Llama-1B 配 Llama-70B），简单但 draft 也要算 forward。</li>
<li><strong>Medusa：</strong>在大模型 last hidden 上接 N 个独立 head 直接预测后 N 个 token，免 draft 模型，但精度依赖 head 训练质量。</li>
<li><strong>EAGLE / EAGLE-2：</strong>把大模型的 hidden state 也喂给 draft，接受率显著高于普通 draft；当前最常用。</li>
<li><strong>Lookahead Decoding：</strong>用 Jacobi 迭代生成 N-gram pool，命中即接受，无需训练。</li>
</ul>
<p><strong>成本</strong>　草稿生成、目标验证和状态回滚都要计时。批量大时单步已经能复用权重，额外验证带来的收益可能变小。</p>
</div>

<div class="card card-w">
<h3>关键技术点 5：MoE 推理与 EP</h3>
<p>DeepSeek-V3、Qwen2.5-MoE、Mixtral 8x22B 推动 MoE serving 成为 2025-2026 核心战场。</p>
<p><strong>瓶颈：</strong></p>
<ul>
<li><strong>路由不均：</strong>top-k 路由让部分专家成为热点，整 batch 跟着最慢专家走。训练侧用 aux loss 平衡，推理侧用 redundant experts（热门专家放 2 份）。</li>
<li><strong>all-to-all：</strong>每层 2 次 all-to-all（dispatch + combine），跨机 IB 是瓶颈；DeepEP 用 NVLink 做机内、IB 做机间，一次只发非零 token，比 NCCL all-to-all 快 3 倍。</li>
<li><strong>显存：</strong>专家多激活少，纯 TP 把每个专家都切让 GEMM 太小；EP 每个专家完整放在一卡，配 grouped GEMM 一次算多个专家。</li>
</ul>
<p><strong>典型部署：</strong>DeepSeek-V3 671B 用 Attention DP=32 + Expert Parallel=32（一台 8 卡 H800 跑 8 个专家），prefill 节点和 decode 节点各跑独立 EP 集群。</p>
<p><strong>计算与通信 overlap：</strong>每层 attention 算完先发 dispatch all-to-all，同时算下一组的 attention；DeepSeek DualPipe 在训练用，推理也有类似思路。</p>
</div>

<div class="card card-s">
<h3>关键技术点 6：Prefix Cache 与 RadixAttention</h3>
<p>多轮对话、Agent、few-shot prompt 有大量共享前缀。Prefix Cache 把相同前缀的 KV 块跨请求复用。</p>
<p><strong>vLLM Prefix Cache：</strong>对每个完整 block 做 hash（block_size token 内容 + 前一块 hash），相同 hash 的物理块共享；命中时跳过这些 token 的 prefill 计算。开关 <code>enable_prefix_caching</code>。</p>
<p><strong>SGLang RadixAttention</strong>　压缩前缀树保存 token 路径和 KV 位置索引。匹配粒度受页长限制。配置为 LRU 时优先淘汰最近最少使用且可释放的叶子。命中效果还取决于分词、流量和回收行为。</p>
<p><strong>命中率优化：</strong>路由层按 prompt prefix hash 把请求路由到同一实例，命中率从 30% 拉到 80%+；系统提示词命中后 TTFT 几乎为 0。</p>
</div>

<div class="card card-w">
<h3>关键技术点 7：KV 量化（FP8 / INT8）</h3>
<p>BF16 KV → FP8 KV 显存减半，可翻倍 batch 或上下文。</p>
<p><strong>方案：</strong></p>
<ul>
<li><strong>per-tensor scale：</strong>整个 K 或 V 用一个 scale，简单但动态范围大时精度差。</li>
<li><strong>per-token scale：</strong>每个 token 一个 scale，精度更好，主流方案。</li>
<li><strong>per-channel scale：</strong>对 outlier channel 单独 scale，组合 SmoothQuant 思路。</li>
</ul>
<p><strong>硬件：</strong>FP8 需要 SM89+（Ada L40 / Hopper H100/H800/H200）；A100 没有 FP8 但可以走 INT8。</p>
<p><strong>精度回归：</strong>① 短上下文一般无损；② &gt; 32k 累计误差需要单独评测；③ 数学/代码任务比对话敏感；④ 用业务真实评测集（不是 MMLU）卡 acc/EM/pass@1。</p>
</div>

<div class="card card-m">
<h3>四大引擎深度对比</h3>
<table>
<tr><th>维度</th><th>vLLM</th><th>TensorRT-LLM</th><th>SGLang</th><th>TGI</th></tr>
<tr><td>核心创新</td><td>PagedAttention + continuous batching</td><td>NVIDIA 全栈 kernel + plugin</td><td>RadixAttention + 前端 DSL</td><td>工程化 + HF 生态</td></tr>
<tr><td>调度器</td><td>Python，可读性强，社区活跃</td><td>C++ in-flight batcher，半闭源</td><td>批次选择，可选缓存感知排序</td><td>Rust router + Python server</td></tr>
<tr><td>KV 管理</td><td>Paged，block_size 可调，prefix cache（hash）</td><td>Paged，FP8 KV，循环 buffer</td><td>Radix tree 自动共享</td><td>Paged（早期版本较弱）</td></tr>
<tr><td>量化</td><td>AWQ/GPTQ/FP8/INT8</td><td>SmoothQuant/FP8/INT4 AWQ 全栈</td><td>AWQ/FP8</td><td>BitsAndBytes/GPTQ</td></tr>
<tr><td>投机解码</td><td>支持（draft / EAGLE / Medusa）</td><td>支持，性能强</td><td>支持 EAGLE</td><td>较弱</td></tr>
<tr><td>MoE</td><td>根据模型和后端选择专家并行</td><td>核对算子和设备支持</td><td>关注路由、专家并行与通信</td><td>核对目标模型支持</td></tr>
<tr><td>多模态</td><td>较好</td><td>需要自己接</td><td>较好</td><td>有限</td></tr>
<tr><td>构建复杂度</td><td>低，pip 装</td><td>高，需要 build engine、绑版本</td><td>低</td><td>低</td></tr>
<tr><td>定位</td><td>通用 OSS 默认选项</td><td>NVIDIA 上的极致性能</td><td>复杂 prompt / agent / 结构化生成</td><td>HF 生态快速上线</td></tr>
</table>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q1: 解释 PagedAttention，为什么提升吞吐？block_size 怎么选？</div>
<div class="qa-a">
<p><strong>核心：</strong>把 KV Cache 像 OS 虚拟内存一样按 block 管理。</p>
<div class="qa-section"><div class="qa-section-title">解决什么问题</div><p>传统按 max_seq_len 给每个序列预留连续显存，浪费严重（内部碎片 + 预分配碎片），实际利用率常 &lt; 40%，并发上不去。</p></div>
<div class="qa-section"><div class="qa-section-title">怎么做</div><p>逻辑上按 block_size（如 16）分块，物理上不连续，通过 block table 映射。新 token 满一块再申请下一块。共享前缀用引用计数 + CoW。</p></div>
<div class="qa-section"><div class="qa-section-title">block_size 选型</div><p>太小（1-4）：block table 大、attention kernel 访存不友好、调度开销升高。太大（&gt;64）：内部碎片回到老问题，prefix 共享粒度变粗。块长可取 16，是 kernel 性能与碎片率的折中。</p></div>
<div class="qa-summary">分页让并发序列按实际增长申请空间，能多接多少请求由长度分布、块大小与其他显存占用共同决定。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q2: Continuous Batching 与 Static Batching 区别？</div>
<div class="qa-a">
<p><strong>核心：</strong>调度粒度从 request 级降到 iteration（token）级。</p>
<div class="qa-section"><div class="qa-section-title">Static</div><p>整批一起进入、一起出去。最长那条没结束全 batch 都得等，GPU 大量空转。</p></div>
<div class="qa-section"><div class="qa-section-title">Continuous</div><p>每轮结束后都能移出完成者，并在容量允许时补入新请求。</p></div>
<div class="qa-section"><div class="qa-section-title">瓶颈</div><p>用完本轮 token 预算，其他工作需要等下一轮。运行中的请求拿不到新 KV 块，才可能触发抢占。</p></div>
<div class="qa-summary">连续批处理缩短短请求结束后留下的空档，实际收益与请求到达和输出长度分布有关。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q3: Prefill 和 Decode 一起跑会有什么问题？Chunked Prefill 和 PD 分离怎么解？</div>
<div class="qa-a">
<p><strong>核心：</strong>两阶段计算特性完全不同，混跑互相伤害。</p>
<div class="qa-section"><div class="qa-section-title">冲突</div><p>Prefill compute-bound，单条长 prompt 把 GPU 占满几百毫秒，期间 decode TPOT 卡顿。Decode memory-bound，单独跑 GPU 利用率低。</p></div>
<div class="qa-section"><div class="qa-section-title">Chunked Prefill</div><p>把长 prompt 切 chunk，每个 step 拼一段 prefill + 多个 decode 进同一 batch，TPOT 抖动从几百 ms 降到几十 ms。</p></div>
<div class="qa-section"><div class="qa-section-title">PD 分离</div><p>物理拆两个集群：Prefill 节点专跑首 token，Decode 节点专跑生成；KV 通过 NVLink/RDMA 传输。可独立扩缩容，TTFT 和 TPOT 解耦。</p></div>
<div class="qa-summary">在线服务多用 chunked prefill；超大规模或 SLA 严苛用 PD 分离。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q4: 投机解码原理？为什么能加速且不损精度？</div>
<div class="qa-a">
<p><strong>核心：</strong>用便宜 draft 猜 K 个，大模型一次 forward 验证。</p>
<div class="qa-section"><div class="qa-section-title">原理</div><p>Draft 生成 K 个候选 token，大模型对 K+1 个位置并行 forward，按拒绝采样接受最长前缀，第一个被拒位置按 max(目标概率 − 草稿概率, 0) 归一化后补采。数学上等价于直接采样，无损。</p></div>
<div class="qa-section"><div class="qa-section-title">为何变快</div><p>在权重读取主导时，一次加载权重可验证多个候选。还需扣除草稿和验证成本。</p></div>
<div class="qa-section"><div class="qa-section-title">变体</div><p>Draft model（Llama-1B + 70B）；Medusa（多头预测，免 draft）；EAGLE（在 hidden state 上 draft，接受率高）；Lookahead（Jacobi 迭代）。</p></div>
<div class="qa-summary">用整轮耗时除以确认的输出数，再与直接生成每个 token 的时间比较。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q5: 设计 1k QPS、p99 TTFT &lt; 500ms 的 70B serving 集群</div>
<div class="qa-a">
<p><strong>核心：</strong>容量估算 + 分层架构 + SLO 拆分。</p>
<div class="qa-section"><div class="qa-section-title">容量</div><p>70B BF16 ≈ 140GB，TP=4 在 4×A100-80G 或 2×H100-80G 跑得动。假设输入 1k、输出 256，单实例 ~30 QPS，需要 ~40 实例 + 余量。</p></div>
<div class="qa-section"><div class="qa-section-title">分层</div><p>① 接入：LB + 鉴权 + 限流；② 路由：按 prefix hash 路由提高 cache 命中；③ 推理：vLLM 池，开 chunked prefill；④ 长 prompt 独立集群走 PD 分离；⑤ 监控 TTFT/TPOT/queue/preempt/cache hit。</p></div>
<div class="qa-section"><div class="qa-section-title">达成 p99 TTFT</div><p>chunked prefill 控 chunk size，限单 step token 预算；超长请求隔离独立队列；预留 20% headroom；prefix cache 命中干掉系统提示词的 prefill。</p></div>
<div class="qa-section"><div class="qa-section-title">容灾</div><p>多 AZ；权重持久化；KV 容量控制；慢节点剔除；金丝雀升级。</p></div>
<div class="qa-summary">设计题给分点：容量、SLO 拆分、瓶颈识别、可观测、容灾，缺一不可。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q6: vLLM、TensorRT-LLM、SGLang 怎么选？</div>
<div class="qa-a">
<p><strong>核心：</strong>workload + 硬件 + 团队能力三维决策。</p>
<div class="qa-section"><div class="qa-section-title">vLLM</div><p>普通在线生成可用其作为对照，观察分块预算、前缀复用与后端选择。</p></div>
<div class="qa-section"><div class="qa-section-title">TensorRT-LLM</div><p>在 NVIDIA 设备上，比较目标模型可用的优化后端与实际部署维护成本。</p></div>
<div class="qa-section"><div class="qa-section-title">SGLang</div><p>多轮问答可重点测前缀树复用、混合批次和重叠执行，另检查实际模型的专家并行后端。</p></div>
<div class="qa-section"><div class="qa-section-title">TGI</div><p>团队深度依赖 HF 生态、追求快速上线、性能要求不极致。</p></div>
<div class="qa-summary">先问场景再选引擎，benchmark 永远要在自己 workload 上跑。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q7: KV Cache 量化收益与风险？</div>
<div class="qa-a">
<p><strong>核心：</strong>显存换精度。</p>
<div class="qa-section"><div class="qa-section-title">收益</div><p>BF16→FP8 KV 显存减半，可翻倍 batch 或上下文长度；H100 attention kernel 原生支持 FP8。</p></div>
<div class="qa-section"><div class="qa-section-title">风险</div><p>长上下文（&gt;32k）累计误差放大；数学/代码任务敏感；动态范围大的层要 per-token / per-channel scale。</p></div>
<div class="qa-section"><div class="qa-section-title">工程要点</div><p>校准集覆盖目标分布；和 weight 量化一起评估；上线前用业务评测集卡精度回归。</p></div>
<div class="qa-summary">FP8 KV 是当前性价比最高的显存优化之一，但要做精度回归。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q8: MoE 推理瓶颈？EP 怎么部署？</div>
<div class="qa-a">
<p><strong>核心：</strong>路由不均 + all-to-all 通信。</p>
<div class="qa-section"><div class="qa-section-title">瓶颈</div><p>① 路由不均，热门专家拖累整 batch；② all-to-all 跨机带宽是上限；③ 显存 — 专家多激活少，纯 TP 让 GEMM 太小。</p></div>
<div class="qa-section"><div class="qa-section-title">部署</div><p>Attention 用 DP+TP，FFN/MoE 用 EP；DeepSeek-V3 671B 用 Attention DP=32 + EP=32。DeepEP 用 NVLink+IB 混合 all-to-all 比 NCCL 快 3x。</p></div>
<div class="qa-section"><div class="qa-section-title">优化</div><p>专家亲和路由、训练时 aux loss 均衡、热点专家冗余副本、计算与通信 overlap。</p></div>
<div class="qa-summary">MoE serving 是 2025-2026 AI Infra 核心战场，DeepSeek/Qwen/Mixtral 推动 EP 成熟。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q9: TTFT 高怎么排查？</div>
<div class="qa-a">
<p><strong>核心：</strong>从入口往后逐层切。</p>
<div class="qa-section"><div class="qa-section-title">路径</div><p>① 网关时延（trace 接入层）；② 队列等待（queue depth、是否 waiting）；③ Prefill 时长（输入长度、是否 chunk、是否被抢占）；④ KV 是否重算（recompute）；⑤ Prefix cache 是否命中；⑥ GPU 是否在做别的请求。</p></div>
<div class="qa-section"><div class="qa-section-title">指标</div><p><code>vllm:time_to_first_token_seconds</code>、<code>vllm:request_queue_time_seconds</code>、<code>vllm:num_preemptions_total</code>、<code>vllm:gpu_prefix_cache_hit_rate</code>。</p></div>
<div class="qa-summary">TTFT 排查 = 队列 + prefill + 抢占 + 缓存命中四件事。</div>
</div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q10: vLLM preempt-by-recompute vs preempt-by-swap？</div>
<div class="qa-a">
<p><strong>核心：</strong>显存不够时怎么腾位置。</p>
<div class="qa-section"><div class="qa-section-title">Recompute</div><p>丢 KV，恢复时重跑 prefill。简单、不占 CPU 内存；长 prompt 重算贵。</p></div>
<div class="qa-section"><div class="qa-section-title">Swap</div><p>KV 拷到 CPU pinned memory，恢复时拷回。长 prompt 友好；PCIe 带宽是瓶颈，CPU 内存要够。</p></div>
<div class="qa-section"><div class="qa-section-title">选择</div><p>比较双向搬运和未命中状态重算的实际耗时。vLLM v0.11.0 的 V1 常规抢占路径走重新排队和重算。</p></div>
<div class="qa-summary">理解状态机就理解了 vLLM 调度器一半。</div>
</div>
</div>

<div class="card card-m">
<h3>面试自查清单</h3>
<p>① PagedAttention 块管理与 CoW；② Continuous batching 状态机；③ Chunked prefill 与 PD 分离的取舍；④ Prefix cache / RadixAttention 命中机制；⑤ 投机解码原理与变体；⑥ TP/PP/EP/SP 切分与通信开销；⑦ KV 量化的精度风险；⑧ MoE 路由与 all-to-all 优化；⑨ vLLM scheduler 状态机与 preemption 策略；⑩ FlashAttention v3 在 H100 上的关键优化（warp specialization、TMA、async）；⑪ CUDA Graphs 在 decode step 的收益；⑫ 服务化指标体系与 SLO 分解；⑬ 千卡集群的请求路由、KV 迁移、容灾。</p>
</div>
