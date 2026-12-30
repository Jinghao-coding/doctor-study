## 下一轮还没拿到 token，CPU 能先排吗？

假设每轮 GPU 用 4 ms，CPU 需要 1 ms 处理上一批结果并准备工作。完全串行时每轮要 5 ms。如果依赖允许，稳态下 CPU 的部分工作可以藏进 GPU 的 4 ms 里。首轮启动、末轮排空和必须等结果的操作仍有代价。

```text
普通循环     准备 0 → GPU 0 → 处理 0 → 准备 1 → GPU 1 → 处理 1
重叠示意     提交 0 → 提交 1 → 处理 0 → 提交 2 → 处理 1
设备顺序              GPU 0  → GPU 1  → GPU 2
```

第二行描述主机的提交与处理顺序。GPU 上同一条序列的下一步仍依赖上一步的结果。可以先准备批次结构，真正做词嵌入之前必须拿到正确的 token。

## SGLang v0.5.5 怎样表达“稍后才知道的值”？

1. [event_loop_overlap](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L977-L1002) 先选当前批、提交执行，把批次副本和结果放入队列。随后取出上一批的结果，检查终止条件并准备输出。
2. [run_batch](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L1974-L2002) 为批内结果申请 future 索引。普通路径可用负索引代表尚未返回主机的 token。这个负数是引用，不能拿去查词表。
3. 在前向流中，`resolve_future` 把输入中的占位引用换成之前产生的设备结果，工作进程再运行模型。普通即时采样路径通过 `store_to_map` 保存输出，结果还能异步复制给 CPU。延迟采样路径另有处理。
4. [处理预填充结果](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler_output_processor_mixin.py#L96-L129) 或[解码结果](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler_output_processor_mixin.py#L355-L385)时，活跃请求继续，完成的请求释放相应引用。由于有在途批次，取消、已结束请求和缓存释放都要考虑执行顺序。

这和 CUDA Graph 可以同时存在。前者让主机工作和设备执行重叠，后者减少向设备发起一串操作的成本。它们都无法消除同一条请求的自回归依赖。

## 预计还能放下，实际生成却比预期长了怎么办？

例如两条请求最大输出各为 1000，但准入时根据历史行为只为其剩余增长预留了一部分预算。如果它们恰好都写得很长，下一轮就可能没有足够的空槽。

[update_running_batch](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/scheduler.py#L1901-L1935) 先检查解码所需空间，不足时触发 `retract_decode`，把可恢复的请求放回等待队列，并更新未来增长的估计。普通非投机分支会[排序后从末尾移除](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_batch.py#L1458-L1516)，先考虑已生成较少的请求，同样长时优先移出原始输入更长的请求。

[释放路径](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/managers/schedule_batch.py#L1530-L1544) 会避免立即把这批新释放的状态又插进树，按需淘汰可回收数据并重置请求。重入时通过已有输入和输出 ID 重新查树、补齐计算。特殊的分离部署和投机路径有各自的处理。

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：反复撤回是否说明应该调大并发？</div>
<div class="qa-a"><p>先看已保护与可淘汰的容量、实际输出长度和退回次数。若长输出使预留持续不足，再加并发可能产生更多重算。先降低同时活跃的请求数或更保守地估计未来用量，比较尾延迟与成功吞吐。</p></div>
</div>
