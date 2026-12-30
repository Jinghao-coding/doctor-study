<div id="lab"><h2>用户说“生成卡了”，先看卡在哪个时间点</h2></div>

一次回放得到首个有效 token 的时间为 120 ms，接下来四个在 140、160、300、320 ms 到达。所有时间都从客户端发出请求计时。

| 指标 | 手算 | 暴露的问题 |
|---|---|---|
| TTFT，首 token 延迟 | 120 ms | 等到首次有效输出有多久 |
| ITL，相邻 token 间隔 | 20、20、140、20 ms | 第三次间隔有明显停顿 |
| TPOT，单请求平均后续 token 耗时 | (320 − 120) / 4 = 50 ms | 平均值掩盖了 140 ms 的停顿 |
| 端到端延迟 | 320 ms，假设最后输出即完成 | 用户等完整结果的时间 |

只生成一个 token 时没有后续间隔，不能把 TPOT 填成零。流式协议可能把多个 token 合成一个数据包，也可能先发角色信息。客户端只看到包时就报告包间隔，要测逐 token 间隔需服务端或逐 token 时间戳。多个请求一起统计时，所有间隔的 P95 和各请求 TPOT 的 P95 含义不同。

```python
def latency_ms(sent, arrivals):
    first, *rest = arrivals  # 只传成功且至少一个有效 token 的记录
    gaps = [b - a for a, b in zip(arrivals, rest)]
    mean = sum(gaps) / len(gaps) if gaps else None
    return first - sent, gaps, mean

assert latency_ms(0, [120, 140, 160, 300, 320]) == (120, [20, 20, 140, 20], 50)
assert latency_ms(0, [65]) == (65, [], None)
```

## 实验 A：让正在生成的用户碰到一个长文档

用固定模型和分词器，先预热，准备 8 条短输入、长输出的流式请求。在固定时间插入一条 8192 token 的文档，检查插入时活跃请求数。保留同样的到达时间和采样参数，不要让客户端等上一条结束才发下一条。每组另跑一次不插文档的对照。若经常提前结束，预先调整输入或输出限制，并报告实际生成长度。

下面是两套独立环境的启动示例。`MODEL` 指向与版本兼容的本地模型，允许的上下文需覆盖输入和输出。分别使用同一张空闲卡，逐次运行，预留 KV 空间。设备不足时缩短文档并保留对照。

```bash
# vLLM v0.11.0 的 V1 路径，分别测试 512 和 2048
vllm serve "$MODEL" --host 127.0.0.1 --port 8000 \
  --enable-chunked-prefill --max-num-batched-tokens 512 --max-num-seqs 16
```

```bash
# SGLang v0.5.5，固定分块大小，下一组仅追加 --enable-mixed-chunk
python -m sglang.launch_server --model-path "$MODEL" \
  --host 127.0.0.1 --port 8000 --chunked-prefill-size 512
```

两组各自做单变量比较。vLLM 改单轮总预算，SGLang 保持分块配置不变只切换混合。不要把两个 512 当成同一个控制量。用新输入避免前缀复用干扰，打印实际 token 数，确认日志中的生效配置与后端。参数见 [vLLM 参数实现](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/engine/arg_utils.py) 和 [SGLang 参数实现](https://github.com/sgl-project/sglang/blob/v0.5.5/python/sglang/srt/server_args.py)。

**分别记录老用户和新用户。** 老用户看插入前后窗口的 ITL 分布，新文档看 TTFT。对每组重复回放，报告样本数和多次结果的波动。另记每秒完成且同时满足延迟要求的请求数、超时和失败。小样本先看逐次原始记录，再扩大样本估计尾部。

## 实验 B：只改变公共前缀的位置

先让一条长文档运行完成，再发同一文档、不同结尾的问题。对照组把唯一编号移到文档开头。核对分词后公共前缀长度，固定请求长度和总输入量。冷、热状态分开测，避免把模型首次编译也算成缓存收益。比较实际新算输入量、首字延迟、排队时间和解码间隔。

## 从服务指标定位到内核

| 现象 | 下一项证据 | 对照动作 |
|---|---|---|
| TTFT 高，运行时间正常 | 等待队列、排队时长和活跃序列上限 | 减少到达率，保持输入形状 |
| ITL 尖峰和长输入同时出现 | 每轮 token 数、预填充与解码混合情况 | 回放实验 A，记录新请求是否变慢 |
| KV 占用高且反复抢占 | 可用容量、输出长度和重算输入量 | 降并发，观察成功吞吐能否恢复 |
| GPU 时间线上有大片空白 | CPU 线程、同步操作、设备拷贝 | 比较普通执行和图重放，检查阻塞点 |
| GPU 一直忙，吞吐仍低 | 最耗时内核的显存读写与计算吞吐 | 扫批大小、上下文长度，检验带宽假设 |

vLLM v0.11.0 的 [metrics 源码](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/metrics/loggers.py#L251-L281) 以 token 计前缀查询和命中。相同时间窗取两个计数器增量之比，分母为零时记为无样本。延迟直方图区分 [ITL 和请求平均 TPOT](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/metrics/loggers.py#L401-L430)。整机用 [Nsight Systems](https://docs.nvidia.com/nsight-systems/UserGuide/index.html) 看 CPU 与 GPU 时间线，再用 [Nsight Compute](https://docs.nvidia.com/nsight-compute/ProfilingGuide/index.html) 分析选定内核。采集会扰动性能，最终数字用关闭分析器的回放复核。
