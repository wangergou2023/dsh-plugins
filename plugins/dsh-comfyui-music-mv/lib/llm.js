import { randomUUID } from 'node:crypto';

export function text(lines) {
  return { lines: (lines || []).filter((l) => l !== '' && l !== undefined && l !== null) };
}

export function hostMessages(systemText, userText) {
  const list = [];
  if (systemText) {
    list.push({ id: randomUUID(), role: 'system', content: [{ type: 'text', text: systemText }], source: { kind: 'system-prompt' } });
  }
  list.push({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } });
  return list;
}

/**
 * 一轮流式收集：正文 + 结尾的错误原因。
 * 注意：模型不支持某个 reasoningEffort 时**不会抛异常**，而是发一个
 * `{type:'finish', reason:{kind:'error', failure:{code:'UNSUPPORTED_REASONING_EFFORT'}}}`
 * 然后正文是空的 —— 所以必须把 finish 里的 failure 收下来，不能只看有没有异常。
 */
async function consume(llm, request) {
  let out = '';
  let failure = null;
  let finishKind = '';
  let usage = null;
  const streamed = new Set();
  for await (const chunk of llm.stream(request)) {
    if (!chunk) continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      out += chunk.text;
      streamed.add(chunk.index);
    } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
      if (!streamed.has(chunk.index)) out += chunk.block.text;
    } else if (chunk.type === 'usage') {
      usage = chunk.usage || chunk;
    } else if (chunk.type === 'finish') {
      const reason = chunk.reason || {};
      finishKind = reason.kind || '';
      if (reason.kind === 'error') failure = reason.failure || { message: '模型返回错误' };
    }
  }
  return { out: out.trim(), failure, finishKind, usage };
}

/** 一口气取回 LLM 正文（兼容 text-delta 与 block-end 两种下发方式；自动降级 reasoningEffort）。 */
export async function llmText(ctx, system, user, options = {}) {
  let llm;
  try { llm = ctx.get('llm'); } catch { llm = undefined; }
  if (!llm || typeof llm.stream !== 'function') throw new Error('宿主没有可用的模型服务（llm）');

  let selection;
  try {
    const service = ctx.get('agentDefaultModel');
    const current = service && typeof service.currentSelection === 'function' ? service.currentSelection() : undefined;
    if (current && typeof current.provider === 'string' && typeof current.model === 'string') selection = current;
  } catch { /* 走默认 */ }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 180000);

  const base = {
    messages: hostMessages(system, user),
    maxTokens: options.maxTokens || 3000,
    signal: controller.signal,
  };
  if (selection) { base.provider = selection.provider; base.model = selection.model; }

  // 默认先不写 reasoningEffort（最兼容）；正文为空就加倍额度再试，最后给一个大额度兜底。
  // 背景：autodl 的 DeepSeek-V4.1-Flash-1017 不认任何 reasoningEffort，推理会把小额度吃光
  // （finish=max-tokens、正文空），只能靠更大的 maxTokens 让它推理完还有余量写正文。
  const wanted = options.reasoningEffort;
  const baseTokens = options.maxTokens || 3000;
  const ladder = [baseTokens, Math.min(16000, baseTokens * 2), 24000];
  const plans = [];
  for (const tokens of ladder) {
    if (plans.some((p) => p.opts.maxTokens === tokens)) continue;
    plans.push({ label: tokens === baseTokens ? 'plain' : 'plain/' + tokens, opts: tokens === baseTokens ? {} : { maxTokens: tokens } });
  }
  if (wanted && wanted !== 'off') plans.push({ label: 'effort=' + wanted, opts: { reasoningEffort: wanted } });

  const attempts = [];
  let result = null;
  try {
    for (let i = 0; i < plans.length; i += 1) {
      const plan = plans[i];
      const request = { ...base, ...plan.opts };
      const got = await consume(llm, request);
      attempts.push({
        label: plan.label,
        out: got.out.length,
        finish: got.finishKind,
        tokens: got.usage ? got.usage.totalTokens || got.usage.outputTokens || 0 : 0,
        failure: got.failure ? got.failure.code || got.failure.message || 'error' : '',
      });
      result = got;
      if (got.out) break;
    }
  } finally {
    clearTimeout(timer);
  }

  if (!result || !result.out) {
    const trail = attempts
      .map((a) => a.label + '(空' + (a.finish ? ',finish=' + a.finish : '') + (a.tokens ? ',tokens=' + a.tokens : '') + (a.failure ? ',失败=' + a.failure : '') + ')')
      .join(' → ');
    if (result && result.failure && result.failure.message) {
      throw new Error('模型报错：' + result.failure.message + (trail ? '｜尝试：' + trail : ''));
    }
    throw new Error('模型没有返回正文（可能推理占满了额度）' + (trail ? '｜尝试：' + trail : ''));
  }
  return { text: result.out, model: selection ? selection.model : 'default' };
}

