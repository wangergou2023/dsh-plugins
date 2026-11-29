/**
 * 首尾帧生视频（MiniMax H3 i2v）的核心：把参数注入模板，产出可 POST /prompt 的 API JSON。
 *
 * 与 ref2va 的差别（MV 插件两套并存，面板上选「视频引擎」）：
 * - i2v：只吃首帧 + 可选尾帧，**没有参考图、没有音频**；首帧是硬约束，画面第 1 帧就是这张图。
 * - ref2va：最多 9 张参考图 + 3 段音频，能锁身份、能对口型，但首帧只是"参考"。
 *
 * MV 用 i2v 的理由：接缝。上一镜的尾帧可以直接写成下一镜的静帧，
 * 上一镜停在哪、下一镜就从哪开始，切点零误差；代价是没有口型（用户已确认不需要）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyModelOverrides } from './models.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW_DIR = path.join(HERE, '..', 'workflows');

export async function loadSpec() {
  const api = JSON.parse(await fs.readFile(path.join(WORKFLOW_DIR, 'minimax_h3_i2v.api.json'), 'utf8'));
  const slots = JSON.parse(await fs.readFile(path.join(WORKFLOW_DIR, 'minimax_h3_i2v.slots.json'), 'utf8'));
  return { template: api, slots };
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * H3 的视频长度必须是 17n+5 帧。
 * 5 秒 → 120 帧 → 对齐 124；这个函数与模板里的 ComfyMathExpression 完全等价。
 */
export function framesForSeconds(seconds) {
  const n = Math.max(5, Math.round(Number(seconds) * 24));
  return n + (5 - (n % 17)) % 17;
}

/** 把调用参数注入模板。summary 只用于回显。 */
export async function buildPrompt(opts = {}) {
  const spec = await loadSpec();
  const knobs = spec.slots.knobs;
  const targetId = spec.slots.target;
  const prompt = JSON.parse(JSON.stringify(spec.template));
  if (!prompt[targetId]) throw new Error(`模板缺少目标节点 ${targetId}（MiniMaxH3ImageToVideo）`);

  const text = String(opts.prompt || '').trim();
  if (!text) throw new Error('prompt 不能为空：这里描述"从首帧到尾帧之间发生了什么"');
  prompt[targetId].inputs.prompt = text;

  // 首帧必填：没有首帧就不是首尾帧生视频，直接拦下来，不要让 ComfyUI 拿占位图去跑。
  const first = String(opts.firstFrame || '').trim();
  if (!first) throw new Error('缺少 firstFrame：必须给一张首帧图（ComfyUI input 里的文件名）');
  prompt[spec.slots.slots.firstFrame.loadNode].inputs.image = first;

  // 尾帧可选：给了就接上；没给就把 last_frame 连同那个 LoadImage 一起摘掉
  //（只摘连线不摘节点的话，占位图路径还会留在图里，某些版本会去校验它是否存在）。
  const last = String(opts.lastFrame || '').trim();
  if (last) {
    prompt[spec.slots.slots.lastFrame.loadNode].inputs.image = last;
  } else {
    delete prompt[targetId].inputs.last_frame;
    delete prompt[spec.slots.slots.lastFrame.loadNode];
  }

  const aspect = String(opts.aspectRatio || knobs.aspectRatio.default);
  if (!knobs.aspectRatio.options.includes(aspect)) throw new Error(`比例不支持：${aspect}`);
  prompt[knobs.aspectRatio.node].inputs[knobs.aspectRatio.input] = aspect;

  const megapixels = clamp(opts.megapixels, knobs.megapixels.min, knobs.megapixels.max, knobs.megapixels.default);
  prompt[knobs.megapixels.node].inputs[knobs.megapixels.input] = megapixels;

  const inputMegapixels = clamp(opts.inputMegapixels, knobs.inputMegapixels.min, knobs.inputMegapixels.max, knobs.inputMegapixels.default);
  prompt[knobs.inputMegapixels.node].inputs[knobs.inputMegapixels.input] = inputMegapixels;

  const seconds = clamp(opts.durationSeconds, knobs.durationSeconds.min, knobs.durationSeconds.max, knobs.durationSeconds.default);
  prompt[knobs.durationSeconds.node].inputs[knobs.durationSeconds.input] = seconds;
  const frames = framesForSeconds(seconds);

  const rawSeed = opts.seed;
  const seedGiven = rawSeed !== undefined && rawSeed !== null && String(rawSeed).trim() !== '';
  const parsed = seedGiven ? Number(rawSeed) : Number.NaN;
  const seed = Number.isFinite(parsed) ? Math.trunc(parsed) : Math.floor(Math.random() * 2 ** 48);
  prompt[knobs.seed.node].inputs[knobs.seed.input] = seed;

  const lightning = opts.lightning !== false;
  prompt[knobs.lightning.node].inputs[knobs.lightning.input] = lightning;
  if (knobs.stepsFast) prompt[knobs.stepsFast.node].inputs[knobs.stepsFast.input] = Math.trunc(clamp(opts.stepsFast, 1, 12, knobs.stepsFast.default));
  if (knobs.stepsFull) prompt[knobs.stepsFull.node].inputs[knobs.stepsFull.input] = Math.trunc(clamp(opts.stepsFull, 4, 60, knobs.stepsFull.default));

  const lora = String(opts.lora || knobs.lora.default);
  if (!knobs.lora.options.includes(lora)) throw new Error(`LoRA 不在可选项里：${lora}`);
  prompt[knobs.lora.node].inputs[knobs.lora.input] = lora;

  const summary = {
    prompt: text,
    firstFrame: first,
    lastFrame: last || null,
    aspectRatio: aspect,
    megapixels,
    inputMegapixels,
    durationSeconds: seconds,
    frames,
    fps: 24,
    seed,
    lightning,
    lora,
    nodes: Object.keys(prompt).length,
  };
  return { prompt, summary };
}
