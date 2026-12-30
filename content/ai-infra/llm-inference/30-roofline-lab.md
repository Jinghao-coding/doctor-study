<div id="roofline"><h2>算力翻倍，为什么每个字仍要等十几毫秒？</h2></div>

把一轮工作想成两件事。计算单元要做 F 次浮点运算，显存要传输 D 字节。峰值算力记为 P，峰值带宽记为 B。即使两件事可以完美重叠，也至少需要较慢的那一项所用的时间。

```text
计算时间下界 = F / P          访存时间下界 = D / B
整轮时间下界 ≥ max(F / P, D / B)
每字节运算次数 F / D 越低，越容易先碰到带宽上限。
```

这就是 Roofline（屋顶线模型）的直觉。假设有张卡提供 200 TFLOP/s 和 1 TB/s，分界点是每字节 200 次运算。拿一层权重只用一次时，FP16 每读 2 字节做一次乘加，约 1 FLOP/字节。批内复用 32 次，理想情况下这部分能达到 32 FLOP/字节。

## 把同一批请求放到不同的卡上

用一个简化的稠密模型做估算。每步用到 70 亿个线性层参数，约 14 GB 权重。每个请求每步约 14 GFLOP 的线性层计算。缓存按 32 层、8 个 KV 头、每头 128 维、K 和 V 各 2 字节计算，每个历史 token 占 `32 × 8 × 128 × 2 × 2 = 131072` 字节，即 128 KiB。

<div class="card card-m" data-lab="roof">
<link rel="stylesheet" href="../../../assets/inference-lab.css">
<h3>解码一轮要搬多少数据？</h3>
<p><label>同批请求数 <select name="batch"><option>1</option><option>8</option><option>32</option><option>64</option></select></label>　<label>每条历史长度 <select name="context"><option>1024</option><option selected>8192</option><option>32768</option></select></label></p>
<p><label>带宽（TB/s） <select name="bw"><option>1</option><option>2</option><option>3</option></select></label>　<label>算力（TFLOP/s） <select name="peak"><option>100</option><option selected>200</option><option>400</option></select></label></p>
<div data-result aria-live="polite"></div>
</div>
<script defer src="../../../assets/inference-lab.js"></script>

按十进制 GB 和 TB 换算带宽，1 GiB 约为 1.074 GB。假设各请求前缀不同、整批只读一遍权重，每个历史 KV 元素从显存读一次。计算项只计线性层，忽略注意力计算、激活、写入、启动和通信。假定容量足够，结果是模型估算，不能当作实测延迟。

**先把并发从 1 改到 32。** 历史长度 8192 时，一条历史正好占 1 GiB。32 条就要扫描约 34.36 GB，已经超过 14 GB 权重。现在即便权重读流量减半，总读量也只从 48.36 降到 41.36 GB。此时再研究 KV 压缩更有价值。相反，在短上下文、小批量下，权重量化可能更划算。

## 换卡到底该测哪几项？

| 对照实验 | 固定什么 | 如果预期落空 |
|---|---|---|
| V100 与 A100 比单路生成 | 同一模型、FP16、输入长度、后端尽量一致，两卡均能容纳 | 看实际显存带宽、内核间空档、是否出现额外拷贝 |
| 比长输入预填充 | 固定总输入 token、禁用前缀复用，再对比各自最佳实现 | 看矩阵形状、注意力内核、低精度路径是否生效 |
| 比多卡扩展 | 单机与跨机分开，记录 GPU 拓扑和并行度 | 看每层集合通信的等待时间、慢卡和链路争用 |
| 换到其他加速器 | 固定精度要求、输入和输出质量，分别报告冷启动与稳态 | 查不支持的算子是否回退、数据布局转换、主机同步 |

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：算力加倍几乎没用，带宽加倍就一定快一倍吗？</div>
<div class="qa-a"><p>也不一定。带宽只影响访存耗时。比如原来 10 毫秒里 6 毫秒是可加速的访存，其余 4 毫秒串行不变，理想结果仍是 7 毫秒。还要确认合并访存、并行度和缓存命中是否允许用满带宽。</p></div>
</div>
<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：一批 8 条请求花了 16 毫秒，每条只等 2 毫秒吗？</div>
<div class="qa-a"><p>一轮同时给 8 人各发一个 token，每个人仍等了约 16 毫秒。2 毫秒是把整轮成本摊给每个输出 token 的结果，对应总吞吐 500 token/s。</p></div>
</div>

参考 [NVIDIA 算术强度与瓶颈](https://docs.nvidia.com/deeplearning/performance/dl-performance-gpu-background/index.html)、[GQA 如何减少 KV 头](https://arxiv.org/abs/2305.13245)。