/** 从模型输出里抠出第一个完整的 JSON 对象（容忍 ```json 围栏、前后废话）。 */
export function extractJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const candidates = [text.replace(/^```[a-zA-Z]*\s*/, '').replace(/```[\s\S]*$/, ''), text];
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    if (start < 0) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i += 1) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(candidate.slice(start, i + 1)); } catch { break; }
        }
      }
    }
  }
  return null;
}

/**
 * 要 JSON 的调用走这里：正文为空由 llmText 的阶梯兜；JSON 被截断（正文有但括号没闭合）
 * 就翻倍额度重问——重推理的模型很容易把输出预算烧在推理上，最后只吐出半个 JSON。
 */
export async function llmJson(ctx, system, user, options = {}) {
  const base = options.maxTokens || 4000;
  const budgets = [];
  for (const tokens of [base, Math.min(20000, base * 2), 24000]) {
    if (!budgets.includes(tokens)) budgets.push(tokens);
  }
  const what = options.what || '模型输出';
  let lastError = null;
  for (let i = 0; i < budgets.length; i += 1) {
    const got = await llmText(ctx, system, user, { ...options, maxTokens: budgets[i] });
    if (!got.text) continue;
    const data = extractJson(got.text);
    if (data) return { data, raw: got.text, maxTokens: budgets[i] };
    lastError = new Error(what + '不是合法 JSON（被截断了，额度 ' + budgets[i] + '）：' + got.text.slice(0, 300));
  }
  throw lastError || new Error(what + '为空');
}

export function friendlyError(error) {
  const raw = String((error && error.message) || error || '');
  const hint = (t) => `${t}｜原始信息：${raw.replace(/\s+/g, ' ').slice(0, 500)}`;
  if (/out of memory|not enough memory|allocation on device/i.test(raw)) {
    return hint('显存不足：把「像素」降到 0.3–0.4、镜头时长降到 5 秒，或减少镜头数');
  }
  if (/UNSUPPORTED_REASONING_EFFORT/i.test(raw)) {
    return hint('当前模型不接受 reasoningEffort=off（换模型或在设置里换默认模型）');
  }
  if (/prompt outputs failed validation|node_errors/i.test(raw)) {
    return hint('工作流校验失败：多半是素材没进 ComfyUI 的 input 目录，或参数越界');
  }
  if (/no such file|file not found|not in input|cannot find/i.test(raw)) {
    return hint('素材找不到：参考图/音频/视频必须先上传到 ComfyUI 的 input 目录');
  }
  if (/cuda/i.test(raw)) return hint('CUDA 报错：可先重启 ComfyUI 再试');
  if (/超时|timeout/i.test(raw)) return hint('等待超时：任务可能还在跑，去 ComfyUI 队列看一眼');
  return raw.slice(0, 800) || '未知错误';
}

/* ---------------------------- 任务存储 ---------------------------- */
