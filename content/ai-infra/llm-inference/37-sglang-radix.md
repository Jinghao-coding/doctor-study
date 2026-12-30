<div id="radix"><h2>相同的文档，两次问法只差最后几句</h2></div>

假设已经算好 `ABCDEF`，物理 KV 槽依次为 `[21, 8, 9, 17, 3, 40]`。现在新问题是 `ABCDXY`。以普通全注意力、每页一个 token、相同模型和额外标识为例。字母代表分词后的编号。

```text
原来    根 ── ABCDEF [21, 8, 9, 17, 3, 40]

查找    根 ── ABCD [21, 8, 9, 17] ── EF [3, 40]

插入    根 ── ABCD [21, 8, 9, 17] ┬── EF [3, 40]
                                    └── XY [12, 6]
```

压缩前缀树（Radix Tree）把连续、没有分叉的路径合在一个节点里。[查找](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L563-L586) 发现前 4 个相同、后面分叉，就在中间[拆节点](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L588-L605)。这里只切分 token 序列和槽位索引。**不会为了拆树，重新复制所有层的 K、V 张量。** 新分支的 KV 等 XY 真正算出来后才有。

## 树、请求表和 KV 池各存什么？

| 结构 | 用上面的请求读一遍 |
|---|---|
| RadixCache | 按 token 前缀查到 ABCD 对应的索引和最后命中的树节点 |
| ReqToTokenPool | 假设新请求占第 5 行，这一行前六项变为 [21, 8, 9, 17, 12, 6] |
| KV 分配器 | 负责哪些槽可分配、哪些可回收，新后缀向它申请位置 |
| 实际 KV 池 | 各层的 K、V 张量。注意力后端根据索引取数并写入新位置 |

[Req.init_next_round_input](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_batch.py#L716-L741) 用原始输入加已有输出组成 `fill_ids`，查前缀得到 `prefix_indices`。两者长度之差就是需要继续计算的 `extend_input_len`。随后由[请求表](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/memory_pool.py#L79-L116)和[各层 KV 存储](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/memory_pool.py#L554-L595)把逻辑位置接到真实张量上。

<div class="card card-m" data-lab="prefix">
<h3>同一段历史，能省下多少次新计算？</h3>
<p>旧缓存包含 12 个连续位置。新请求从头开始与它相同，超出公共部分后分叉。只考虑普通本地完整页，无额外概率输出。绿色为复用，蓝色为新算。格子间的宽空隙对应块或页的边界。</p>
<p><label>新输入长度 <select name="length"><option>8</option><option>9</option><option selected>12</option><option>13</option></select></label>　<label>共同前缀上限 <select name="shared"><option>0</option><option>4</option><option selected>7</option><option>8</option><option>12</option></select></label></p>
<p><label>vLLM 块长 <select name="block"><option>2</option><option selected>4</option></select></label>　<label>SGLang 页长 <select name="page"><option selected>1</option><option>2</option><option>4</option></select></label></p>
<div data-result aria-live="polite"></div>
</div>

这些是演示粒度，具体后端对块长和页长有自己的约束。两种实现都先保留产生末位输出所需的位置，再按粒度取整。共同前缀长 7，块长 4 可复用 4 个，页长 1 可以复用 7 个。将两边都设成 4，差异就消失了。[SGLang 页对齐](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L297-L316) 与 [vLLM 命中上限](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/core/kv_cache_manager.py#L172-L184) 可交叉核对。

## 为什么有时刚算出来的槽又被释放了？

如果两个请求近乎同时进入，查找时都没发现对方的后缀，可能分别算出了两份相同 KV。第一个先插入树，第二个插入时发现已有更长的共享路径。[cache_unfinished_req](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/mem_cache/radix_cache.py#L425-L453) 会释放重复的槽，重新匹配，并把请求表对应区间改指树中已有的位置。页尾暂时不够一页的部分还需要单独跟踪。

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：为什么文字里出现同样的代码片段，却未必可以复用？</div>
<div class="qa-a"><p>普通因果模型里的代码片段已经受前面内容影响。只有从开头连续一致、额外标识兼容并且缓存还在，才能沿树找到可复用的状态。把每次都变的时间戳放在长文档前面，可能使整个长前缀失效。</p></div>
</div>
