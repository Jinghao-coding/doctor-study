## 三条不同长度的请求，GPU 怎么一起算？

设 A 已算 5 个位置，B 已算 7 个，C 命中 4 个历史位置。调度器给 A、B 各 1 个新位置，给 C 4 个。为便于演算，按 A、B、C 顺序排，位置从 0 开始，采用普通全注意力、单卡、无投机路径。

```text
本批新输入       A5   B7   C4   C5   C6   C7
所属请求          0    1    2    2    2    2
各自在序列的位置  5    7    4    5    6    7
query_start_loc = [0, 1, 2, 6]
本轮后序列长度   = [6, 8, 8]
```

[GPUModelRunner._prepare_inputs](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/worker/gpu_model_runner.py#L923-L1082) 把新增位置排成紧凑的一维序列。`query_start_loc` 是每条请求的起点，最后再加总长度。C 对应区间 `[2,6)`。线性层可以一起计算这 6 行。注意力后端根据序列边界、位置、块表和因果约束读取历史，C 不会看到 A 或 B 的内容。

## 三张表各回答一个问题

| 元数据 | 解释 | 例子 |
|---|---|---|
| query_start_loc | 这批新输入的哪些行属于 C？ | 第 2、3、4、5 行，从 0 编号 |
| block_table | C 的历史逻辑块分别存在哪里？ | C 的块表为 [7, 2]，前 4 个位置在块 7 |
| slot_mapping | 新生成的每行 K、V 应写到哪里？ | C 的新位置全部写入块 2 的四个槽 |

设每块 4 格，A 的块表为 `[1, 5]`，B 为 `[3, 8]`，C 为 `[7, 2]`。用 [BlockTable.compute_slot_mapping](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/worker/block_table.py#L106-L113) 中的单设备逻辑手算。

```python
def slot(table, position, block_size=4):
    logical, offset = divmod(position, block_size)
    return table[logical] * block_size + offset

assert slot([1, 5], 5) == 21
assert slot([3, 8], 7) == 35
assert [slot([7, 2], i) for i in range(4, 8)] == [8, 9, 10, 11]
```

因此这 6 行的写入槽是 `[21, 35, 8, 9, 10, 11]`。物理槽按分配结果跳跃。内核仍可用逻辑位置计算因果关系。这里的槽号只标识 token 的存储位置，具体字节地址还取决于层、头、数据类型和后端布局。

## 有六行输出，为什么不能采六个字？

普通生成只关心每条序列本次末尾的分数。[选择隐藏状态](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/worker/gpu_model_runner.py#L1067-L1107) 用各段终点减一，得到 `[0, 1, 5]`。[计算 logits 并采样](https://github.com/vllm-project/vllm/blob/v0.11.0/vllm/v1/worker/gpu_model_runner.py#L2327-L2368) 后，若 C 的提示词有 10 个 token，算到位置 7 还差两个。这个中间片段的采样结果不能交给用户，新增的 KV 却要留下。

<div class="qa" onclick="this.classList.toggle('open')">
<div class="qa-q">Q：为什么分块不会把长问题切成几段互不相关的短问题？</div>
<div class="qa-a"><p>切开的是一次调度提交的工作量。C 下次从位置 8 继续，用块表找到前 8 个位置的 KV。只要位置、上下文和因果可见性保持一致，模型仍在处理同一条序列。</p></div>
</div>
