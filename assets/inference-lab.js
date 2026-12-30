// Tiny deterministic examples. The assumptions and units live beside each control.
(() => {
  function band(total, reused, added, pageSize = 0) {
    const strip = document.createElement('div');
    strip.className = 'token-band';
    strip.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < total; i++) {
      const cell = document.createElement('span');
      cell.className = i < reused ? 'reused' : i < reused + added ? 'added' : 'unused';
      if (pageSize && i && i % pageSize === 0) cell.classList.add('boundary');
      strip.append(cell);
    }
    return strip;
  }

  function roof({batch, context, peak, bw}) {
    const kv = batch * context * 131072 / 1e9;
    const compute = batch * 14 / peak;
    const memory = (14 + kv) / bw;
    return [
      '读权重 14 GB，读历史 KV ' + kv.toFixed(2) + ' GB。' +
        (kv > 14 ? '历史 KV 占更多流量。' : '权重占更多流量。'),
      '线性层计算至少 ' + compute.toFixed(3) + ' ms，读数据至少 ' +
        memory.toFixed(2) + ' ms。两者取大，整轮至少 ' + Math.max(compute, memory).toFixed(2) + ' ms。'
    ];
  }

  function budget({budget, active, hit}) {
    const available = budget - active;
    if (available <= 0) {
      return ['旧请求用完单轮预算。只要这些请求一直排在前面，C 就无法推进。'];
    }
    const rounds = [];
    let round = 0;
    for (let done = hit; done < 10;) {
      const take = Math.min(available, 10 - done);
      const strip = band(10, done, take);
      done += take;
      rounds.push('第 ' + (++round) + ' 轮　新算 ' + take +
        ' 个，已有 ' + done + ' / 10' + (done === 10 ? '，得到首个输出。' : ''), strip);
    }
    return rounds;
  }

  function prefix({length, shared, block, page}) {
    const limit = Math.min(shared, length - 1);
    function line(label, size) {
      const hit = Math.floor(limit / size) * size;
      return [label + '　复用 ' + hit + '，新算 ' + (length - hit) + ' 个 token',
        band(length, hit, length - hit, size)];
    }
    return ['留出末位后，最多可复用 ' + limit + ' 个位置，再按整块或整页对齐。',
      ...line('vLLM', block), ...line('SGLang', page)];
  }

  const examples = {roof, budget, prefix};
  document.querySelectorAll('[data-lab]').forEach(box => {
    const evaluate = examples[box.dataset.lab];
    if (!evaluate) return;
    const output = box.querySelector('[data-result]');
    const render = () => {
      const fields = {};
      box.querySelectorAll('select').forEach(el => { fields[el.name] = Number(el.value); });
      output.replaceChildren(...evaluate(fields).map(line => {
        if (typeof line !== 'string') return line;
        const row = document.createElement('p');
        row.textContent = line;
        return row;
      }));
    };
    box.addEventListener('change', render);
    render();
  });
})();

// Open a linked lesson through the same controls as a manual tab switch.
function openInferenceLesson() {
  const target = document.getElementById(location.hash.slice(1));
  const lesson = target?.closest('.subtab-panel');
  if (!lesson) return;
  const panel = lesson.closest('.tab-panel');
  document.getElementById(panel.getAttribute('aria-labelledby')).click();
  document.getElementById(lesson.getAttribute('aria-labelledby')).click();
  panel.scrollIntoView({block: 'start'});
}
window.addEventListener('hashchange', openInferenceLesson);
document.addEventListener('DOMContentLoaded', openInferenceLesson);
