<div class="card card-m">
<h3>FlashAttention V1 的三个特性</h3>
<table>
<tr><th>特性</th><th>含义</th></tr>
<tr><td>Fast（IO-Awareness）计算快</td><td>它没有减少总计算量（FLOPs），而是发现卡点不在算力而在显存读写。通过分块计算（tiling）和核函数融合（kernel fusion）降低对 HBM 的访问次数，从而加快整体速度。这种思路被称为 IO-Awareness。</td></tr>
<tr><td>Memory-Efficient 省显存</td><td>标准 attention 前向要计算并保存 N×N 注意力矩阵，反向再读取做梯度，造成 O(N²) 存储压力。FlashAttention 用 online softmax 避开保存完整矩阵，把存储压力降到 O(N)。</td></tr>
<tr><td>Exact 精确</td><td>之前的加速方法（如稀疏 attention）是近似，结果不等于标准 attention。它计算相同的稠密注意力，浮点舍入可能有差异。</td></tr>
</table>
<div class="qa-summary">面试口径：FlashAttention 不减少计算量，而是减少 HBM 读写；它是精确的，不是近似的；核心手段是分块 + online softmax + kernel fusion。</div>
</div>

<div class="card card-d">
<h3>标准 Attention vs FlashAttention V1 复杂度对比</h3>
<table>
<tr><th>指标</th><th>标准 Attention</th><th>FlashAttention V1</th></tr>
<tr><td>计算复杂度</td><td colspan="2">两者相同，均为 $O(N^2 d)$</td></tr>
<tr><td>IO 复杂度</td><td>$O(Nd + N^2)$</td><td>$O\!\left(\dfrac{N^2 d^2}{M}\right)$（M 为 SRAM 大小，通常更小）</td></tr>
<tr><td>显存占用</td><td>$O(N^2)$</td><td>$O(N)$</td></tr>
</table>
<p>关键差别：计算量没变，但 FlashAttention 通过分块让中间矩阵不落 HBM，把 IO 和显存占用都显著降低。当 SRAM 容量 M 越大，需要的 HBM 访问越少。</p>
</div>

<div class="card card-s">
<h3>FlashAttention V2 的三点改进</h3>
<ul>
<li><strong>置换内外循环位置</strong>，同时减少非矩阵乘（non-matmul）的计算量——GPU 上非矩阵乘运算吞吐远低于矩阵乘，减少它能提速。</li>
<li><strong>优化 thread blocks 的并行化</strong>：新增 seq_len 维度的并行，让 SM 利用率尽量打满（与内外循环置换配套）。</li>
<li><strong>优化 block 内部 warp 级别的工作模式</strong>：尽量减少 warp 间通讯和读取 shared memory 的次数。</li>
</ul>
</div>

<div class="card card-m">
<h3>KV 空间不足时，运行中的请求如何继续？</h3>
<p>新请求可以等。正在生成的请求需要不断追加 KV，如果下一块申请失败，调度器可能必须腾出空间。以 <a href="https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/sched/scheduler.py#L254-L288">vLLM v0.11.0 的 V1 调度器</a>为例，它会释放选中请求持有的块，把计算进度重置并放回等待队列。普通先来先服务和显式优先级策略的选择规则不同。</p>
<p>恢复时用保留的输入和输出 token ID 重建状态。前缀仍能命中就能少算一部分。多个请求引用同一块时，只有最后一份引用释放后该块才重新可用。</p>
</div>

<div class="card card-s">
<h3>早期换出策略和重算的成本</h3>
<p>换出把 KV 从设备搬到主机，恢复时再搬回，成本取决于字节量、主机容量以及可用链路带宽。重算则消耗模型执行时间。估算比较时要扣除可复用的前缀，并考虑传输能否重叠。上面的 V1 抢占路径使用重算，不能根据早期换出设计假定它会自动比较两种代价。</p>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q: LLM 推理有什么瓶颈？</div>
<div class="qa-a"><p>从算子看：decode 阶段主要算子是 GEMV（矩阵×向量），属于 memory-bound，受限于显存带宽而非算力。从内存容量看：大的 KV cache、长上下文和复杂解码算法都吃显存，KV cache 容量往往决定能并发多少请求。所以推理优化既要降低带宽压力（量化、GQA/MQA、KV cache 量化），也要提高显存利用率（PagedAttention）。</p></div>
</div>

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q: vLLM swapping 和 recomputation 怎么选？</div>
<div class="qa-a"><p>若需要搬出再搬回 1 GiB 状态，单向有效带宽 25 GB/s，完全串行的两次传输约 86 ms。拿这个时间和未命中部分的重算时间比较，才能判断哪种方案划算。还要先确认部署版本和后端实际支持哪条路径。</p></div>
</div>
