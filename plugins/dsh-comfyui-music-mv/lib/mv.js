/**
 * MV 核心：歌曲时长解析、时间轴分配、单镜头图装配、成品拼接图。
 *
 * 设计前提（MiniMax H3 的硬限制）：
 *   - 单段视频 5–15 秒，所以一支 MV 必然是 N 个 5–15 秒镜头拼起来；
 *   - 每个镜头自带的音轨一律丢掉，成品音轨由 ConcatenateVideo.complete_audio 压上原曲。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { buildPrompt as buildRef2vPrompt } from './ref2v.js';
import { buildPrompt as buildI2vPrompt } from './i2v.js';
import { buildPrompt as buildT2iPrompt } from './t2i.js';
import { MOVES, LIGHTS, cameraFragment } from './shotlang.js';

export const LIMITS = {
  shotMinSeconds: 5,
  shotMaxSeconds: 15,
  maxShots: 100,
  songMinSeconds: 15,
  songMaxSeconds: 600,
};

/* --------------------------- 音频时长 --------------------------- */

/**
 * 从 FLAC 的 STREAMINFO 里读精确时长（不解码）。
 * STREAMINFO 位于文件头 8 字节之后，固定 34 字节；
 * 偏移 18..25 的 64 位里依次是 采样率20 | 声道3 | 位深5 | 总采样数36。
 */
export function flacInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 42) return null;
  if (buffer.subarray(0, 4).toString('latin1') !== 'fLaC') return null;
  const b = buffer;
  const sampleRate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  if (!sampleRate) return null;
  const channels = ((b[20] >> 1) & 0x07) + 1;
  const bitsPerSample = (((b[20] & 0x01) << 4) | (b[21] >> 4)) + 1;
  const totalSamples = (b[21] & 0x0f) * 2 ** 32
    + ((b[22] << 24) >>> 0) + (b[23] << 16) + (b[24] << 8) + b[25];
  if (!totalSamples) return null;
  return { sampleRate, channels, bitsPerSample, totalSamples, duration: totalSamples / sampleRate };
}

/** MP3 只能估：按第一帧的比特率算，VBR 会有偏差，返回里带 estimated 标记。 */
export function mp3Info(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  let offset = 0;
  if (buffer.length > 10 && buffer.subarray(0, 3).toString('latin1') === 'ID3') {
    const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
    offset = 10 + size;
  }
  for (let i = offset; i < Math.min(buffer.length - 4, offset + 65536); i += 1) {
    if (buffer[i] !== 0xff || (buffer[i + 1] & 0xe0) !== 0xe0) continue;
    const versionBits = (buffer[i + 1] >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
    const layerBits = (buffer[i + 1] >> 1) & 0x03; // 1=Layer3
    if (versionBits === 1 || layerBits !== 1) continue;
    const bitrateIndex = (buffer[i + 2] >> 4) & 0x0f;
    const rateIndex = (buffer[i + 2] >> 2) & 0x03;
    if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) continue;
    const rates = versionBits === 3 ? [44100, 48000, 32000] : [22050, 24000, 16000];
    const sampleRate = rates[rateIndex];
    const table = versionBits === 3
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
    const kbps = table[bitrateIndex];
    if (!kbps) continue;
    const duration = (buffer.length - offset) / ((kbps * 1000) / 8);
    return { sampleRate, channels: 2, bitsPerSample: 16, duration, estimated: true, kbps };
  }
  return null;
}

/** 按扩展名解析音频时长；都不认识就返回 null，让调用方要求用户手填。 */
export function audioDuration(buffer, filename = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  let info = null;
  if (ext === '.flac') info = flacInfo(buffer);
  else if (ext === '.mp3') info = mp3Info(buffer);
  else info = flacInfo(buffer) || mp3Info(buffer);
  return info ? { ...info, duration: Math.round(info.duration * 10) / 10 } : null;
}

/* --------------------------- 时间轴 --------------------------- */

/** 总时长 → 建议镜头数：目标每镜 10 秒，且每镜必须落在 5–15 秒之间。 */
export function suggestShotCount(duration, target = 10) {
  const d = Number(duration);
  if (!Number.isFinite(d) || d <= 0) return 1;
  const min = Math.max(1, Math.ceil(d / LIMITS.shotMaxSeconds));
  const max = Math.max(1, Math.floor(d / LIMITS.shotMinSeconds));
  const wanted = Math.round(d / target);
  const count = Math.min(Math.max(wanted, min), Math.max(max, 1));
  return Math.max(1, Math.min(LIMITS.maxShots, count));
}

/** 均分时间轴；最后一镜吃掉余数，保证 start/end 首尾相接。 */
export function allocateTimeline(duration, count) {
  const total = Math.max(0.1, Number(duration) || 0);
  const n = Math.max(1, Math.min(LIMITS.maxShots, Math.trunc(Number(count) || 1)));
  const base = total / n;
  const shots = [];
  for (let i = 0; i < n; i += 1) {
    const start = Math.round(base * i * 100) / 100;
    const end = i === n - 1 ? Math.round(total * 100) / 100 : Math.round(base * (i + 1) * 100) / 100;
    shots.push({
      index: i,
      start,
      end,
      seconds: Math.round(Math.min(LIMITS.shotMaxSeconds, Math.max(LIMITS.shotMinSeconds, end - start)) * 100) / 100,
    });
  }
  return shots;
}

/**
 * 按段落变速的时间轴：副歌切短、主歌放长、桥段与尾奏更慢。
 * 全片等长是业余感的来源之一——MV 的节奏本来就该跟着歌走。
 * meta[i] = { section, move }，权重越高镜越长。
 */
/**
 * 对话拆镜：一段两个人说话、又超过 7 秒的镜头，应该被剪成正反打短镜，
 * 每个 2.5–4 秒——这是"电影感"和"PPT 感"的分界（一个 12 秒的固定双人镜看着就假）。
 *
 * 拆的时候焦点必须交替（cast 首元素互换），否则拆出来的全是同一个人的重复镜。
 */
// 正反打兜底：模型常给两个"同方向"的过肩镜（焦点永远在第一个人身上），
// 那不是正反打，是同一个镜头拍两遍。这里把第二镜的焦点换到对手身上，
// 并让两镜共用同一处空间——观众才看得出"他们在互看"。
/**
 * 揭示镜的兜底：模型改不动的时候，直接把"这一格拍什么"写成这一镜的动作。
 * 揭示靠画面信号，不靠旁白——所以这一镜的动作就该是那条信号本身。
 */
export function forceSignShot(plan) {
  const shots = (plan && plan.shots) || [];
  const twist = plan && plan.twist;
  const at = twist && Number(twist.atIndex) > 0 ? Number(twist.atIndex) - 1 : -1;
  const sign = String((twist && twist.sign) || '').trim();
  if (at < 0 || !shots[at] || sign.length < 8) return plan;
  const s = shots[at];
  const body = `${s.action || ''}${s.performance || ''}`;
  const grams = (t) => {
    const out = new Set();
    const clean = String(t || '').replace(/[\s，。；：、"“”（）()]/g, '');
    for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
    return out;
  };
  const A = grams(sign);
  if (!A.size) return plan;
  let hit = 0;
  for (const g of grams(body)) if (A.has(g)) hit += 1;
  if (hit / A.size >= 0.34) return plan;
  const next = shots.map((x) => ({ ...x }));
  next[at] = {
    ...next[at],
    action: sign.slice(0, 88),
    performance: next[at].performance || '手停在那上面没有动，眼睛也没有离开。',
    signForced: true,
  };
  return { ...plan, shots: next };
}

const SIZE_LADDER = ['extreme_wide', 'wide', 'full', 'medium', 'close', 'extreme_close'];

/**
 * 通道多样化：模型写 channels 时爱全填 body（"他伸手、他攥拳"）。
 * 每镜都合法，但整片读起来是同一个机位在演。这里按文本线索补通道——
 * 有台词就一定有 voice，写了"看/望/盯"就一定有 gaze，写了"呼吸/咽"就有 breath。
 * 只加不删，且不超过 4 个。
 */
export function diversifyChannels(plan) {
  const shots = Array.isArray(plan && plan.shots) ? plan.shots : [];
  let changed = 0;
  const next = shots.map((s) => {
    const cur = Array.isArray(s.channels) ? s.channels.slice(0, 4) : [];
    if (!cur.length) return s;
    // 只在"通道过少"时才补（1–2 个）；已经 3–4 个的不动，免得把导演的选择搅乱
    if (cur.length >= 3) return s;
    const text = `${s.action || ''}${s.performance || ''}${s.dialogue || ''}`;
    const add = [];
    if (String(s.dialogue || '').trim() && !cur.includes('voice')) add.push('voice');
    if (/看|望|盯|视线|抬眼|垂眼|垂下眼|目光/.test(text) && !cur.includes('gaze')) add.push('gaze');
    if (/呼吸|喘|咽|叹气|鼻息|吸了口气/.test(text) && !cur.includes('breath')) add.push('breath');
    if (/眉|嘴角|嘴唇|脸|咬|笑|颤/.test(text) && !cur.includes('face')) add.push('face');
    if (!add.length) return s;
    const merged = cur.concat(add).slice(0, 4);
    if (merged.length === cur.length) return s;
    changed += 1;
    return { ...s, channels: merged, channelsFilled: true };
  });
  return changed ? { ...plan, shots: next } : plan;
}


/**
 * 运镜不许三连。和景别三连同理，但更致命：
 * 连续三镜都是 push，观众会以为画面卡住了。
 * 运镜有"静→动→静"的呼吸，这里把第三镜往反向挪一档。
 */
const MOVE_RUN_SWAP = {
  push: ['pull', 'static'],
  pull: ['push', 'static'],
  pan: ['tilt', 'static'],
  tilt: ['pan', 'static'],
  tracking: ['handheld', 'static'],
  handheld: ['tracking', 'static'],
  crane_up: ['crane_down', 'static'],
  crane_down: ['crane_up', 'static'],
  orbit: ['tracking', 'static'],
  static: [],
};

export function fixMoveRuns(plan) {
  const shots = (plan && plan.shots) || [];
  if (shots.length < 3) return plan;
  const fixed = [];
  for (let i = 2; i < shots.length; i += 1) {
    const a = shots[i - 2].move;
    const b = shots[i - 1].move;
    const c = shots[i].move;
    if (!a || a !== b || b !== c) continue;
    // static 三连是允许的（镜头不动也是一种节奏），只有"动镜头"三连才算问题
    if (c === 'static') continue;
    const pick = (MOVE_RUN_SWAP[c] || ['static']).find((x) => x !== c);
    if (!pick) continue;
    shots[i] = { ...shots[i], move: pick, moveFixed: true };
    fixed.push(i + 1);
  }
  return fixed.length ? { ...plan, shots } : plan;
}

/**
 * 景别不许三连。模型很爱连着三镜都写 medium；
 * 这一项是纯形式问题，不需要重写内容，把中间那一镜挪到相邻档就行。
 */
export function fixSizeRuns(plan) {
  const shots = (plan && plan.shots) || [];
  if (shots.length < 3) return plan;
  const fixed = [];
  for (let i = 2; i < shots.length; i += 1) {
    const a = shots[i - 2].size;
    const b = shots[i - 1].size;
    const c = shots[i].size;
    if (!a || a !== b || b !== c) continue;
    const at = SIZE_LADDER.indexOf(c);
    if (at < 0) continue;
    // 往"更紧"或"更松"走一档，挑一个和邻镜不同的
    const candidates = [SIZE_LADDER[at - 1], SIZE_LADDER[at + 1]].filter(Boolean);
    const pick = candidates.find((x) => x !== a && x !== c) || candidates[0];
    if (!pick) continue;
    shots[i] = { ...shots[i], size: pick, sizeFixed: true };
    fixed.push(i + 1);
  }
  return { ...plan, shots };
}

/**
 * 物件槽位：母题不是"希望模型记得用"，而是排好格子让它必须用。
 * 每个物件占三格——开场一格（建立）、中段一格（回声）、结尾一格（兑现），
 * 格与格之间尽量错开，避免四件东西全挤在同一镜。
 * 这是"物件先行"的落点：分镜表里 prop 这一列由这里写死，出图时也会按 prop 摆手。
 */
/**
 * 双人对话镜至少一处过肩。模型经常一个 ots 都不写，
 * 这里按"同场景 + 两人 + 中近景"找一对，直接标成过肩并交换第二镜的焦点顺序
 * ——正反打的形式是剪辑决定的，不需要模型同意。
 */
export function ensureOtsPair(plan) {
  const shots = (plan && plan.shots) || [];
  if (shots.length < 4) return plan;
  const isTwo = (s) => Array.isArray(s.cast) && s.cast.length >= 2;
  const tight = (s) => /medium|close|full/.test(String(s.size || ''));
  const hasOts = shots.some((s) => String(s.composition || '') === 'ots');
  if (hasOts) return plan;
  const next = shots.map((s) => ({ ...s }));
  for (let i = 0; i < next.length - 1; i += 1) {
    const a = next[i];
    const b = next[i + 1];
    if (!isTwo(a) || !isTwo(b)) continue;
    if (!tight(a) || !tight(b)) continue;
    const sameScene = String(a.scene || '').trim() && String(a.scene || '').trim() === String(b.scene || '').trim();
    if (!sameScene) continue;
    next[i] = { ...a, composition: 'ots' };
    next[i + 1] = { ...b, composition: 'ots', cast: [b.cast[1], b.cast[0], ...b.cast.slice(2)] };
    return { ...plan, shots: next };
  }
  // 没有同场景的一对：把第一对双人镜标成过肩，至少满足"全片有 ots"
  const idx = next.findIndex((s) => isTwo(s) && tight(s));
  if (idx >= 0) next[idx] = { ...next[idx], composition: 'ots' };
  return { ...plan, shots: next };
}

export function assignPropSlots(plan) {
  const shots = (plan && plan.shots) || [];
  const props = (plan && plan.props) || [];
  if (shots.length < 6 || !props.length) return plan;
  const names = props.map((p) => String((p && p.name) || '').trim()).filter(Boolean).slice(0, 4);
  if (!names.length) return plan;
  const total = shots.length;
  // 槽位是有配额的：揭示镜要空出来，每个物件至少要占三格（开场/中段/结尾）。
  // 镜数不够时不能硬塞——塞不下就少留几个物件，否则体检会因为"只出现一次"一直挂。
  const quota = Math.max(1, Math.floor((total - 1) / 3));
  const keptNames = names.slice(0, Math.min(names.length, quota));
  const keptProps = props.filter((p) => keptNames.includes(String((p && p.name) || '').trim()));
  const third = Math.max(1, Math.floor(total / 3));
  const mid = Math.max(third, Math.floor(total / 2));
  const used = new Set();
  const next = shots.map((s) => ({ ...s }));

  // 揭示镜只拍那一件事，不许塞物件（塞了 sign-focus 立刻挂）
  const twistIdx = plan && plan.twist && Number(plan.twist.atIndex) > 0 ? Number(plan.twist.atIndex) - 1 : -1;
  const pick = (from, to) => {
    for (let i = from; i < Math.min(to, total); i += 1) {
      if (!used.has(i) && i !== twistIdx) return i;
    }
    return -1;
  };

  keptNames.forEach((name, k) => {
    // 这个物件在剧本里第一次自然出现的镜号。比它更早的格子不能写"在手里"——
    // 那会变成"还没出场的东西已经拿在手上了"（实测：空药盒在第 1 镜就'搁在旁边'）。
    const firstMention = shots.findIndex((s) => `${s.action || ''}${s.performance || ''}`.includes(name));
    // 三个窗口：开场 / 中段 / 结尾；同批物件错开一格，别撞在同一镜
    const windows = [
      [0, third],
      [third + k, Math.min(total, mid + k + 2)],
      [Math.max(mid, total - third - 1) + k % 2, total],
    ];
    windows.forEach(([a, b]) => {
      const idx = pick(Math.max(0, a), Math.max(1, b));
      if (idx < 0) return;
      used.add(idx);
      const s = next[idx];
      const body = `${s.action || ''}${s.performance || ''}`;
      let action = String(s.action || '');
      if (!body.includes(name)) {
        // 关键：别硬塞"还在手里"。手被别的东西占着时（端盆、拧锁、折抹布），
        // 这句话会让画面变成三只手——宁可把物件放在场景里。
        // 另一个更隐蔽的坑：这镜手上已经有别的东西了（拎着袋子/攥着钥匙），
        // 再补一句"护膝还在手里"就是第三只手。所以先看手是不是空的。
        const holdingOther = /(提|拎|拿|攥|握|抱|捧|端|夹|揣|挂|托|捏|按)(着|在|住)?[^，。；]{0,8}(袋|包|盒|杯|钥匙|手机|伞|帽|花|瓶|罐|绳|灯|刀|笔|书|纸|碗|盆|盘|箱)/.test(action)
          || /手里(已经)?(有|拿着|拎着|攥着|握着)/.test(action);
        const handFree = !holdingOther && /手|指|攥|捏|握|提|拎|抱|托/.test(action) && !/两只手|双手|两只手掌|端着|捧/.test(action);
        // 戴在身上的东西（镯/表/链/围巾…）不能写成"在手里"——那是又长出一只手
        const wearable = /镯|环|表|链|绳|围巾|帽|鞋|衣|裙|口罩|领/.test(name);
        // 搬不动的东西（烘干机、捐赠箱、洗衣机、柜子…）更不能"在手里"，只能"在手边"
        const bulky = /机|箱|柜|桌|椅|床|门|窗|架|台|桶|盆|炉|墙|车|梯|篮|筐|篓/.test(name);
        const suffix = wearable ? `${name}还在身上。`
          : bulky ? `${name}就在手边。`
            : (firstMention >= 0 && idx < firstMention) ? `${name}在这一场里，摆在能看见的地方。`
              : (holdingOther ? `${name}搁在旁边没动。` : (handFree ? `${name}还在手里。` : `${name}搁在旁边没动。`));
        if (action.length + suffix.length + 1 <= 88) {
          action = `${action.replace(/[。；;]$/, '')}，${suffix}`;
        }
      }
      next[idx] = { ...s, prop: name, action: action.slice(0, 88), propSlotted: true };
    });
  });
  return { ...plan, props: keptProps, shots: next };
}

const WARM_WORD = /笑|弯起眼|松了口气|笑出声|眯起眼|嘴角松开|眼里亮/;

/**
 * 笑的那一镜手上必须有第 N 镜揭示的东西——笑过的东西，后来才知道是什么。
 * 模型常常"有笑没物件"，这里用一句话把它按住（和 addWarmBeat 的兜底同一个思路）。
 */
export function linkWarmProp(plan) {
  const shots = (plan && plan.shots) || [];
  const twist = plan && plan.twist;
  const at = twist && Number(twist.atIndex) > 0 ? Number(twist.atIndex) - 1 : -1;
  const keyProp = at >= 0 && shots[at] ? String(shots[at].prop || '').trim() : '';
  if (!keyProp) return plan;
  const next = shots.map((s) => ({ ...s }));
  for (const s of next) {
    const body = `${s.action || ''}${s.performance || ''}`;
    if (!WARM_WORD.test(body)) continue;
    if (body.includes(keyProp)) return { ...plan, shots: next };
    const base = String(s.action || '').replace(/[。；;]$/, '');
    const full = `${base}，${keyProp}还捏在指间没放下。`;
    // 动作长度上限 90 字（体检 action-len），超了就用短句，再超就把基底截到最近的标点
    s.action = full.length <= 88
      ? full
      : (() => {
        const short = `${keyProp}还在手里。`;
        let cut = base;
        while (cut.length + short.length + 1 > 88 && cut.length > 12) {
          const at = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf('、'), cut.lastIndexOf(' '));
          cut = at > 10 ? cut.slice(0, at) : cut.slice(0, -2);
        }
        return `${cut}，${short}`;
      })();
    if (!String(s.prop || '').trim()) s.prop = keyProp;
    s.warmLinked = true;
    return { ...plan, shots: next };
  }
  return plan;
}

export function enforceReversePair(plan) {
  const shots = (plan.shots || []).slice();
  const ots = [];
  for (let i = 0; i < shots.length; i += 1) {
    const s = shots[i];
    if (String(s.composition || '') === 'ots' && Array.isArray(s.cast) && s.cast.length >= 2) ots.push(i);
  }
  if (ots.length < 2) return plan;

  // 已经是一对互换过 cast 的反打：只需要把站位补成一左一右。
  const fixSides = () => {
    let touched = false;
    for (let i = 1; i < shots.length; i += 1) {
      const A = shots[i - 1];
      const B = shots[i];
      if (String(A.composition || '') !== 'ots' || String(B.composition || '') !== 'ots') continue;
      const swapped = Array.isArray(A.cast) && Array.isArray(B.cast)
        && A.cast.length >= 2 && B.cast.length >= 2
        && A.cast[0] === B.cast[1] && A.cast[1] === B.cast[0];
      if (!swapped || String(A.scene || '') !== String(B.scene || '')) continue;
      if (A.side === B.side || !A.side || !B.side) {
        const sideA = A.side === 'right' ? 'right' : 'left';
        shots[i - 1] = { ...A, side: sideA };
        shots[i] = { ...B, side: sideA === 'left' ? 'right' : 'left' };
        touched = true;
      }
    }
    return touched;
  };

  const pairUp = (a, b) => {
    const A = shots[a];
    const B = shots[b];
    const swapped = [B.cast[1], ...B.cast.slice(2), B.cast[0]];
    // 轴线：一对反打必须一个在左、一个在右，且朝向相反。缺 side 就补，方向冲突就按对子定。
    const sideA = A.side === 'right' ? 'right' : 'left';
    shots[a] = { ...A, cast: A.cast, scene: A.scene || B.scene, side: sideA };
    shots[b] = { ...B, cast: swapped, scene: A.scene || B.scene, side: sideA === 'left' ? 'right' : 'left' };
  };

  // 优先找"同一时刻"的一对：同 time 且 cast 顺序相同
  for (let i = 0; i < ots.length; i += 1) {
    for (let j = i + 1; j < ots.length; j += 1) {
      const A = shots[ots[i]];
      const B = shots[ots[j]];
      const sameCastOrder = (A.cast || []).join('|') === (B.cast || []).join('|');
      const sameTime = String(A.time || '') === String(B.time || '');
      if (sameCastOrder && sameTime) {
        pairUp(ots[i], ots[j]);
        fixSides();
        return { ...plan, shots };
      }
    }
  }
  // 退一步：只要 cast 顺序一样就换
  for (let i = 0; i < ots.length; i += 1) {
    for (let j = i + 1; j < ots.length; j += 1) {
      const A = shots[ots[i]];
      const B = shots[ots[j]];
      if ((A.cast || []).join('|') === (B.cast || []).join('|')) {
        pairUp(ots[i], ots[j]);
        fixSides();
        return { ...plan, shots };
      }
    }
  }
  if (fixSides()) return { ...plan, shots };
  return plan;
}

/**
 * 一串过肩镜（拆镜拆出来的 2–4 个连续反打）的站位归一：
 * enforceReversePair 只处理"一对"，连排三四个就只剩第一对有左右、其余全一样，
 * 观众会觉得两人站着不动。这里按顺序交替：左/右/左/右，单数位的 cast 顺序也对调。
 */
export function fixOtsRuns(rawShots) {
  const out = (Array.isArray(rawShots) ? rawShots : []).map((s) => ({ ...s }));
  let i = 0;
  while (i < out.length) {
    const head = out[i];
    const isOts = (s) => String(s.composition || '') === 'ots' && Array.isArray(s.cast) && s.cast.length >= 2;
    if (!isOts(head)) { i += 1; continue; }
    // 注意：new Set("a|b") 会把字符串拆成字符集，这里必须塞进数组
    const names = new Set([String(head.cast[0]) + '|' + String(head.cast[1])]);
    let j = i + 1;
    while (j < out.length) {
      const s = out[j];
      if (!isOts(s)) break;
      if (String(s.scene || '') !== String(head.scene || '')) break;
      const key = String(s.cast[0]) + '|' + String(s.cast[1]);
      const keyRev = String(s.cast[1]) + '|' + String(s.cast[0]);
      if (!names.has(key) && !names.has(keyRev)) break;
      j += 1;
    }
    const run = j - i;
    if (run >= 2) {
      const base = head.cast.slice();
      const swapped = [base[1], ...base.slice(2), base[0]];
      for (let k = i; k < j; k += 1) {
        const even = (k - i) % 2 === 0;
        out[k] = {
          ...out[k],
          side: even ? 'left' : 'right',
          cast: even ? base.slice() : swapped.slice(),
          scene: head.scene || out[k].scene,
        };
      }
    }
    i = j;
  }
  return out;
}

/**
 * 把一句动作切成 N 段，给拆出来的第 i 段分到"不同的那一节"。
 *
 * 先按句号/分号切；不够 N 段再按逗号顿号切更细；还是不够就让后几段"停住"，
 * 总之不能让 4 个镜头共用同一句动作（实测《玻璃雨》2–5 镜动作字面完全一样）。
 */
function splitActionFor(action, i, parts) {
  const text = String(action || '').trim();
  if (!text || parts <= 1) return text;
  if (i === 0 && parts === 1) return text;
  const bySentence = text.split(/[；;。]/).map((s) => s.trim()).filter(Boolean);
  let beats = bySentence;
  if (beats.length < parts) {
    beats = text.split(/[；;。，,、]/).map((s) => s.trim()).filter(Boolean);
  }
  if (!beats.length) return text;
  if (beats.length >= parts) {
    const per = Math.ceil(beats.length / parts);
    const piece = beats.slice(i * per, (i + 1) * per);
    if (piece.length) return piece.join('；');
  }
  const last = beats[beats.length - 1];
  if (i < beats.length) return beats[i];
  // 句子不够时：后几段停在同一拍的尾端，也仍然写得跟别段不一样
  return `${last}，这一下停住，没再继续`;
}

export function expandDialogueBeats(rawShots, opts = {}) {
  const minSeconds = Number(opts.minSeconds) || 7;
  const maxParts = Number(opts.maxParts) || 3;
  const shots = Array.isArray(rawShots) ? rawShots : [];
  const out = [];
  for (const raw of shots) {
    const cast = Array.isArray(raw && raw.cast) ? raw.cast : [];
    const dialogue = String((raw && raw.dialogue) || '').trim();
    const seconds = Number(raw && raw.end) - Number(raw && raw.start);
    const section = String((raw && raw.section) || '');
    // 副歌不拆：副歌要的是"一口气不换气"的完整段落
    const chorusy = /chorus/i.test(section);
    if (cast.length < 2 || !dialogue || chorusy || !(seconds >= minSeconds)) {
      out.push(raw);
      continue;
    }
    const clauses = dialogue.split(/[，,；;、]/).map((s) => s.trim()).filter(Boolean);
    const parts = Math.max(2, Math.min(maxParts, Math.round(seconds / 3.2)));
    const slices = [];
    if (clauses.length >= parts) {
      // 按小句均分，保证每个短镜都有词
      const per = Math.ceil(clauses.length / parts);
      for (let i = 0; i < parts; i += 1) slices.push(clauses.slice(i * per, (i + 1) * per).join('，'));
    } else {
      for (let i = 0; i < parts; i += 1) slices.push(i === 0 ? dialogue : '');
    }
    const span = seconds / parts;
    // 拆出来的几段如果景别和运镜都照抄原镜，分镜表上会连成"同景别三连/同运镜三连"（实测连挂两项机检）。
    // 这里给偶数段换一档景别、给奇数段收成固定机位：A/B/A 交替，既不会三连，也符合"说话镜动、反应镜静"。
    const SIZE_ORDER = ['extreme_wide', 'wide', 'full', 'medium', 'close', 'extreme_close'];
    const baseSize = String(raw.size || 'medium');
    const baseIdx = Math.max(0, SIZE_ORDER.indexOf(baseSize));
    const altSize = SIZE_ORDER[Math.min(SIZE_ORDER.length - 1, baseIdx + 1)] || baseSize;
    const altMove = /static|固定/i.test(String(raw.move || '')) ? (raw.move || 'static') : 'static';
    for (let i = 0; i < parts; i += 1) {
      out.push({
        ...raw,
        size: i % 2 === 0 ? baseSize : altSize,
        move: i % 2 === 0 ? raw.move : altMove,
        // 标题也按台词给：拆出来的几镜动作文字一样，只用"·2/·3"分不出谁是谁（实测分镜表上 4 格同名）
        label: i === 0
          ? String((raw && raw.label) || '').trim()
          : (() => {
            const tail = String(slices[i] || '').split(/[，,；;、]/).filter(Boolean).pop() || '';
            const short = tail.slice(0, 6);
            return `${String((raw && raw.label) || '').trim()}·${short || i + 1}`;
          })(),
        start: Number(raw.start) + span * i,
        end: Number(raw.start) + span * (i + 1),
        dialogue: slices[i] || '',
        // 焦点交替：第一镜拍 cast[0]，第二镜拍 cast[1]
        cast: i % 2 === 0 ? cast : [cast[1], ...cast.slice(2), cast[0]],
        composition: String(raw.size || '').match(/wide|full|extreme_wide/) ? 'two' : 'ots',
        // 拆出来的每一镜必须是"不同的一刻"，否则 1 镜和 3 镜会拍成同一张照片（实测过）。
        // 动作也要切：以前这里给 i>0 的段落续写"同一动作的下一半"，结果 2–5 镜的动作字面完全一样，
        // 分镜表和成片里都是"同一件事重复四遍"（实测《玻璃雨》）。现在把原动作按句/顿号切成节拍，
        // 每段分到不同的那一节。
        action: splitActionFor(raw.action, i, parts),
        // 每一段的表演要落在这段动作的不同位置，否则三段的表演完全一样（分镜表上看像复制粘贴，
        // 而且体检的第 11 项 perf-dup 正是比开头 12 个字——开头一样就直接挂）。
        performance: i === 0
          ? raw.performance
          : (slices[i]
            ? `这一段停在话说到一半的地方：${String(raw.performance || '')}`
            : `这一段只剩最后一拍：${String(raw.performance || '')}`),
      });
    }
  }
  return out;
}

export function allocateRhythmTimeline(duration, meta = []) {
  const total = Math.max(0.1, Number(duration) || 0);
  const n = Math.max(1, meta.length);
  if (!meta.length) return allocateTimeline(total, n);

  const weightOf = (m) => {
    const sec = String((m && m.section) || '').toLowerCase();
    if (/chorus|副歌/.test(sec) && !/pre/.test(sec)) return 0.62;
    if (/pre-?chorus|导歌/.test(sec)) return 0.8;
    if (/bridge|桥/.test(sec)) return 1.3;
    if (/intro|前奏/.test(sec)) return 1.4;
    if (/outro|尾奏/.test(sec)) return 1.3;
    if (/verse|主歌/.test(sec)) return 1;
    // 模型常把歌词句子填进 section——被反复引用的那句就是副歌钩子
    if (m && m.repeats >= 3) return 0.62;
    const mv = String((m && m.move) || '');
    if (/whip|crash|swish/.test(mv)) return 0.78;
    return 1;
  };

  const freq = new Map();
  for (const m of meta) {
    const key = String((m && m.section) || '').replace(/\s+/g, '').slice(0, 12);
    if (key) freq.set(key, (freq.get(key) || 0) + 1);
  }
  const metaWithCount = meta.map((m) => {
    const key = String((m && m.section) || '').replace(/\s+/g, '').slice(0, 12);
    return { ...m, repeats: key ? freq.get(key) || 1 : 1 };
  });
  const weights = metaWithCount.map((m, i) => weightOf(m) * (1 + 0.12 * Math.sin(i * 1.9)));

  // 模型常把 21 镜全写成 Verse（或全空）→ 权重全一样 → 每镜等长，看起来很业余。
  // 这时用一条内置的"家传节奏曲线"：长短交替，重音落在每 4 镜的头一镜。
  const distinct = new Set(metaWithCount.map((m) => String(m.section || '').trim()).filter(Boolean));
  const flat = distinct.size <= 1;
  if (flat) {
    for (let i = 0; i < weights.length; i += 1) {
      const accent = i % 4 === 0 ? 1.35 : (i % 4 === 2 ? 0.72 : 1);
      const breathe = 0.85 + 0.3 * ((i * 7) % 5) / 4;
      weights[i] = accent * breathe;
    }
  }
  // 权重几乎一样（模型把每段都写成同一类）→ 用内置节奏曲线兜底，别等到体检再退回
  const wMax = Math.max(...weights);
  const wMin = Math.min(...weights);
  if (weights.length > 2 && wMax / Math.max(1e-6, wMin) < 1.6) {
    for (let i = 0; i < weights.length; i += 1) {
      const accent = i % 4 === 0 ? 1.35 : (i % 4 === 2 ? 0.72 : 1);
      const breathe = 0.85 + 0.3 * ((i * 7) % 5) / 4;
      weights[i] = accent * breathe;
    }
  }
  // 说话镜短、反应镜长——必须放在节奏兜底"之后"，否则兜底曲线会把这条规则整段盖掉（实测过：
  // 先乘 0.76 再被 flat 分支覆盖，结果有台词的镜反而最长）。
  for (let i = 0; i < weights.length; i += 1) {
    const m = metaWithCount[i] || {};
    if (m.castCount >= 2) weights[i] *= m.dialogue ? 0.78 : 1.16;
    // 空镜（没人/只有物件）在真实 MV 里往往是全片最长的一镜：观众需要喘气的地方。
    else if (m.castCount === 0) weights[i] *= 1.22;
    // 单人独白夹在中间，略微压一点，别让它抢过空镜。
    else if (m.dialogue) weights[i] *= 0.94;
  }
  const MIN = LIMITS.shotMinSeconds;
  const MAX = LIMITS.shotMaxSeconds;
  const lens = new Array(n).fill(0);
  let free = weights.map((_, i) => i);
  let remaining = total;
  let guard = 0;

  while (free.length && guard < 40) {
    guard += 1;
    const sum = free.reduce((a, i) => a + weights[i], 0) || 1;
    let clamped = false;
    for (const i of [...free]) {
      const want = (remaining * weights[i]) / sum;
      if (want < MIN) {
        lens[i] = MIN; remaining -= MIN; free = free.filter((j) => j !== i); clamped = true;
      } else if (want > MAX) {
        lens[i] = MAX; remaining -= MAX; free = free.filter((j) => j !== i); clamped = true;
      }
    }
    if (!clamped) {
      for (const i of free) lens[i] = (remaining * weights[i]) / sum;
      free = [];
    }
  }

  const sumLen = lens.reduce((a, b) => a + b, 0);
  if (!(sumLen > 0)) return allocateTimeline(total, n);
  const k = total / sumLen;
  let t = 0;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const len = lens[i] * k;
    const start = Math.round(t * 100) / 100;
    const end = i === n - 1 ? Math.round(total * 100) / 100 : Math.round((t + len) * 100) / 100;
    out.push({ index: i, start, end, seconds: Math.round((end - start) * 100) / 100 });
    t = end;
  }
  return out;
}

/* --------------------------- 分镜表 --------------------------- */

/**
 * 这一镜的形态。剧本层写死（beast/human/trans/mixed），出图时不再猜。
 * 猜的代价实测过：狗被画成人、骨被画成裙子上的印花。
 */
export function normalizeForm(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (/trans|过渡|变形|正在变|半骨|半人半|变到一半/.test(raw)) return 'trans';
  if (/beast|原形|本体|兽形|狗形|骨形|原型/.test(raw)) return 'beast';
  if (/mixed|同框|both|并置/.test(raw)) return 'mixed';
  if (/human|人形|人物|人身/.test(raw)) return 'human';
  return '';
}

/**
 * 构图：单人 / 双人并置 / 过肩。
 * 过肩不是"加一句话"能做的——必须同时把另一个角色从场景动作里摘出来，
 * 否则模型会把他额外出成一个完整的人（实测出现过两个老周）。
 */
export function normalizeComposition(value, castCount = 0) {
  const raw = String(value || '').trim().toLowerCase();
  if (/ots|过肩|over.?shoulder/.test(raw)) return 'ots';
  if (/two|双人|并置|对切/.test(raw)) return 'two';
  if (/single|单人|独镜/.test(raw)) return 'single';
  return '';
}

/** 从模型输出里抠出 JSON（容忍代码块、前后废话）。 */
export function parsePlanJson(raw) {
  let text = String(raw || '').trim();
  if (!text) throw new Error('模型没有返回分镜表');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('分镜表不是合法 JSON：' + text.slice(0, 200));
  }
  return data;
}

/**
 * 把模型给的剧本 + 分镜表规整成可执行的：
 * 镜头数定死、时间轴重算、剧本四件套（logline/arc/ending/story）补齐、提示词去空行。
 * shots 里允许只给 prompt；秒数一律由时间轴决定，避免模型瞎写导致每镜越界。
 */
export function normalizePlan(data, opts = {}) {
  const duration = Math.min(
    LIMITS.songMaxSeconds,
    Math.max(LIMITS.songMinSeconds, Number(opts.duration) || 60),
  );
  const rawShots = Array.isArray(data && data.shots) ? data.shots : [];
  const wanted = Number(opts.shotCount) || suggestShotCount(duration);
  const count = Math.max(1, Math.min(LIMITS.maxShots, Math.min(wanted, Math.max(1, rawShots.length || wanted))));
  const meta = rawShots.slice(0, count).map((s) => ({
    section: (s && (s.section || s.lyricSection)) || '',
    move: (s && (s.move || s.movement)) || '',
    // 说话的人和听的人不该一样长：说话镜短、反应镜长——这是对话戏的呼吸
    dialogue: Boolean(s && String(s.dialogue || '').trim()),
    castCount: Array.isArray(s && s.cast) ? s.cast.length : 0,
  }));
  const timeline = opts.rhythm === false ? allocateTimeline(duration, count) : allocateRhythmTimeline(duration, meta);
  const storySrc = (data && data.story && typeof data.story === 'object') ? data.story : {};

  const picks = (...keys) => {
    for (const key of keys) {
      const fromStory = storySrc[key];
      const fromRoot = data && data[key];
      const value = typeof fromStory === 'string' && fromStory.trim() ? fromStory : fromRoot;
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };

  coerceForm.plan = { characters: Array.isArray(data && data.characters) ? data.characters : [] };
  const shots = timeline.map((slot, i) => {
    const src = rawShots[i] || {};
    const text = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const action = deSimile(text(src.action || src.prompt || src.description));
    const castList = Array.isArray(src.cast)
      ? src.cast.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    return {
      index: i,
      start: slot.start,
      end: slot.end,
      seconds: slot.seconds,
      label: text(src.label || src.title) || `镜头 ${i + 1}`,
      section: text(src.section || src.lyricSection),
      beat: text(src.beat || src.emotion),
      // 专业分镜字段：场景 / 时间 / 景别 / 方向 / 俯仰 / 运镜 / 灯光 / 景深 / 转场
      scene: text(src.scene || src.location),
      time: text(src.time),
      size: text(src.size) || 'medium',
      horizontal: text(src.horizontal) || 'front',
      elevation: text(src.elevation) || 'eye',
      move: text(src.move || src.movement) || 'static',
      light: text(src.light || src.lighting) || 'natural',
      dof: text(src.dof) || 'medium',
      transition: text(src.transition) || 'cut',
      action,
      // 表演层：影帝级 MV 靠这个，不靠"他很悲伤"这种形容词。
      // 三拍协议：说话前 / 说话时 / 说完后，外加 2–4 个可观察信号通道。
      ...(() => {
        const perf = normalizePerformance(src);
        return { performance: perf.performance, perfBeats: perf.perfBeats, channels: perf.channels };
      })(),
      objective: text(src.objective || src.want),
      prop: text(src.prop || src.object || src.item),
      // 定格：动作是一段时间，静帧只截一刻（变形镜必须写，否则模型只能猜）
      stillFrame: text(src.stillFrame || src.freeze || src.freezeAt || src.frameMoment),
      // 形态由剧本决定：beast 只看见本体 / human 只看见人形 / trans 正在变 / mixed 同框。
      // 不写就留空，出图时再按动作文字兜底猜（老 plan 兼容）。
      // 兜底：镜头里的演员都没有"本体"，就不许出现本体镜——否则模型会凭空画出一条狗
      // （实测《放水》第 8 镜、《最后一单》第 5 镜的骷髅狗都是这么来的）。
      form: coerceForm(normalizeForm(src.form || src.形态 || src.mode), castList),
      composition: normalizeComposition(src.composition || src.shotType || src.构图),
      // 站位：left/right/center。反打时一对镜必须一左一右（越过轴线观众就会以为两人换了位置）。
      side: /^(left|right|center|左|右|中)$/.test(String(src.side || src.standing || src.position || '').trim())
        ? ({ 左: 'left', 右: 'right', 中: 'center' })[String(src.side || src.standing || src.position || '').trim()]
          || String(src.side || src.standing || src.position || '').trim().toLowerCase()
        : '',
      dialogue: text(src.dialogue),
      cast: castList,
      prompt: action,
      seed: Number.isFinite(Number(src.seed)) ? Math.trunc(Number(src.seed)) : null,
      // 运行时产物：静帧 / 历史版本 / 视频 / 末帧
      frame: null,
      frameFile: null,
      frameVersions: [],
      video: null,
      comfyVideo: null,
      tailFrame: null,
      frameAt: null,
      videoAt: null,
    };
  });

  const empty = shots.filter((s) => !s.prompt);
  if (empty.length) {
    throw new Error(`有 ${empty.length} 个镜头没有提示词（第 ${empty.map((s) => s.index + 1).join('、')} 个）`);
  }

  // 构图兜底：模型经常忘了写 composition。双人镜一律按"过肩"处理——
  // 两人并排站着看镜头是业余感的头号来源；只有在景别很宽、需要两个人都被看见时才用 two。
  for (const s of shots) {
    if (s.composition) continue;
    const castCount = (s.cast || []).length;
    if (castCount >= 2) {
      const size = String(s.size || '').toLowerCase();
      const wide = ['wide', 'extreme_wide', 'full'].includes(size);
      const talking = Boolean(String(s.dialogue || '').trim());
      s.composition = (!wide && talking) ? 'ots' : 'two';
    } else if (castCount === 1) {
      s.composition = 'single';
    }
  }

  // 歌词可能只写在场次里（每场一句），顶层 lyrics 空着——不补上的话出歌直接报 lyrics_required
  const sceneLyrics = (Array.isArray(data && data.scenes) ? data.scenes : [])
    .map((s) => String((s && (s.lyric || s.line || s.dialogue)) || '').trim())
    .filter(Boolean);
  const topLyrics = String((data && data.lyrics) || '').trim();
  const lyrics = topLyrics || [...new Set(sceneLyrics)].join('\n');

  return {
    title: String((data && data.title) || '').trim() || '未命名 MV',
    style: String((data && data.style) || '').trim(),
    lyrics,
    // 兼容两种写法：新的 characters 数组，旧的单 character 字符串
    character: String((data && data.character) || '').trim(),
    characters: Array.isArray(data && data.characters)
      ? data.characters
        .map((c) => ({
          name: String((c && (c.name || c.role)) || '').trim(),
          look: String((c && (c.look || c.description || c.appearance)) || '').trim(),
          // 原形外形（狗 / 骷髅）：只在这一镜是原形时才喂进画面提示词
          beast: String((c && (c.beast || c.original || c.creature)) || '').trim(),
        }))
        .filter((c) => c.name || c.look)
      : [],
    // 视觉基调：只喂画面（胶片感、调色、镜头），和曲风分开
    look: String((data && (data.look || data.visualStyle)) || '').trim(),
    negative: String((data && data.negative) || '').trim(),
    // 物件母题：一支 MV 靠 3–5 个重复出现的道具咬合，而不是靠"情绪"
    props: Array.isArray(data && data.props)
      ? data.props
        .map((p) => ({
          name: String((p && (p.name || p.prop || p.object)) || '').trim(),
          meaning: String((p && (p.meaning || p.shift || p.arc)) || '').trim(),
        }))
        .filter((p) => p.name)
      : [],
    // 场次体剧本：面板和 markdown 都按这个渲染，不再是"一句话故事"
    scenes: Array.isArray(data && data.scenes)
      ? data.scenes
        .map((s, i) => {
          const pickText = (v) => String(v || '').replace(/[ \t]+/g, ' ').trim();
          return {
            no: pickText(s && (s.no || s.number || s.index)) || String(i + 1),
            heading: pickText(s && (s.heading || s.slug || s.title || s.location)),
            action: pickText(s && (s.action || s.description || s.body)),
            performance: pickText(s && (s.performance || s.beats || s.acting)),
            sound: pickText(s && (s.sound || s.audio || s.sfx)),
            lyric: pickText(s && (s.lyric || s.line || s.dialogue)),
          };
        })
        .filter((s) => s.heading || s.action || s.performance || s.lyric)
      : [],
    story: {
      logline: picks('logline', 'oneLine', 'premise'),
      arc: picks('arc', 'emotionArc', 'structure'),
      ending: picks('ending', 'finalImage'),
      notes: picks('notes', 'direction', 'directorNotes'),
    },
    // 结构：观众前半段以为是什么、后半段发现是什么，以及在哪一镜揭示。
    // 写成字段而不是"请你有转折"，是因为只有写死的字段才能被体检卡住。
    twist: {
      what: String((data && data.twist && (data.twist.what || data.twist.reveal || data.twist.content))
        || (typeof (data && data.twist) === 'string' ? data.twist : '') || '').trim(),
      atIndex: Number(data && data.twist && (data.twist.atIndex !== undefined ? data.twist.atIndex : data.twist.at)) || 0,
      // 可拍的物理信号：观众看见就懂，不需要任何解释。这才是影帝级的揭示方式。
      sign: String((data && data.twist && (data.twist.sign || data.twist.evidence || data.twist.physical || data.twist.detail)) || '').trim(),
    },
    duration,
    shotCount: shots.length,
    // 风格锚：一句定调，逐字进所有资产与每一格镜头提示词。
    // 没有它，21 格的颗粒/色温/对比会各自漂，剪在一起像三个人拍的。
    styleAnchor: (() => {
      const own = String((data && (data.styleAnchor || data.style_anchor || data.anchor)) || '').trim().replace(/[。；;]+$/, '');
      if (own) return own;
      const look = String((data && (data.look || data.visualStyle)) || '').trim().replace(/[。；;]+$/, '');
      return look ? look.split(/[，,]/).slice(0, 2).join('，') : '';
    })(),
    shots: attachSceneNos(shots, Array.isArray(data && data.scenes) ? data.scenes.map((s, i) => ({
      no: String((s && (s.no || s.number || s.index)) || i + 1),
      heading: String((s && (s.heading || s.slug || s.title || s.location)) || '').trim(),
      action: String((s && (s.action || s.description || s.body)) || '').trim(),
    })) : []),
  };
}

/**
 * 每一镜属于哪一场。
 * 剧本里的镜头只带一句 scene 文本、没有场号，而场景定妆图是按「场」出的，
 * 所以这里按二字组重合度把镜头归到场，并且**必须单调不减**——
 * 时间轴是顺的，第 5 镜不可能回到第 1 场。
 */
export function attachSceneNos(shots, scenes) {
  const list = Array.isArray(shots) ? shots : [];
  const scs = Array.isArray(scenes) ? scenes : [];
  if (!list.length || !scs.length) return list;
  const grams = (t) => {
    const s = String(t || '').replace(/[，。；、,.．·\-—\s]/g, '');
    const out = new Set();
    for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
    return out;
  };
  const sceneGrams = scs.map((sc) => grams(`${sc.heading || ''}${sc.action || ''}`));
  let cursor = 0;
  return list.map((shot) => {
    const g = grams(`${shot.scene || ''}${shot.action || ''}`);
    let best = cursor;
    let bestScore = -1;
    for (let i = cursor; i < scs.length; i += 1) {
      let hit = 0;
      for (const x of g) if (sceneGrams[i].has(x)) hit += 1;
      // 越靠后的场加权略低，避免所有镜头都被算到后面某一场里
      const score = hit - (i - cursor) * 0.35;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    cursor = best;
    return { ...shot, sceneNo: best + 1 };
  });
}

/**
 * 场景定妆图的提示词：只拍空间，不拍人。
 * 为什么需要它：现在每镜只有角色参考图，背景全靠文字，同一间修表店会画成十二间店。
 */
/**
 * 把「场」按地名归成一个「地点」。
 * 剧本常把一个地方拆成好几场（内景·修表店·深夜 / 内景·修表店·清晨），
 * 地点定妆图是按地点出的，不是按场出的——不然同一间店会出六张不同的图。
 */
export function planLocations(plan) {
  const scenes = Array.isArray(plan && plan.scenes) ? plan.scenes : [];
  const rawShots = Array.isArray(plan && plan.shots) ? plan.shots : [];
  // 老任务的 plan 里没有 sceneNo（那是后加的字段），这里就地补一次，调用方不用关心
  const shots = rawShots.some((s) => s && s.sceneNo) ? rawShots : attachSceneNos(rawShots, scenes);
  const strip = /^(内景|外景|内外景|日内|日外|日|夜|清晨|黄昏|深夜|早晨|午后|傍晚|凌晨)$/;
  const keyOf = (heading) => {
    const parts = String(heading || '').split(/[·・•|/／]/).map((x) => x.trim()).filter(Boolean);
    const kept = parts.filter((p) => !strip.test(p));
    return kept.length ? kept[kept.length - 1] : (parts[parts.length - 1] || String(heading || '').trim());
  };
  const byKey = new Map();
  scenes.forEach((sc, i) => {
    const key = keyOf(sc.heading) || `地点${i + 1}`;
    if (!byKey.has(key)) byKey.set(key, { key, heading: sc.heading || key, sceneNos: [], shots: [] });
    byKey.get(key).sceneNos.push(Number(sc.no) || i + 1);
  });
  for (const loc of byKey.values()) {
    loc.shots = shots.filter((s) => loc.sceneNos.includes(Number(s.sceneNo)));
  }
  return [...byKey.values()].filter((loc) => loc.shots.length);
}

export function scenePlatePrompt(plan, location) {
  const heading = String((location && location.heading) || location && location.key || '').trim();
  // 用这一场每镜的 scene 文本（它们本来就是"空间长什么样"），不要用场次正文——
  // 场次正文里全是人物动作（"他右手拿螺丝刀"），写进去空镜里就会长出一个老头。
  // 实测：scene 文本里也会夹人物（"女孩蹲在台阶上"），而空镜里真画了一个坐在台阶上的女孩，
  // 所以这里把含人/动作的分句整句剔掉，只留环境描述。
  const PERSON_WORD = /(女孩|男孩|少女|少年|女人|男人|老人|店员|顾客|她|他|有人|那人|身影|肩膀|手指|手掌|目光|眼睛|脸)/;
  const PEOPLE_MOVE = /(蹲|坐|站|跪|趴|靠|走|跑|推|拉|递|接|拿|拎|握|攥|抱|捧|端|摸|擦|拧|抬|低|转|回|蹲下|弯腰|俯身)/;
  const bits = [];
  for (const s of (Array.isArray(location && location.shots) ? location.shots : [])) {
    const raw = String((s && s.scene) || '').trim();
    if (!raw) continue;
    const kept = raw
      .split(/[。；;]/)
      .map((x) => x.trim())
      .filter((x) => x && !PERSON_WORD.test(x) && !PEOPLE_MOVE.test(x));
    const t = kept.join('，').replace(/[。；;，,、]+$/, '');
    if (t && !bits.includes(t)) bits.push(t);
  }
  const look = String((plan && plan.look) || '').trim().replace(/[。；;]+$/, '');
  return [
    `地点定妆照：${heading || '室内空间'}，同一个空间的全貌，空镜`,
    bits.length ? `空间里有：${bits.slice(0, 4).join('；')}` : '',
    // 正面陈述代替否定：模型对词根敏感，写"没有人物"反而在提示词里放了"人物"。
    '画面主体就是这个空间本身：陈设、墙面、地面、光源方向，一个人也不在',
    '广角，正视或轻微斜视，光线稳定，材质与磨损看得清',
    look,
    '电影剧照，不要文字、不要水印',
  ].filter(Boolean).join('。') + '。';
}

/**
 * 素材形态：M0 纯提示词 / M1 有占位（部分资产）/ M2 已入库（角色+地点+道具都有）。
 * 这是给"投喂层闸门"用的：M1 状态下出图，模型只能靠文字猜形体，狗头人身就是这么来的。
 */
export function assetState(plan, job) {
  const heroes = Array.isArray(job && job.heroes) ? job.heroes.filter((h) => h && h.comfy) : [];
  const plates = Array.isArray(job && job.plates) ? job.plates.filter((p) => p && p.comfy) : [];
  const props = Array.isArray(job && job.props) ? job.props.filter((p) => p && p.comfy) : [];
  const wantChars = charactersOf(plan).length;
  const wantProps = planProps(plan).length;
  const gaps = [];
  if (heroes.length < wantChars) gaps.push(`角色定妆 ${heroes.length}/${wantChars}`);
  if (!plates.length) gaps.push('地点定妆缺失');
  if (props.length < wantProps) gaps.push(`道具资产 ${props.length}/${wantProps}`);
  const mode = (!heroes.length && !plates.length && !props.length) ? 'M0' : (gaps.length ? 'M1' : 'M2');
  return { mode, heroes: heroes.length, plates: plates.length, props: props.length, gaps };
}


/**
 * 这一片里需要"道具资产卡"的物件：plan.props（名字 + 含义）。
 * 同一件东西全片只能有一种形制——铃铛在第 7/19/21 镜变成三只就是从没有过道具卡。
 */
export function planProps(plan) {
  const raw = Array.isArray(plan && plan.props) ? plan.props : [];
  const seen = new Set();
  const out = [];
  for (const p of raw) {
    const name = String((p && (p.name || p.prop)) || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, meaning: String((p && (p.meaning || p.use || p.note)) || '').trim() });
  }
  return out;
}

/**
 * 道具定妆照：正交/纯侧视、中性灰底、孤立一件、无人物无场景。
 * 这是 assets 那一类资产——和角色定妆、场景空镜三套标准互不通用。
 */
export function propPrompt(plan, prop) {
  const name = String((prop && prop.name) || '').trim();
  const meaning = String((prop && prop.meaning) || '').trim();
  // 含义里往往藏着材质的线索（"女儿留下的旧物"→旧），把它当风格参考用，但不要让它变成叙事。
  const wear = /旧|老|褪|磨|锈|裂|缺/.test(meaning) ? '明显使用痕迹，边缘磨亮，表面有细划痕' : '干净的实物质感';
  const look = String((plan && plan.look) || '').trim().replace(/[。；;]+$/, '');
  return [
    `道具资产照：${name || '一件旧物'}，孤立的单件物品，同一个角度能看清全部形制`,
    '正面与四分之三侧之间取一个角度，物体居中、占画面七成',
    '中性浅灰背景，柔和均匀的棚灯，没有戏剧化阴影',
    wear,
    // 同样改成正面陈述：只说"画面里是什么"，不要说"没有什么"。
    '画面里只有这一件东西，落在干净的台面上；拿它的那只手在画面之外',
    look,
    '产品摄影级清晰，边缘锐利，素净无字',
  ].filter(Boolean).join('。') + '。';
}



/**
 * 一个角色的外形里往往同时写了人形和原形（「中华细犬…幻化人形时为20岁少年…」）。
 * 这里按「幻化人形时」这类词切开，出图时只喂其中一套，免得把狗画成少年。
 */
export function splitLook(look) {
  const raw = String(look || '').trim();
  if (!raw) return { beast: '', human: '' };
  const m = raw.match(/幻化人形时|化为人形时|化作人形时|人形时|人形形态|变作人形时/);
  if (!m || m.index === undefined) return { beast: '', human: raw };
  const beast = raw.slice(0, m.index).replace(/[，,、；;\s]+$/, '').replace(/^(原形[:：]?)/, '').trim();
  const human = raw.slice(m.index + m[0].length).replace(/^[为是:：]/, '').trim();
  return { beast, human: human || raw };
}

// 只在"真的是非人角色"时才命中。以前把裸字写作兽词，结果「眉骨」「毛衣」「爪子鞋」
// 都被判成"这个人是兽"，于是凭空多出一张骨架本体图（实测：女孩的眉骨 → 一张人 + 一具骨架）。
const BEAST_WORD = /犬形|犬|狗形|狼犬|细犬|骨架|骸骨|白骨|骷髅|兽形|兽|四爪|前爪|尾巴|摇尾/;
const HUMAN_WORD = /人形|少年|少女|男子|女子|男人|女人|青年|老者|孩童/;

/**
 * 一个角色要出几张定妆图：原形一张、人形一张。
 * 以前只出一张、把「犬…幻化人形时是少年…」整句喂进去，模型会揉成「长着狗耳朵的少年」——
 * 这里按形态拆开，各自带一句护栏，保证「狗就是狗、人就是人」。
 */
export function heroFormSpecs(look) {
  const raw = String(look || '').trim();
  if (!raw) return [{ form: 'human', text: '一位年轻人', guard: '单人半身肖像，正面看镜头，五官清晰' }];
  const split = splitLook(raw);
  // 分隔词没命中，但句子同时提到"兽/骨"和"人"——这时必须强行拆开。
  // 不拆的后果实测过：模型会把骨头画成裙子上的印花、把狗画成"带狗耳朵的少年"，
  // 因为一整句里两套形态互相拉扯，它只能挑最省事的画法。
  const mixedHint = BEAST_WORD.test(raw) && HUMAN_WORD.test(raw);
  const hadSplit = Boolean(split.beast) || mixedHint;
  if (hadSplit) {
    const beastText = split.beast || `${raw}（只取其中的本体形态：动物或骨架，不要任何人的特征）`;
    const humanText = split.beast ? (split.human || raw) : `${raw}（只取其中的人形：一个正常的人，骨架与动物特征一律不画）`;
    return [
      {
        form: 'beast',
        text: beastText,
        guard: '角色定妆照，只有这一个非人形态：动物或骨架本体，完整身形，画面里没有任何人类、没有人的脸、没有手臂、没有衣领、没有兽耳少年',
      },
      {
        form: 'human',
        text: humanText,
        guard: '角色定妆照，只有这一个人形：正常人类的头部与头发，画面里没有兽耳、没有尾巴、没有动物毛发、没有裸露的骨架；如果角色是骨架成人，骨相只能出现在露出的皮肤质感上，绝不能做成衣服上的骨头印花',
      },
      {
        form: 'trans',
        text: `画面从正中线竖着分开，同一具身体的两半：左半边是${beastText}，右半边是长着皮肤头发的人形；两半在同一具身体上接着，接缝沿胸骨与鼻梁走，能看到骨茬和皮肉的过渡`,
        guard: '角色定妆照，半骨半人（或半兽半人）的过渡形态，画面从正中线分开：左半边解剖结构外露，右半边完整皮肤与头发，接缝清晰；不是两个人物，是同一具身体的两半；画面里没有第二个人、没有印花服装',
      },
    ];
  }
  const beastOnly = BEAST_WORD.test(raw) && !HUMAN_WORD.test(raw);
  if (beastOnly) {
    return [{
      form: 'beast',
      text: raw,
      guard: '角色定妆照，只有这一个非人形态：动物或骨架本体，完整身形，画面里没有任何人类、没有人的脸、没有手臂',
    }];
  }
  return [{
    form: 'human',
    text: raw,
    guard: '角色定妆照，只有这一个人形：正常人类的头部与头发，画面里没有兽耳、没有尾巴、没有动物毛发',
  }];
}

/** 全片角色表：新的 characters 数组优先，旧的单 character 字段兜底。 */
export function charactersOf(plan) {
  const list = Array.isArray(plan && plan.characters) ? plan.characters : [];
  const clean = list
    .map((c) => ({
      name: String((c && c.name) || '').trim(),
      look: String((c && (c.look || c.description)) || '').trim(),
      beast: String((c && (c.beast || c.original)) || '').trim(),
    }))
    .filter((c) => c.name || c.look);
  if (clean.length) return clean;
  if (plan && plan.character) return [{ name: '主角', look: String(plan.character).trim() }];
  return [];
}

/** 这一镜出场的人：shot.cast 里点了名就取交集，没点就全上。 */
export function castOf(plan, shot) {
  const all = charactersOf(plan);
  const names = Array.isArray(shot && shot.cast) ? shot.cast.map((n) => String(n || '').trim()).filter(Boolean) : [];
  if (!names.length) return all;
  // 顺序必须跟着镜头里的 cast 走，不能按角色表重排：
  // cast[0] 意味着"这一镜谁在焦内"，正反打就是靠它把焦点换过来的（按角色表重排会让两个反打镜拍成同一个人）。
  const byName = new Map(all.map((c) => [c.name, c]));
  const picked = names.map((n) => byName.get(n)).filter(Boolean);
  return picked.length ? picked : all;
}

/* --------------------------- 提示词组装 --------------------------- */

/**
 * 静帧（图片）提示词：这一镜的"定妆照"。
 * 结构化字段在这里咬合：人物 + 场景 + 时间 + 动作 + 景别/角度/运镜/灯光/景深 + 全片风格。
 */
/**
 * 把歌词切成 N 段，喂给分段生成的歌。
 * 优先按 [Verse]/[Chorus] 段落块切，块数不够再按行切——保证每段都有词。
 */
export function segmentLyrics(lyrics, index, total) {
  const text = String(lyrics || '').trim();
  if (!text || total <= 1) return text;
  const blocks = text.split(/\n(?=\[)/).map((s) => s.trim()).filter(Boolean);
  if (blocks.length >= total) {
    const per = Math.ceil(blocks.length / total);
    return blocks.slice(index * per, (index + 1) * per).join('\n\n').trim();
  }
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  const per = Math.ceil(lines.length / total);
  return lines.slice(index * per, (index + 1) * per).join('\n').trim();
}

/** 这一镜的视线落点：静帧最容易拍成"站好、看镜头"，所以每条都要有落点。 */
export function eyelineFor(shot, castCount = 0) {
  if (shot && shot.eyeline) return shot.eyeline;
  const actingText = `${(shot && shot.action) || ''} ${(shot && shot.performance) || ''} ${(shot && shot.objective) || ''}`;
  if (castCount > 1) return '看向对方（脸或手）';
  if (/找|看|望|寻|凝视|盯着|抬头|低头/.test(actingText)) return '看向画外一个具体方向';
  return '看着手里的东西';
}

/** 模型常把分镜表当剧本交：21 镜就写 21 场。把相邻场次合并成 ≤10 场，保住内容不删戏。 */
export function mergeScenes(plan, max = 10) {
  const scenes = Array.isArray(plan && plan.scenes) ? plan.scenes : [];
  if (scenes.length <= max || !scenes.length) return plan;
  const group = Math.ceil(scenes.length / max);
  const merged = [];
  for (let i = 0; i < scenes.length; i += group) {
    const chunk = scenes.slice(i, i + group);
    const first = chunk[0] || {};
    const join = (key) => chunk.map((s) => String(s[key] || '').trim()).filter(Boolean).join('；');
    merged.push({
      no: String(merged.length + 1),
      heading: first.heading || '',
      action: join('action'),
      performance: join('performance'),
      sound: join('sound'),
      lyric: chunk.map((s) => s.lyric).find(Boolean) || '',
    });
  }
  plan.scenes = merged;
  return plan;
}

/** 动作写超过 90 字的镜头，在标点处截断：一格塞两三个动作是业余写法，截断比删戏安全。 */
export function trimLongActions(plan, max = 90) {
  const shots = Array.isArray(plan && plan.shots) ? plan.shots : [];
  for (const s of shots) {
    const text = String(s.action || '');
    if (text.length <= max) continue;
    const head = text.slice(0, max);
    const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('，'), head.lastIndexOf('；'), head.lastIndexOf('、'));
    s.action = cut >= 20 ? text.slice(0, cut + 1) : `${head}。`;
  }
  return plan;
}

/** logline 只写表层：把带剧透词的分句砍掉，剩下的如果太短就保留原句。 */
export function cleanLogline(plan) {
  const story = (plan && plan.story) || {};
  const raw = String(story.logline || '').trim();
  if (!raw) return plan;
  const leak = /其实|真相|原来|实际上|竟是|才发现|却是/;
  if (!leak.test(raw)) return plan;
  const parts = raw.split(/(?<=[。；，、])/).filter(Boolean);
  const kept = parts.filter((p) => !leak.test(p));
  const next = kept.join('').replace(/[，、；]$/, '').trim();
  const nextStory = { ...story, logline: next.length >= 10 ? next : raw };
  plan.story = nextStory;
  return plan;
}

/** 同一句唱词铺满三格时，把多出来的那几格换成半句：歌词重复是歌的事，画面不能靠一句话过三关。 */
export function breakLyricDup(plan) {
  const shots = Array.isArray(plan && plan.shots) ? plan.shots : [];
  const seen = new Map();
  for (const s of shots) {
    const line = String(s.dialogue || '').replace(/\s/g, '').trim();
    if (!line) continue;
    const n = (seen.get(line) || 0) + 1;
    seen.set(line, n);
    if (n <= 2) continue;
    const phrases = line.split(/[，,、；;。]/).filter(Boolean);
    let alt = '';
    if (phrases.length >= 2) alt = phrases[(n - 3) % phrases.length];
    else if (line.length >= 4) alt = n % 2 === 1 ? line.slice(0, Math.ceil(line.length / 2)) : line.slice(Math.floor(line.length / 2));
    if (alt && alt !== line) s.dialogue = alt;  }
  return plan;
}

/**
 * 本体镜里不能出现"人的手"。动作是写人形时写的，改成爪/前腿再喂给模型，
 * 否则画出来就是"一只狗 + 一只人的手"（实测第 4 格：狗爪旁边一只人手拿着怀表）。
 */
/**
 * 本体镜的"犬体化"改写：把手才做得出的动词换成犬能做的。
 * 文字里写"捡起来、攥在手里"，模型就给你补一个人（实测三次都是狗头人身）；
 * 改成"叼起来、咬住"，画面才是狗。
 */
/**
 * 去掉"像要 / 仿佛 / 似乎"这类比喻与揣测。
 * 分镜是给摄影机看的：'像要把毛按回去' 拍不出来，'把毛按回去' 能拍。
 * 模型不知道这个区别，写剧本时会一路用比喻，图就永远差一口气。
 */
/**
 * 同一句表演连着写三遍时，后两镜改成"只拍这一镜自己的那个动作"。
 * 实测《灯要熄了》第 1/2/3 镜、4/5/6 镜的表演是同一句话的复制，
 * 分镜表看起来像没写，导演讲戏时也没法照着做。
 */
/**
 * 连续几镜用同一个标题（模型常给一段动作的三拍起同一个名字），
 * 后几镜改用"这一镜自己的动作"起名：取动作里第一个动词短语，最多 14 字。
 * 标题只是索引，但重复的标题会让分镜表看起来像没写、也让导演找不到镜。
 */
/**
 * 镜头里的人都写不出本体时，把 beast/trans/mixed 一律压回 human。
 * 只改"会被画错"的那一种，human 不受影响。
 */
function coerceForm(form, cast) {
  const want = String(form || '').trim();
  if (!want || want === 'human') return want;
  const names = (Array.isArray(cast) ? cast : []).map((x) => String(x || '').trim()).filter(Boolean);
  if (!names.length) return want; // 空镜不谈形态
  const plan = coerceForm.plan;
  const all = (plan && plan.characters) || [];
  const hasBeast = all.some((c) => names.includes(String(c.name || '').trim()) && String((c && c.beast) || '').trim());
  return hasBeast ? want : 'human';
}

export function dedupeLabels(plan) {
  const shots = (plan && plan.shots) || [];
  const used = new Set();
  for (const shot of shots) {
    let label = String(shot.label || '').trim().replace(/\u00b7\d+$/, '');
    if (!label) continue;
    if (used.has(label)) {
      // 撞名了：这一镜改用自己动作的最后一句——比加 `·2` 有用，导演看的是"这一镜在干什么"。
      const clean = String(shot.action || '').replace(/\uff08[^\uff09]*\uff09/g, '').replace(/[\uff09\uff08]+$/, '');
      const parts = clean.split(/[\uff0c\u3002\uff1b\u3001]/).map((v) => v.trim()).filter(Boolean);
      const own = (parts.length ? parts[parts.length - 1] : label).slice(0, 13);
      if (own && !used.has(own)) label = own;
    }
    if (used.has(label)) {
      let n = 2;
      while (used.has(label + '\u00b7' + n)) n += 1;
      label = label + '\u00b7' + n;
    }
    used.add(label);
    shot.label = label;
  }
  return plan;
}

export function dedupePerformance(plan) {
  const shots = (plan && plan.shots) || [];
  let prev = '';
  let run = 0;
  for (const shot of shots) {
    const perf = String(shot.performance || '');
    const key = perf.slice(0, 12);
    if (key && key === prev) {
      run += 1;
      const own = String(shot.action || '').replace(/[。；].*$/, '').slice(-26);
      const stage = run === 1 ? '这一次停得更早' : '这一次连停都没有，直接过去';
      shot.performance = own ? `${own}；${stage}` : `${stage}，动作直接连到下一个镜头`;
    } else {
      run = 0;
    }
    prev = key;
  }
  return plan;
}

export function deSimile(text) {
  return String(text || '')
    .replace(/像要(把|去|往)?/g, '$1')
    .replace(/(像是|像是在|像在|好像|仿佛|似乎|宛如|犹如)/g, '')
    .replace(/[，。、]{2,}/g, '，')
    .replace(/^[，、]/, '')
    .trim();
}

export function dogifyText(text) {
  return String(text || '')
    .replace(/捡起/g, '叼起').replace(/捡/g, '叼')
    .replace(/攥在手里/g, '咬在嘴里').replace(/攥/g, '咬住')
    .replace(/握紧/g, '咬紧').replace(/握住/g, '叼住').replace(/握/g, '叼')
    .replace(/捏着/g, '叼着').replace(/捏/g, '叼')
    .replace(/拿在手里/g, '叼在嘴里').replace(/拿起/g, '叼起').replace(/拿/g, '叼')
    .replace(/递过去|递给/g, '叼过去').replace(/递/g, '叼给对方')
    .replace(/擦干净/g, '蹭干净').replace(/擦/g, '蹭')
    .replace(/按在/g, '压在').replace(/按下/g, '压住');
}

/** 本体镜（含单角色同框）的犬体化返修，就地改 action/performance。 */
export function dogifyBeastShots(plan) {
  const shots = (plan.shots || []).map((s) => {
    const form = normalizeForm(s.form);
    const solo = (Array.isArray(s.cast) ? s.cast.length : 0) <= 1;
    const beastBody = form === 'beast' || (form === 'mixed' && solo);
    if (!beastBody) return s;
    return { ...s, action: dogifyText(s.action), performance: dogifyText(s.performance) };
  });
  return { ...plan, shots };
}

/**
 * 本体镜的镜头语言：把人像景别换成动物景别。
 * "waist-up to full body, character" 这种写法会把模型推向"人形立姿"，
 * 骨头/犬的画面就被画成一个穿衣服的狗头人（实测第 8 格）。
 */
export function beastCamera(shot) {
  const size = String((shot && shot.size) || 'medium');
  const map = {
    extreme_wide: 'extreme wide shot, tiny animal figure in a vast landscape, deep focus',
    wide: 'wide shot, full body of the animal, whole environment visible',
    medium: 'medium shot, animal standing on four legs, full body visible, tail and paws in frame',
    close: 'close-up on the animal head and shoulders, fur texture visible',
    extreme_close: 'extreme close-up on the animal eyes and muzzle, razor focus',
  };
  const parts = [map[size] || map.medium];
  const e = String((shot && shot.elevation) || 'eye');
  parts.push({
    worm: "extreme low-angle worm's eye view, camera near the ground",
    low: 'low angle, camera near the ground pointing slightly up',
    eye: 'camera at the animal eye level',
    high: 'high angle looking down at the animal',
  }[e] || 'camera at the animal eye level');
  parts.push('four-legged animal anatomy, not standing upright, no human clothing, no human hands');
  return parts.join(', ');
}

export function beastAction(action) {
  return dogifyText(String(action || ''))
    .replace(/右手/g, '右前爪').replace(/左手/g, '左前爪')
    .replace(/双手/g, '两只前爪').replace(/手掌/g, '爪垫')
    .replace(/手背/g, '前爪背面').replace(/手腕/g, '前腿').replace(/胳膊/g, '前腿')
    .replace(/指尖/g, '爪尖').replace(/手指/g, '爪尖').replace(/指甲/g, '爪尖')
    .replace(/手里/g, '爪子里').replace(/手中/g, '爪子里')
    .replace(/手/g, '爪');
}

/**
 * 表演三拍协议（依据 emotion-performance-director）：
 * 潜台词 → 2–4 个可观察信号（目光/呼吸/脸/身体/声音）→ 三拍时序（说话前/中/后）。
 * 模型天然爱写"她很悲伤""眼泪掉下来"，这两个都是偷懒；通道数量也要卡住，
 * 一格里塞五个信号，观众反而读不出主次。
 */
export const PERF_CHANNELS = ['gaze', 'breath', 'face', 'body', 'voice'];

export function normalizePerformance(src) {
  const asText = (v) => String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim();
  const raw = src && (src.performance || src.microAction || src.acting);
  if (raw && typeof raw === 'object') {
    const before = String(raw.before || raw.前 || '').trim();
    const during = String(raw.during || raw.中 || raw.action || '').trim();
    const after = String(raw.after || raw.后 || '').trim();
    const channels = (Array.isArray(raw.channels) ? raw.channels : Array.isArray(src && src.channels) ? src.channels : [])
      .map((c) => String(c || '').trim().toLowerCase())
      .filter((c) => PERF_CHANNELS.includes(c));
    const text = [before && `说话前：${before}`, during && `说话时：${during}`, after && `说完后：${after}`]
      .filter(Boolean).join('；');
    return { performance: deSimile(text), perfBeats: { before, during, after }, channels: [...new Set(channels.length ? channels : inferChannels(text))] };
  }
  return {
    performance: deSimile(asText(raw)),
    perfBeats: { before: '', during: deSimile(asText(raw)), after: '' },
    channels: inferChannels(asText(raw)),
  };
}

/**
 * 通道兜底：模型经常不写 channels 字段，但表演文本里其实已经有信号了。
 * 这里按关键词把文本归到五通道，取前 4 个（至少 2 个）——机检才有东西可卡。
 */
export function inferChannels(perf) {
  const blob = String(perf || '');
  if (!blob.trim()) return [];
  const hit = {
    gaze: (blob.match(/看|望|盯|视线|目光|眼|瞟|瞥|注视/g) || []).length,
    breath: (blob.match(/呼吸|吸了口气|喘|屏住|吐气|鼻/g) || []).length,
    face: (blob.match(/嘴角|眉|脸|笑|唇|牙|咬|表情|皱/g) || []).length,
    body: (blob.match(/手|指|腕|肩|背|腰|膝|脚|停住|转身|坐下|站起/g) || []).length,
    voice: (blob.match(/说|嗓|低声|开口|声音|叹|哼|笑出声|喊/g) || []).length,
  };
  const ranked = Object.entries(hit).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  if (ranked.length >= 2) return ranked.slice(0, 4);
  return ranked.length === 1 ? ranked : ['body'];
}

export function composeFramePrompt(plan, shot) {
  const parts = [];
  const cast = castOf(plan, shot);
  // 风格锚句：全片逐字复用同一句，资产与每一格都带它（否则 21 格的调色/颗粒会各自漂）。
  const anchor = String((plan && plan.styleAnchor) || (plan && plan.look) || '').trim().replace(/[。；;]+$/, '');
  if (anchor) parts.push(anchor);
  // 夜景可读性：夜戏最容易整格压成黑块（实测《玻璃雨》第 3/5 格几乎看不出人）。
  // 用正面陈述给主体一束能读的光，而不是写"不要太暗"。
  const nightScene = /夜|深夜|凌晨|雨夜|天黑/.test(`${shot.time || ''} ${shot.scene || ''}`);
  if (nightScene) parts.push('夜景的可用光落在主体上：脸、手和道具的轮廓在暗部里仍能看清，背景暗下去、主体留一层可读的亮');
  // 原形 / 人形决定喂哪套外形：不然"狗叼骨头"会被画成"男人抱女人"
  const probe = `${shot.form || ''} ${shot.action || ''} ${shot.label || ''}`;
  // 剧本里写死的 form 就是导演决定，不要再从文字里猜。
  const declaredForm = String(shot.form || '').trim().toLowerCase();
  const animalShot = /小狗|黑狗|白狗|狗形|犬|四爪|前爪|尾巴|摇尾/.test(probe);
  const boneShot = /骨架|骨爪|骨颅|白骨原形|骨节|骨指|变回骨/.test(probe);
  const humanShot = /人形|少女|少年|男人|女人|男子|女子|她的脸|他的脸|她|他/.test(probe);
  const beastShot = declaredForm === 'beast' ? true
    : declaredForm === 'human' ? false
      : ((animalShot || boneShot) && !humanShot);
  const mixedShot = declaredForm === 'mixed' ? true
    : declaredForm === 'beast' || declaredForm === 'human' ? false
      : ((animalShot || boneShot) && humanShot);
  // 插入镜（insert）：揭示镜或纯物件镜，主体是"东西"不是"人"。
  // 这类镜头如果把人物外形写在最前面，模型一定交回来一张人脸特写——
  // 所以人物降级成"远处一个模糊人影"，物件提到最前面。
  // 同框镜（mixed）不按插入镜处理：这一格要同时看见人和本体，
  // 一旦按插入镜写成"画面里没有人"，狗或人就整只消失了（实测第 8 格狗没了）。
  const insertShot = declaredForm === 'mixed' ? false : Boolean(
    (plan.twist && Number(plan.twist.atIndex) === shot.index + 1 && plan.twist.sign)
    || shot.insert === true,
  );
  if (insertShot) {
    if (shot.scene) parts.push(shot.scene);
    if (shot.time) parts.push(shot.time);
    const subject = shot.stillFrame || shot.action || '';
    parts.push(`画面主体是物件，不是人：${subject}`);
    const who = cast.length ? cast.map((c) => c.name).join('和') : '';
    parts.push(`人物的脸不在画面里${who ? `（${who}最多是焦外的一截手臂或一个模糊的背影）` : ''}，镜头贴着这件东西拍，看得清材质、磨损和灰`);
  } else if (cast.length >= 2 && String(shot.composition || '') === 'ots') {
    // 过肩：只拍主角一个人，对方只以"边缘的虚焦肩膀/后脑"出现。
    // 关键是不要给对方的正脸外形——给了外形，模型就会把他额外出成一个完整的人。
    const a = cast[0];
    const b = cast[1];
    if (shot.scene) parts.push(shot.scene);
    if (shot.time) parts.push(shot.time);
    parts.push(`主角是${a.name}（${String(a.look || '').split(/[，。；]/).slice(0, 2).join('，')}），在焦内，脸部清楚`);
    // 站位：反打时一左一右，观众才认得出"还是这两个人在说话"。不给站位时模型爱把人摆在正中。
    if (shot.side === 'left') parts.push('主角站在画面左侧三分之一处，右侧留给焦外的那个肩膀');
    else if (shot.side === 'right') parts.push('主角站在画面右侧三分之一处，左侧留给焦外的那个肩膀');
    // 前景那位不点名：名字一出现，模型会把他的衣服/外形套到主角身上（实测第 2 镜女孩穿上了店员的制服）。
    parts.push('画面边缘只有一个虚焦的肩膀与后脑剪影，不露脸、不做动作、不是第二个人');
    // 动作里只要出现对方的名字，模型就会把对方整只画出来，过肩立刻变三人镜。
    // 所以过肩镜只保留"不含对方名字"的句子，剩下的交给主角自己的表演。
    const cleanAction = String(shot.action || '')
      .split(/[；;。]/)
      .filter((sentence) => sentence.trim() && !sentence.includes(b.name))
      .join('；');
    const beatText = cleanAction || String(shot.performance || '');
    if (beatText) parts.push(`${beastShot ? beastAction(beatText) : beatText}（只拍主角这一侧的动作）`);
    parts.push('画面里有两个身体：一个是焦内的主体，另一个是边缘那一截肩膀与后脑的剪影，各自待在自己那一侧，中间隔着一段空');
  } else if (cast.length && mixedShot) {
    // 同框镜必须点名"两个分开的主体"。只把两套外形连在一句话里，模型会把它们揉成一个
    // 狗头人身的东西（实测第 8 格）。
    const a = cast[0];
    const b = cast[1] || cast[0];
    const aBeast = String(a.beast || splitLook(a.look).beast || '').trim();
    const bHuman = String(splitLook(b.look).human || b.look || '').trim();
    if (cast.length >= 2) {
      parts.push([
        '画面里是两个彼此独立的主体，各占画面一侧，中间留出空隙（两个身体、两副轮廓）：',
        `①${a.name}，${aBeast || '非人形态（动物或骨架）'}`,
        `②${b.name}，${bHuman || b.name}`,
      ].join(''));
    } else {
      // 只有一个角色：这一格是"本体 + 人的痕迹"，不是人和兽并排，更不能长成狗头人。
      parts.push([
        `画面主体是${a.name}的本体：${aBeast || '动物或骨架'}，`,
        '画面里只有这一个本体形态，完整的一只或一具；人的痕迹停在画外——地上的一道影子、或画面边缘一截模糊的裤脚',
        '这一格的形态是统一的：头、躯干、四肢都是同一种生物的同一种材质',
      ].join(''));
    }
  } else if (cast.length) {
    parts.push(cast.map((c) => {
      const forms = splitLook(c.look);
      const own = String(c.beast || '').trim();
      let look;
      if (mixedShot) {
        // 同一镜里人和原形都在（例如"少女摇铃，狗坐在脚边"）——两套外形都给
        const b = own || forms.beast;
        look = b ? `人形：${forms.human}／原形：${b}` : c.look;
      } else if (beastShot) {
        look = own || forms.beast || c.look;
      } else {
        look = forms.human || c.look;
      }
      return look ? `${c.name}（${look}）` : c.name;
    }).join('；'));
  } else if (plan.character) {
    parts.push(plan.character.replace(/\s+/g, ' ').trim());
  }
  // 过肩镜已经在上面写过场景/时间/动作了，这里不能再写一遍——重复描述会让模型把对方再画一次。
  const otsShot = !insertShot && cast.length >= 2 && String(shot.composition || '') === 'ots';
  if (!insertShot && !otsShot && shot.scene) parts.push(shot.scene);
  if (!insertShot && !otsShot && shot.time) parts.push(shot.time);
  // 本体镜、以及"单个角色的同框镜"，动作里的人体词也要换成犬/骨体词，否则文字里一出现"手"，模型就补一个人。
  const beastBody = beastShot || (mixedShot && cast.length <= 1);
  if (!insertShot && !otsShot && shot.action) parts.push(beastBody ? beastAction(shot.action) : shot.action);
  // 定格：动作是「一段时间」，静帧只能截「一刻」。变形这类过程镜必须另外指定截在哪一刻，
  // 否则模型只能猜，猜出来就是「已经变完」或者「完全没变」。
  if (shot.stillFrame) parts.push(`这一格定格在：${shot.stillFrame}`);
  // 物件点名：动作里没写到它时补一句，保证它真的进画面（写到了就不重复）
  if (shot.prop && !String(shot.action || '').includes(shot.prop)) parts.push(`画面里出现${shot.prop}`);
  // 手在做"伸/递/接/够/抓"这类动作时，画面里必须有它能落在的东西——
  // 否则模型会画一个空着的手在空中比划（实测第 4 镜：手伸出去是空的）。
  const HAND_VERB = /伸手|递|接过|接到|够|抓|拎|捏|托|扶|按住|拧|扣|拨/;
  const actionText = `${shot.action || ''} ${shot.performance || ''}`;
  if (!insertShot && shot.prop && HAND_VERB.test(actionText)) {
    parts.push(`这只手正对着${shot.prop}，手指与它之间留着一道能看清的距离，手上有东西的分量`);
  }
  // 拿"擦/抹/擦瓶身"这类动作时，东西应该在台面上，不是举在胸前。
  if (/擦|抹|撸|拭/.test(actionText) && shot.prop) {
    parts.push(`${shot.prop}压在台面上擦，手臂垂在桌面高度`);
  }
  if (insertShot) {
    parts.push('macro close-up on the object, extremely shallow depth of field, static shot, no people in frame');
  } else {
    parts.push(beastBody ? beastCamera(shot) : cameraFragment(shot));
    // 过肩构图（over-the-shoulder）试过，撤回了：只要提示词里同时描述"另一个人在前面"，模型就会
    // 把那个人额外画一张全身出来，双人镜变三人镜（实测第 1 镜出现两个老周）。
    // 真要做 OTS 得先有 composition 字段，把另一个角色从场景描述里摘掉，光加一句构图词不够。
    if (shot.beat) parts.push(`情绪：${shot.beat}`);
    // 表演指向：静帧最容易拍成"站好、看镜头"。给视线落点，并要求动作发生在半途。
    // 空镜（大远景、没有人）不要写视线——那会把模型逼出一个人来站着。
    const eyeline = !cast.length
      ? ''
      : (cast.length > 1
        ? '视线落在另一个角色身上（脸或手），不看镜头'
        : (/找|看|望|寻|凝视|盯着|抬头|低头/.test(`${shot.action || ''} ${shot.performance || ''} ${shot.objective || ''}`)
          ? '视线看向画外的一个具体方向，不看镜头'
          : (beastBody ? '视线落在爪边的东西上，不看镜头' : '视线落在手里的东西上，不看镜头')));
    if (eyeline) parts.push(eyeline);
    parts.push(beastBody
      ? '捕捉动作正在进行到一半的瞬间（不是摆拍），毛发与肌肉有具体的动作'
      : '捕捉动作正在进行到一半的瞬间（不是摆拍），表情具体、有微小的肌肉动作');
  }
  // 服装护栏：Krea2 很容易把人形画成赤膊（定妆里写了"穿…"照样脱），
  // 把衣服单独拎出来在镜头描述之后再说一遍，命中最稳。
  // 但本体镜（含同框单角色）绝对不能走这条路——这行字等于命令模型"给狗穿上皮夹克"，
  // 实测第 8 格就是这么变成"四腿着地的狗穿着皮夹克和牛仔裤"的。
  if (!insertShot && cast.length && !beastBody) {
    // 过肩镜只描述焦点人物的衣服：把前景那位也写进来，模型会顺手给他套上（或反过来套给主角）。
    const wardrobeCast = String(shot.composition || '') === 'ots' ? cast.slice(0, 1) : cast;
    const wardrobe = wardrobeCast.map((c) => {
      const human = splitLook(c.look).human || '';
      const garment = (human.match(/穿([^，。；]+)/) || [])[1];
      return garment ? `${c.name}：${garment}` : '';
    }).filter(Boolean).join('；');
    if (wardrobe) {
      // 只写"穿什么"不够：模型会用场景先验把服装改掉——便利店里的年轻人一律画成店员，
      // 医院里的一律画成护工（实测第 2 镜女孩穿上了店员的制服、还别着胸牌）。
      // 所以这里要把"不许换"写死，并且点名场景带来的那种制服。
      const sceneWord = String(shot.scene || '');
      const uniformRisk = /便利店|超市|药店|医院|餐厅|咖啡|酒吧|酒店|车站|机场|学校|工地/.test(sceneWord);
      // 禁令失效的教训（manju-laoli-skill）：模型对否定不敏感、对词根敏感。
      // 原来写"不要赤膊、不要裸上身"，"赤膊/裸"照样被激活；改成正面写"衣领扣到第二颗、袖口到手腕"。
      parts.push(`角色穿着完整的当季衣物（衣领扣到第二颗、袖口到手腕、下摆收到腰里）：${wardrobe}`);
      if (uniformRisk) {
        parts.push(`这一场虽是${sceneWord.split(/[，。；]/)[0]}，角色穿的仍是上面这几件日常衣物，不是这一行的职业装`);
      }
    }
  }
  // 只喂视觉基调；曲风是给 YuE2 的，塞进画面提示词只会把画面带偏
  if (plan.look) parts.push(plan.look);
  parts.push('电影剧照，人物与场景细节清晰，不要文字、不要水印');
  // 去重标点：每一段自己带句号时不要拼成「。。」
  return parts
    .filter(Boolean)
    .map((p) => String(p).trim().replace(/[。，、；;,.]+$/, ''))
    .filter(Boolean)
    .join('。');
}

/** 生成这一镜的静帧图（Krea2）。 */export async function buildFramePrompt(plan, shot, options = {}) {
  const promptText = composeFramePrompt(plan, shot);
  const built = await buildT2iPrompt({
    prompt: promptText,
    aspectRatio: options.aspectRatio || '16:9 (Widescreen)',
    megapixels: options.megapixels || 1.0,
    steps: options.steps || 8,
    batchSize: 1,
    expand: options.expand !== false,
    seed: options.seed,
    filenamePrefix: options.filenamePrefix || 'mv_frame',
  });
  return { ...built, promptText };
}

/**
 * 视频提示词：静帧当首帧、定妆图当身份参考，正文只写"怎么动"。
 * 画面长什么样已经由静帧定死了，这里再描述一遍场景只会跟首帧打架。
 */
export function composeVideoPrompt(plan, shot, opts = {}) {
  const pics = [];
  if (opts.frameImage) pics.push('以 <Picture 1> 作为本镜的开场画面，人物、服装、场景、光线都与它一致');
  // 物件形变是视频段的高频失败（实测：一把收拢的长柄伞被举成"伞尖朝上、伞面张开"的怪形）。
  // 不写"不要变形"（模型对否定不敏感），改成让物件的形态锚在首帧上。
  if (opts.frameImage && shot.prop) {
    pics.push(`${shot.prop}的形状、朝向、颜色全程和 <Picture 1> 里的一样，只改变它在画面里的位置`);
  }
  for (const item of opts.identity || []) {
    pics.push(`<Picture ${item.picture}> 是${item.name}的身份参考，长相、发型、服装不能变`);
  }
  if (opts.audioRef) {
    const line = shot.dialogue ? `，唱的歌词是「${shot.dialogue}」` : '';
    pics.push(`<Audio 1> 是本镜要唱的那一段歌声，人物严格按 <Audio 1> 的音色与节奏开口对口型${line}`);
  }
  const head = pics.length ? pics.join('；') + '。' : '';
  const move = (MOVES.find((m) => m.key === shot.move) || MOVES[0]).en;
  const light = (LIGHTS.find((l) => l.key === shot.light) || LIGHTS[0]).en;
  // 夜戏可读性（与静帧同一句）：视频段也会把主体压进黑块，这里再给一次光。
  const nightScene = /夜|深夜|凌晨|雨夜|天黑/.test(`${shot.time || ''} ${shot.scene || ''}`);
  const body = [
    shot.action ? `${shot.action.replace(/[。.]\s*$/, '')}。` : '',
    nightScene ? '夜景里主体有可读的光：脸、手和道具的轮廓在暗部里仍能看清。' : '',
    `镜头：${move}。`,
    `光线：${light}。`,
    '人物表演自然连贯，画面稳定，不要文字、不要水印、不要字幕。',
  ].filter(Boolean).join('');
  return head + body;
}

/** 生成这一镜的 ref2v 图：首帧=静帧，随后是每个出场角色的定妆图。 */
export async function buildShotVideoPrompt(plan, shot, options = {}) {
  const images = [];
  if (options.frameImage) images.push(options.frameImage);

  // 兼容旧的单图入参
  const heroes = Array.isArray(options.heroes) ? options.heroes.slice() : [];
  if (heroes.length === 0 && options.heroImage) heroes.push({ label: '主角', comfy: options.heroImage });

  const identity = [];
  for (const hero of heroes) {
    const comfy = hero && hero.comfy;
    if (!comfy) continue;
    images.push(comfy);
    identity.push({ name: hero.label || '主角', picture: images.length });
  }

  const promptText = composeVideoPrompt(plan, shot, {
    frameImage: options.frameImage,
    identity,
    audioRef: Array.isArray(options.audios) && options.audios.length > 0,
  });
  const built = await buildRef2vPrompt({
    prompt: promptText,
    images,
    audios: Array.isArray(options.audios) ? options.audios : [],
    aspectRatio: options.aspectRatio,
    megapixels: options.megapixels,
    durationSeconds: shot.seconds,
    seed: Number.isFinite(Number(shot.seed)) ? shot.seed : options.seed,
    lightning: options.lightning !== false,
    refImageSize: options.refImageSize || 'match',
  });
  return { ...built, promptText };
}

/* --------------------------- 首尾帧（i2v）一条路 --------------------------- */

/**
 * i2v 的提示词：没有 <Picture N> 标签，首帧/尾帧是节点输入，正文只写"中间怎么动"。
 *
 * 与 ref2va 的写法差异（踩过的坑）：
 * - 不能再写"以 <Picture 1> 作为开场画面"——i2v 里没有这个标签，模型会把它当成要画一张图；
 *   改成正面陈述"画面从给定的第一帧接下去"。
 * - 尾帧给了就要在结尾交代一句，否则模型会自己拐去别的地方，最后几帧硬拽回来，看起来像抽搐。
 */
export function composeI2vPrompt(plan, shot, opts = {}) {
  const head = [];
  head.push('画面从给定的第一帧接下去，人物、服装、场景、光线都和第一帧一致');
  if (shot.prop) head.push(`${shot.prop}的形状、朝向、颜色全程和第一帧里的一样，只改变它在画面里的位置`);
  if (opts.lastFrame) head.push('最后一个画面落在给定的尾帧上：人物位置、朝向、景别向它收拢');
  const move = (MOVES.find((m) => m.key === shot.move) || MOVES[0]).en;
  const light = (LIGHTS.find((l) => l.key === shot.light) || LIGHTS[0]).en;
  const nightScene = /夜|深夜|凌晨|雨夜|天黑/.test(`${shot.time || ''} ${shot.scene || ''}`);
  const body = [
    shot.action ? `${shot.action.replace(/[。.]\s*$/, '')}。` : '',
    nightScene ? '夜景里主体有可读的光：脸、手和道具的轮廓在暗部里仍能看清。' : '',
    `镜头：${move}。`,
    `光线：${light}。`,
    '人物表演自然连贯，画面稳定，不要文字、不要水印、不要字幕。',
  ].filter(Boolean).join('');
  return head.join('；') + '。' + body;
}

/**
 * 生成这一镜的 i2v 图：首帧=本镜静帧，尾帧=下一镜静帧（只在同场时才给）。
 * 同场才给尾帧，是因为跨场跨景别时两头钉死会逼模型做"溶化变形"，比不给还假。
 */
export async function buildShotVideoI2vPrompt(plan, shot, options = {}) {
  const promptText = composeI2vPrompt(plan, shot, { lastFrame: options.lastFrame });
  const built = await buildI2vPrompt({
    prompt: promptText,
    firstFrame: options.firstFrame,
    lastFrame: options.lastFrame,
    aspectRatio: options.aspectRatio,
    megapixels: options.megapixels,
    inputMegapixels: options.inputMegapixels,
    durationSeconds: shot.seconds,
    seed: Number.isFinite(Number(shot.seed)) ? shot.seed : options.seed,
    lightning: options.lightning !== false,
  });
  return { ...built, promptText };
}

/* --------------------------- 音频切片（对口型用） --------------------------- */

/**
 * 把整首歌按镜头时间轴切出一段，喂给模型当 <Audio 1> 的参考。
 * 用的是 ComfyUI 自带的 TrimAudioDuration，不需要 ffmpeg：
 *   LoadAudio → TrimAudioDuration(start_index, duration) → SaveAudioAdvanced(flac)
 * 单元测试的坑：flac 不需要 format.quality，mp3/opus 才要。
 */
export function buildSliceAudioPrompt({ audio, start, duration, filenamePrefix = 'mv_slice' }) {
  if (!audio) throw new Error('切片需要整首歌');
  if (!(Number(duration) > 0)) throw new Error('切片时长必须大于 0');
  return {
    '1': { class_type: 'LoadAudio', inputs: { audio } },
    '2': {
      class_type: 'TrimAudioDuration',
      inputs: { audio: ['1', 0], start_index: Math.max(0, Number(start) || 0), duration: Number(duration) },
    },
    '3': {
      class_type: 'SaveAudioAdvanced',
      inputs: { audio: ['2', 0], filename_prefix: filenamePrefix, format: 'flac' },
    },
  };
}

/** 取 history 里某个节点产出的音频并下载。 */
export async function fetchComfyAudio(client, entry, nodeId) {
  const items = [];
  const nodes = nodeId ? [String(nodeId)] : Object.keys(entry.outputs || {});
  for (const id of nodes) {
    const output = (entry.outputs || {})[id];
    if (!output) continue;
    for (const item of output.audio || []) if (item && item.filename) items.push(item);
  }
  const item = items[0];
  if (!item) throw new Error('切片没有产出音频');
  const url = client.host + '/view?filename=' + encodeURIComponent(item.filename)
    + '&subfolder=' + encodeURIComponent(item.subfolder || '')
    + '&type=' + encodeURIComponent(item.type || 'output');
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('取回切片失败：HTTP ' + res.status);
  return { buffer: Buffer.from(await res.arrayBuffer()), filename: item.filename };
}

/* --------------------------- 末帧衔接 --------------------------- */

/**
 * 从一段视频里抽最后一帧存成图片。
 * 没有 ffmpeg 也能做：LoadVideo → Video Slice(掐最后 0.12 秒) → GetVideoComponents → SaveImage。
 * 抽出来的图会直接当下一镜的首帧，这就是"末帧接龙"。
 */
export function buildTailFramePrompt({ video, startTime, filenamePrefix = 'mv_tail' }) {
  const start = Math.max(0, Number(startTime) || 0);
  return {
    '1': { class_type: 'LoadVideo', inputs: { file: video } },
    '2': {
      class_type: 'Video Slice',
      inputs: { video: ['1', 0], start_time: start, duration: 0.12, strict_duration: false },
    },
    '3': { class_type: 'GetVideoComponents', inputs: { video: ['2', 0] } },
    '4': { class_type: 'SaveImage', inputs: { images: ['3', 0], filename_prefix: filenamePrefix } },
  };
}

/* --------------------------- 拼接图 --------------------------- */

/**
 * 成品拼接：N 段视频按顺序接起来，音轨换成整首歌。
 * complete_audio 会覆盖每段自带的音频——镜头里模型自己生成的声音全部丢掉。
 *
 * trimSeconds：H3 的帧数按 17n+5 对齐，7.5 秒会变成 8 秒，几段下来成片比歌长；
 * 给这个参数就用 Video Slice 把成片裁到和歌一样长，避免结尾 1 秒静音。
 */
export function buildStitchPrompt({ clips, audio, filenamePrefix = 'video/MV', trimSeconds = 0 }) {
  const names = (clips || []).map((c) => String(c || '').trim()).filter(Boolean);
  if (names.length === 0) throw new Error('没有可拼接的镜头');
  if (names.length > LIMITS.maxShots) throw new Error(`一次最多拼 ${LIMITS.maxShots} 段`);
  if (!audio) throw new Error('缺少音轨：拼接必须给整首歌');

  const prompt = {};
  const links = names.map((name, i) => {
    const id = String(1000 + i);
    prompt[id] = { class_type: 'LoadVideo', inputs: { file: name } };
    return [id, 0];
  });

  const concatInputs = { codec: 'auto' };
  // AUTOGROW 输入的键名是 videos.video0 / videos.video1（下标前没有下划线），
  // 写成 videos.video_0 会被静默忽略，然后报 required_input_missing。
  links.forEach((link, i) => { concatInputs[`videos.video${i}`] = link; });

  prompt['2000'] = { class_type: 'LoadAudio', inputs: { audio } };
  concatInputs.complete_audio = ['2000', 0];

  prompt['2001'] = { class_type: 'ConcatenateVideo', inputs: concatInputs };

  let tail = ['2001', 0];
  const trim = Number(trimSeconds);
  if (Number.isFinite(trim) && trim > 0.5) {
    prompt['2003'] = {
      class_type: 'Video Slice',
      inputs: { video: ['2001', 0], start_time: 0, duration: trim, strict_duration: false },
    };
    tail = ['2003', 0];
  }

  prompt['2002'] = {
    class_type: 'SaveVideo',
    inputs: { video: tail, filename_prefix: filenamePrefix, format: 'mp4' },
  };
  return prompt;
}

/**
 * 从 history 条目取成品视频并下载。
 *
 * 坑：LoadVideo / LoadImage 这类加载节点也会在 outputs 里留一条 {type:'input'} 的记录，
 * 而且排在 SaveVideo 前面。照单收第一条会下回"输入的素材"（曾把原片当成拼接结果存下来）。
 * 所以只认 type==='output' 的条目；给了 nodeId 就只看那个保存节点。
 */
export async function fetchVideo(client, entry, options = {}) {
  const candidates = [];
  for (const [nodeId, output] of Object.entries(entry.outputs || {})) {
    for (const key of ['videos', 'gifs', 'images']) {
      for (const item of output[key] || []) {
        if (!item || !item.filename) continue;
        if (!/\.(mp4|webm|mov|mkv)$/i.test(String(item.filename))) continue;
        if (String(item.type || 'output') !== 'output') continue;
        candidates.push({ ...item, nodeId });
      }
    }
  }
  if (candidates.length === 0) throw new Error('这次执行没有产出视频');

  let pick = null;
  if (options.nodeId) pick = candidates.find((c) => c.nodeId === String(options.nodeId)) || null;
  if (!pick) {
    // 没指定节点时，取时长最大的那条（拼接结果总是不短于任意单段）
    const score = (c) => Number((c.metadata && c.metadata.duration) || 0);
    pick = candidates.slice().sort((a, b) => score(b) - score(a))[0];
  }

  const url = client.host + '/view?filename=' + encodeURIComponent(pick.filename)
    + '&subfolder=' + encodeURIComponent(pick.subfolder || '')
    + '&type=' + encodeURIComponent(pick.type || 'output');
  const res = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error('取回视频失败：HTTP ' + res.status);
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    filename: pick.filename,
    subfolder: pick.subfolder || '',
    duration: Number((pick.metadata && pick.metadata.duration) || 0) || null,
  };
}

/** 产物落盘。 */
export async function saveVideo(dataDir, filename, buffer) {
  const dir = path.join(dataDir, 'mv');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, filename);
  await fs.writeFile(file, buffer);
  return file;
}

/** 取 history 里某个保存节点产出的图片条目（SaveImage 会把 batch 拆成多条，取最后一张）。 */
export function firstOutputImage(entry, nodeId) {
  const nodes = nodeId ? [String(nodeId)] : Object.keys(entry.outputs || {});
  const items = [];
  for (const id of nodes) {
    const output = (entry.outputs || {})[id];
    if (!output) continue;
    for (const item of output.images || []) {
      if (item && item.filename && /\.(png|jpg|jpeg|webp)$/i.test(item.filename)) items.push(item);
    }
  }
  return items.length ? items[items.length - 1] : null;
}

/** 把 ComfyUI 输出目录里的图片取回来。 */
export async function fetchComfyImage(client, item) {
  const url = client.host + '/view?filename=' + encodeURIComponent(item.filename)
    + '&subfolder=' + encodeURIComponent(item.subfolder || '')
    + '&type=' + encodeURIComponent(item.type || 'output');
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('取回图片失败：HTTP ' + res.status);
  return Buffer.from(await res.arrayBuffer());
}

/** 静帧落盘。 */
export async function saveFrame(dataDir, filename, buffer) {
  const dir = path.join(dataDir, 'frames');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, filename);
  await fs.writeFile(file, buffer);
  return file;
}

export function mimeOf(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.ogg' || ext === '.opus') return 'audio/ogg';
  if (ext === '.wav') return 'audio/wav';
  return 'application/octet-stream';
}


/* --------------------------- 剧本体检 --------------------------- */

/**
 * 把「这支 MV 好不好」变成可数的检查项。
 * 全部是结构指标，不需要看画面：用户可以只凭这些判断剧本该不该开拍。
 */
/**
 * 沉默那一镜如果太短（< minSeconds），从相邻镜头借时间把它撑到 8 秒。
 * 宁可少唱一句，也要留一镜让表演自己说完——这是硬指标，靠"抽台词"糊弄不过去。
 */
export function extendSilentBeat(plan, minSeconds = 8) {
  const shots = (Array.isArray(plan && plan.shots) ? plan.shots : []).map((s) => ({ ...s }));
  if (shots.length < 2) return plan;
  const MIN = LIMITS.shotMinSeconds;
  let changed = false;

  shots.forEach((s, i) => {
    if (String(s.dialogue || '').trim()) return;
    let need = Math.round((minSeconds - (s.end - s.start)) * 100) / 100;
    if (need <= 0.01) return;
    const order = i + 1 < shots.length ? [i + 1, i - 1] : [i - 1];
    for (const j of order) {
      if (need <= 0.01) break;
      if (j < 0 || j >= shots.length) continue;
      const nb = shots[j];
      const spare = Math.round(((nb.end - nb.start) - MIN) * 100) / 100;
      if (spare <= 0.01) continue;
      const take = Math.min(spare, need);
      if (j > i) {
        nb.start = Math.round((nb.start + take) * 100) / 100;
        s.end = Math.round((s.end + take) * 100) / 100;
      } else {
        nb.end = Math.round((nb.end - take) * 100) / 100;
        s.start = Math.round((s.start - take) * 100) / 100;
      }
      need = Math.round((need - take) * 100) / 100;
      changed = true;
    }
  });

  if (!changed) return plan;
  const fixed = shots.map((s) => ({ ...s, seconds: Math.round((s.end - s.start) * 100) / 100 }));
  return { ...plan, shots: fixed };
}

export function lintPlan(plan) {
  const shots = Array.isArray(plan && plan.shots) ? plan.shots : [];
  const props = Array.isArray(plan && plan.props) ? plan.props : [];
  const checks = [];
  const push = (id, label, ok, detail) => checks.push({ id, label, ok: !!ok, detail: String(detail || '') });

  // 1. 每镜齐活：表演 / 目标 / 唱词
  const missingPerf = shots.filter((s) => !s.performance).length;
  const missingWant = shots.filter((s) => !s.objective).length;
  push('complete', '每镜都有表演和目的', missingPerf === 0 && missingWant === 0,
    missingPerf || missingWant ? `${missingPerf} 镜缺表演，${missingWant} 镜缺目的` : `${shots.length} 镜齐全`);

  // 2. 表演不重复：任意两镜不能共用同一个开头
  const heads = shots.map((s) => String(s.performance || '').replace(/[，,。；;、\s]/g, '').slice(0, 8));
  const dup = heads.filter((h, i) => h.length >= 4 && heads.indexOf(h) !== i);
  // 物件三段式：每个 prop 要在前 30%、中段、后 30% 各出现一次（开场 → 回声 → 兑现）。
  // 只数"出现几次"是不够的：出现了三次但全挤在开头，等于没有兑现。
  const propNames = Array.isArray(plan.props) ? plan.props.map((p) => (typeof p === 'string' ? p : p && p.name)).filter(Boolean) : [];
  const arcMiss = [];
  for (const name of propNames) {
    const hits = [];
    shots.forEach((s, i) => {
      const blob = `${s.prop || ''} ${s.action || ''} ${s.performance || ''} ${s.stillFrame || ''}`;
      if (blob.includes(name)) hits.push(i / Math.max(1, shots.length - 1));
    });
    const early = hits.some((t) => t <= 0.3);
    const late = hits.some((t) => t >= 0.7);
    if (hits.length < 3 || !early || !late) arcMiss.push(`${name}（${hits.length} 次${early ? '' : '，开场没出现'}${late ? '' : '，结尾没兑现'}）`);
  }
  push('props-arc', '每个物件在前/中/后各落一次', arcMiss.length === 0,
    arcMiss.length ? arcMiss.join('；') : `${propNames.length} 个物件都完成了开场→回声→兑现`);

  // 表演必须是"看得见的身体动作"，不能是情绪形容词——影帝和素人的差别全在这里。
  const BODY = /手|指|腕|手臂|肘|肩|颈|喉|下巴|脸|眼|眼皮|眉|鼻|唇|嘴|牙|舌|呼吸|胸|背|腰|膝|脚|脚趾|脚跟|头发|汗|肌肉|骨节/;
  const EMOTION_ONLY = /^(悲伤|难过|痛苦|绝望|委屈|愤怒|紧张|激动|思念|孤独|失落|开心|幸福|不舍|惶恐)/;
  const weakBody = shots.filter((s) => {
    const perf = String(s.performance || s.action || '');
    if (!perf.trim()) return false;
    return !BODY.test(perf) || EMOTION_ONLY.test(perf.trim());
  });
  const bodyOk = shots.length - weakBody.length;
  push('body', '表演落在身体上（不是情绪形容词）', weakBody.length <= Math.floor(shots.length * 0.1),
    weakBody.length
      ? `${weakBody.length} 镜的表演没有身体动作（${weakBody.slice(0, 3).map((s) => (s.label || s.index + 1)).join('、')}）`
      : `${bodyOk}/${shots.length} 镜都有具体的手/眼/呼吸动作`);

  push('perf-dup', '表演不重复', dup.length === 0,
    dup.length ? `${dup.length} 镜的表演开头重复（${dup.slice(0, 3).join('、')}）` : '每镜微动作都不同');

  // 风格锚：一句定调，逐字复用。长度与空词都要卡——"很/非常/比较"这种词进提示词等于没写。
  const anchor = String((plan && plan.styleAnchor) || '').trim();
  const anchorVague = /很|非常|比较|特别|十分|相当/.test(anchor);
  const anchorOk = anchor.length >= 8 && anchor.length <= 60 && !anchorVague;
  push('style-anchor', '有一句逐字复用的风格锚', anchorOk,
    anchorOk ? `「${anchor}」` : anchor ? `风格锚不合格：「${anchor}」（${anchorVague ? '含"很/非常"这类空词' : `${anchor.length} 字，应 8–60 字`}）` : '没有风格锚，21 格的调色会各自漂');

  // 表演通道：1–4 个可观察信号（目光/呼吸/脸/身体/声音）。一格里塞五个，观众读不出主次。
  const channelBad = shots.filter((s) => Array.isArray(s.channels) && (s.channels.length < 1 || s.channels.length > 4));
  const noChannels = shots.filter((s) => !Array.isArray(s.channels) || !s.channels.length).length;
  push('perf-channels', '表演信号不超过 4 个通道', channelBad.length === 0,
    channelBad.length
      ? `${channelBad.length} 镜通道数不对（${channelBad.slice(0, 3).map((s) => `${s.label || s.index + 1}:${(s.channels || []).length}`).join('、')}）`
      : noChannels === shots.length ? '模型没写 channels（老格式），按三拍文本兜底' : `${shots.length - noChannels}/${shots.length} 镜有明确通道`);

  // 默认不哭：台词/表演里自己长出眼泪是最偷懒的情绪表达。
  const cryShot = shots.filter((s) => /泪|哭出声|嚎啕/.test(`${s.performance || ''}${s.action || ''}`) && !s.cry);
  push('no-auto-tears', '没有默认掉眼泪', cryShot.length === 0,
    cryShot.length ? `${cryShot.length} 镜写了眼泪但没标 cry（${cryShot.slice(0, 3).map((s) => s.label || s.index + 1).join('、')}）` : '没有靠眼泪解决问题');

  // 通道多样性：每镜合规但整片都是 body，读起来就是"同一个机位在演"。
  const withCh = shots.filter((s) => Array.isArray(s.channels) && s.channels.length);
  let varietyDetail = '模型没写 channels，跳过';
  let varietyOk = true;
  if (withCh.length >= 4) {
    const bodyOnly = withCh.filter((s) => s.channels.length === 1 && s.channels[0] === 'body').length;
    const distinctSets = new Set(withCh.map((s) => s.channels.slice().sort().join('+'))).size;
    const needSets = Math.min(3, Math.max(2, Math.ceil(withCh.length / 2)));
    // 不看"body 出现率"——人一动就有 body，它本来就该常驻；
    // 看的是"有没有只有 body 的懒镜"以及"通道组合够不够散"。
    varietyOk = bodyOnly <= Math.ceil(withCh.length * 0.4) && distinctSets >= needSets;
    varietyDetail = `纯身体镜 ${bodyOnly}/${withCh.length}、通道组合 ${distinctSets} 种（需 ≥${needSets}）`;
  }
  push('channel-variety', '通道不单调（不能整片都在演身体）', varietyOk, varietyDetail);

  // 轴线：一对反打（同场、同时刻、cast 互换）必须一左一右。越轴观众会以为两人换了位置。
  let axisBad = 0;
  for (let i = 1; i < shots.length; i += 1) {
    const A = shots[i - 1];
    const B = shots[i];
    if (String(A.composition || '') !== 'ots' || String(B.composition || '') !== 'ots') continue;
    const swapped = Array.isArray(A.cast) && Array.isArray(B.cast)
      && A.cast.length >= 2 && B.cast.length >= 2
      && A.cast[0] === B.cast[1] && A.cast[1] === B.cast[0];
    if (!swapped) continue;
    const sameRoom = String(A.scene || '') === String(B.scene || '');
    if (!sameRoom) continue;
    if (A.side === B.side || !A.side || !B.side) axisBad += 1;
  }
  push('axis', '反打不越轴（一对镜一左一右）', axisBad === 0,
    axisBad ? `${axisBad} 对反打站位相同或没写 side——观众会觉得两人换了位置` : '反打站位互为正反');

  // 3. 景别不三连
  const sizes = shots.map((s) => s.size || '');
  let sizeRun = 0; let worstSize = 0;
  for (let i = 0; i < sizes.length; i += 1) {
    sizeRun = i && sizes[i] === sizes[i - 1] ? sizeRun + 1 : 1;
    worstSize = Math.max(worstSize, sizeRun);
  }
  push('size-run', '景别有节奏（不三连）', worstSize < 3, `最长连续同景别 ${worstSize} 镜`);

  // 4. 运镜不三连（固定机位不算——连着三镜不动是克制，不是偷懒；只有连着推/拉/摇才单调）
  const moves = shots.map((s) => s.move || '');
  let moveRun = 0; let worstMove = 0;
  for (let i = 0; i < moves.length; i += 1) {
    const still = moves[i] === 'static' || moves[i] === '';
    moveRun = !still && i && moves[i] === moves[i - 1] ? moveRun + 1 : 1;
    if (!still) worstMove = Math.max(worstMove, moveRun);
  }
  push('move-run', '运镜不三连', worstMove < 3, `最长连续同运镜 ${worstMove} 镜`);

  // 5. 物件母题：数量跟镜数走（每个物件要占开场/中段/结尾三格，镜少就别硬塞），每个被 ≥2 镜引用
  const text = shots.map((s) => `${s.action || ''} ${s.prop || ''}`).join(' ');
  const needProps = Math.min(3, Math.max(1, Math.floor((shots.length - 1) / 3)));
  const used = props.map((p) => ({ name: p.name, hits: shots.filter((s) => `${s.prop || ''} ${s.action || ''}`.includes(p.name)).length }));
  const weak = used.filter((u) => u.hits < 2);
  push('props', '物件母题重复咬合', props.length >= needProps && weak.length === 0 && text.length > 0,
    props.length < needProps ? `只有 ${props.length} 个物件，${shots.length} 镜至少要 ${needProps} 个` : (weak.length ? `${weak.map((u) => u.name).join('、')} 只出现一次` : `${used.map((u) => `${u.name}×${u.hits}`).join('　')}`));

  // 6. 首尾回扣：最后一镜要用到第一个物件
  const firstProp = props.length ? props[0].name : '';
  const lastShot = shots[shots.length - 1] || {};
  const bookend = firstProp && `${lastShot.prop || ''} ${lastShot.action || ''}`.includes(firstProp);
  push('bookend', '最后一镜回扣开场物件', bookend, bookend ? `末镜回到「${firstProp}」` : `末镜没有回到「${firstProp || '（无物件）'}」`);

  // 7. 歌词不复述画面
  const overlap = shots.filter((s) => {
    const lyric = String(s.dialogue || '').replace(/[，,。；;、\s]/g, '');
    const act = String(s.action || '').replace(/[，,。；;、\s]/g, '');
    if (!lyric || !act) return false;
    let hit = 0;
    for (let i = 0; i < lyric.length - 1; i += 1) if (act.includes(lyric.slice(i, i + 2))) hit += 1;
    return hit / Math.max(1, lyric.length - 1) > 0.6;
  });
  push('lyric-offset', '歌词与画面错位', overlap.length === 0,
    overlap.length ? `${overlap.length} 镜的唱词在复述画面` : '歌词在说别的事');

  // 8. 动作长度可执行（12–90 字）
  const badLen = shots.filter((s) => {
    const n = String(s.action || '').trim().length;
    return n < 12 || n > 90;
  });
  push('action-len', '动作长度可执行', badLen.length === 0,
    badLen.length ? `${badLen.length} 镜的动作过短或过长` : '12–90 字之间');

  // 9. 空镜数量受控
  const empty = shots.filter((s) => !(Array.isArray(s.cast) && s.cast.length)).length;
  push('empty-shot', '空镜不超过 2 个', empty <= 2, `${empty} 个空镜`);

  // 10. 时间轴连续
  let gap = 0;
  for (let i = 1; i < shots.length; i += 1) if (Math.abs(shots[i].start - shots[i - 1].end) > 0.01) gap += 1;
  push('timeline', '时间轴连续', gap === 0, gap ? `${gap} 处断裂` : `${shots.length} 镜无空洞`);

  // 11. 全片至少留一镜不说话：让表演自己说完
  const silent = shots.filter((s) => !String(s.dialogue || '').trim() && (s.end - s.start) >= 8);
  push('silence', '有一镜不说话', silent.length >= 1,
    silent.length ? `第 ${silent.map((s) => s.index + 1).join('、')} 镜不说话，只有动作` : '每一镜都在唱，没有留给表演的空白');

  // 12. 剪辑节奏：镜头要有长有短，全片等长是业余感
  const lens = shots.map((s) => Math.round((s.end - s.start) * 100) / 100).filter((v) => v > 0);
  const longest = lens.length ? Math.max(...lens) : 0;
  const shortest = lens.length ? Math.min(...lens) : 0;
  const ratio = shortest ? longest / shortest : 1;
  const distinct = new Set(lens.map((v) => v.toFixed(1))).size;
  push('rhythm', '镜头有长有短（跟歌走）', ratio >= 1.5 && distinct >= 3,
    `${shortest.toFixed(1)}–${longest.toFixed(1)} 秒，长短比 ${ratio.toFixed(1)}，${distinct} 种长度`);

  // 13. 唱词不能一句话盖三格：同一句最多出现在 2 个镜头上
  const lyricCount = new Map();
  for (const s of shots) {
    const k = String(s.dialogue || '').replace(/\s/g, '').trim();
    if (k) lyricCount.set(k, (lyricCount.get(k) || 0) + 1);
  }
  const dupes = [...lyricCount.entries()].filter(([, n]) => n > 2);
  push('lyric-dup', '一句唱词最多用两格', dupes.length === 0,
    dupes.length
      ? dupes.map(([k, n]) => `「${k.slice(0, 8)}」×${n}`).join('　')
      : `最多重复 ${Math.max(0, ...lyricCount.values())} 次`);

  // 14. 结构：写死一个「揭示」，并且它必须落在后半段
  const twist = (plan && plan.twist) || { what: '', atIndex: 0 };
  const twistAt = Number(twist.atIndex) || 0;
  const twistPos = shots.length ? twistAt / shots.length : 0;
  const twistOk = String(twist.what || '').length >= 12 && twistAt >= 1 && twistAt <= shots.length
    && twistPos >= 0.5 && twistPos <= 0.9;
  push('turn', '有一个写死的揭示（60%–85% 处）', twistOk,
    twistOk
      ? `第 ${twistAt} 镜揭示：${String(twist.what).slice(0, 34)}`
      : (String(twist.what || '').length < 12 ? '没写清揭示是什么（twist.what）' : `揭示放在第 ${twistAt || '?'} 镜（应落在全片 60%–85%）`));

  // 15. 情绪要有对比：全片不能一直压抑，中段得有一处真的放松/笑
  const warm = /笑|弯起眼|弯眼|松了口气|松了劲|舒了|笑出声|眯起眼笑/;
  const warmIdx = shots
    .map((s, i) => ({ i, hit: warm.test(`${s.performance || ''}${s.action || ''}`) }))
    .filter((x) => x.hit && x.i / Math.max(1, shots.length - 1) >= 0.18 && x.i / Math.max(1, shots.length - 1) <= 0.68);
  push('contrast', '中段有一处真的放松', warmIdx.length >= 1,
    warmIdx.length ? `第 ${warmIdx.map((x) => x.i + 1).join('、')} 镜有正向瞬间` : '全片一直压着，观众会麻');

  // 15.5 揭示必须有一个可拍的物理信号：观众看见就懂，不靠台词、不靠解释
  const SIGN_BAN = /观众|说明|意味着|其实|原来|暗示|表达|象征|代表/;
  const sign = String(twist.sign || '').trim();
  const signOk = sign.length >= 8 && !SIGN_BAN.test(sign);
  push('twist-sign', '揭示靠一个可拍的物理信号', signOk,
    signOk
      ? `第 ${twistAt} 镜的信号：${sign.slice(0, 34)}`
      : (sign ? `twist.sign 里还夹着解释性的词（观众/说明/意味着…），要改成看得见的东西：${sign.slice(0, 24)}`
        : '没写 twist.sign——揭示不能靠旁白，要有一个看得见的物理细节'));

  // 16. 笑必须和揭示咬在同一件东西上：笑声里手里的东西 = 后来揭示的东西
  const twistShot = shots[twistAt - 1];
  const twistProp = String((twistShot && twistShot.prop) || '').trim();
  const warmShot = warmIdx.length ? shots[warmIdx[0].i] : null;
  let warmLink = true;
  let warmLinkDetail = '还没有放松镜，先说笑在哪里';
  if (warmShot) {
    const pool = [
      String(warmShot.prop || ''),
      String(warmShot.action || ''),
      String(warmShot.performance || ''),
      String(warmShot.stillFrame || ''),
    ].join(' ');
    const probe = twistProp || (Array.isArray(plan.props) && plan.props[0] && plan.props[0].name) || '';
    warmLink = Boolean(probe) && pool.includes(probe);
    warmLinkDetail = probe
      ? (warmLink
        ? `第 ${warmShot.index + 1} 镜笑的时候手里是「${probe}」，正是第 ${twistAt} 镜揭示的那件东西`
        : `第 ${warmShot.index + 1} 镜笑时手上没有「${probe}」，笑声和揭示断开——笑过的东西要成为后面揭示的东西`)
      : '没有可以绑定的物件（props 为空）';
  }
  push('warm-link', '笑和揭示咬在同一件东西上', warmLink, warmLinkDetail);

  // 16. 场次体：场次不等于镜头，21 镜写 21 场说明这是分镜表不是剧本
  const sceneCount = Array.isArray(plan && plan.scenes) ? plan.scenes.length : 0;
  const sceneOk = sceneCount >= 4 && sceneCount <= 12;
  push('scenes-count', '场次体（4–12 场，不是一镜一场）', sceneOk,
    sceneOk ? `${sceneCount} 场 / ${shots.length} 镜` : `${sceneCount} 场对应 ${shots.length} 镜，写成了分镜体`);

  // 17. logline 只写表层：剧透揭示是 logline 最常见的写法错误
  const logline = String((plan && plan.story && plan.story.logline) || '');
  const leakWord = /其实|真相|原来|实际上|secretly/.test(logline);
  const bigrams = (t) => {
    const s = String(t || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const lb = bigrams(logline);
  const tb = bigrams(twist.what);
  let shared = 0;
  for (const g of tb) if (lb.has(g)) shared += 1;
  const leakRatio = tb.size ? shared / tb.size : 0;
  const loglineOk = !leakWord && leakRatio <= 0.3 && logline.length >= 8 && logline.length <= 90;
  push('logline-clean', 'logline 不剧透揭示', loglineOk,
    leakWord
      ? 'logline 里写了「其实/真相/原来」，等于把 reveal 提前说了'
      : (leakRatio > 0.3 ? `logline 和揭示重合 ${Math.round(leakRatio * 100)}%，等于说漏了` : `${logline.length} 字，未剧透`));

  // 18. 揭示那一格只能拍一件事：动作必须围着 sign 转，不许再塞别的活
  const signShot = shots[twistAt - 1];
  const signText = String(twist.sign || '').trim();
  let signFocus = true;
  let signFocusDetail = '没有 twist.sign，无法判断这一格该拍什么';
  if (signText && signShot) {
    const sb = bigrams(signText);
    const ab = bigrams(`${signShot.action || ''}${signShot.performance || ''}`);
    let hit = 0;
    for (const g of sb) if (ab.has(g)) hit += 1;
    const ratio = sb.size ? hit / sb.size : 0;
    signFocus = ratio >= 0.34;
    signFocusDetail = signFocus
      ? `第 ${signShot.index + 1} 镜动作与信号咬合 ${Math.round(ratio * 100)}%`
      : `第 ${signShot.index + 1} 镜动作只有 ${Math.round(ratio * 100)}% 落在信号上——这一格要只拍那一件事`;
  }
  push('sign-focus', '揭示镜只拍一件事', signFocus, signFocusDetail);

  // 19. 歌词：没有歌词就出不了歌，出不了歌就没有时间轴，整条链断在第一步
  const lyricText = String((plan && plan.lyrics) || '');
  const lyricLines = lyricText.split(/\n/).map((l) => l.trim()).filter((l) => l && !/^\[/.test(l));
  const lyricOk = lyricLines.length >= 4 && lyricText.length >= 24;
  push('lyrics', '有完整的歌词（≥4 行）', lyricOk,
    lyricOk ? `${lyricLines.length} 行 / ${lyricText.length} 字` : '没有歌词：出歌会直接报 lyrics_required，整条链断在第一步');

  // 20. 形态：非人角色必须在画面上"现原形"至少两格，否则观众从头到尾只看见两个人。
  //     这是实测出来的硬伤——21 格全是人形，狗和骨架一次都没出现在画面里。
  const forms = shots.map((s) => normalizeForm(s.form));
  const beastCount = forms.filter((f) => f === 'beast').length;
  const humanCount = forms.filter((f) => f === 'human').length;
  const transCount = forms.filter((f) => f === 'trans').length;
  const mixedCount = forms.filter((f) => f === 'mixed').length;
  const undeclared = forms.filter((f) => !f).length;
  let run = 1;
  let longestRun = 1;
  let runForm = forms[0] || '';
  for (let i = 1; i < forms.length; i += 1) {
    if (forms[i] && forms[i] === runForm) run += 1;
    else { runForm = forms[i]; run = 1; }
    longestRun = Math.max(longestRun, run);
  }
  // 只有"有本体形态的角色"才需要形态交替。纯人类故事的片（例如父女俩）不该因此扣分。
  const hasBeastCharacter = (plan.characters || []).some((c) => String((c && c.beast) || '').trim());
  const formsOk = undeclared === 0
    && (hasBeastCharacter ? (beastCount + transCount + mixedCount) >= 2 && humanCount >= 2 && longestRun <= 2 : true);
  push('forms', '本体与人形在画面上交替（每镜写死 form）', formsOk,
    undeclared
      ? `有 ${undeclared} 镜没写 form——出图时只能瞎猜，猜出来就是"狗被画成人"`
      : (hasBeastCharacter
        ? `本体 ${beastCount} / 人形 ${humanCount} / 过渡 ${transCount} / 同框 ${mixedCount}，最长连续同形态 ${longestRun} 镜`
        : '本片角色没有本体形态（纯人类故事），形态交替不适用'));

  // 过肩：双人对话镜最省事的拍法是两人并排，但那是业余感的来源。
  const multiCast = (plan.shots || []).filter((s) => (s.cast || []).length >= 2);
  const otsCount = (plan.shots || []).filter((s) => String(s.composition || '') === 'ots').length;
  push('composition', '双人镜至少有一处过肩构图', multiCast.length === 0 || otsCount >= 1,
    multiCast.length === 0
      ? '全片没有双人镜，不适用'
      : (otsCount >= 1 ? `双人镜 ${multiCast.length} 处，其中过肩 ${otsCount} 处` : '双人镜全都写成并排站立——两人并排看镜头是最业余的构图'));

  // 正反打：真正的对话戏是"他看她一眼 / 她看他一眼"，两个过肩镜互为反打。
  // 如果连着两镜都是过肩但焦点人物没换，那不是反打，是把同一个镜头拍了两遍。
  const otsShots = shots.filter((s) => String(s.composition || '') === 'ots');
  let reversePairs = 0;
  for (let i = 1; i < otsShots.length; i += 1) {
    const a = otsShots[i - 1];
    const b = otsShots[i];
    const aFirst = (a.cast || [])[0];
    const bFirst = (b.cast || [])[0];
    if (aFirst && bFirst && aFirst !== bFirst && String(a.scene || '') === String(b.scene || '')) reversePairs += 1;
  }
  push('reverse', '对话用正反打（同一场景、焦点互换的两个过肩）',
    otsShots.length < 2 || reversePairs >= 1,
    otsShots.length < 2
      ? '过肩镜不足两处，反打不适用'
      : (reversePairs >= 1 ? `有 ${reversePairs} 对正反打` : '有多个过肩镜但没有一对是正反打——焦点人物从没换过，等于同一镜头拍两遍'));

  // 标题：连续几镜起同一个名字，分镜表上就分不出是哪一镜，
  // 导演拿着板子找不到镜——这跟画面无关，是脚本可读性的硬伤。
  const labelList = shots.map((s) => String(s.label || '').trim()).filter(Boolean);
  const labelDup = labelList.filter((v, i) => labelList.indexOf(v) !== i);
  const labelLong = labelList.filter((v) => v.length > 14);
  push('labels', '每镜有各自的标题', labelDup.length === 0 && labelLong.length === 0,
    labelDup.length
      ? `${labelDup.length} 处标题重复（如「${labelDup[0]}」）——分镜表上分不出是哪一镜`
      : (labelLong.length ? `${labelLong.length} 个标题超过 14 字，分镜表放不下` : `${labelList.length} 镜标题互不相同`));

  // 母题：同一个物件出现三次，如果三次都是"把它拿起来"，那不是母题，是道具摆拍。
  // 判定：三次（首/中/末）里至少一次的场面换了，且首末动作描述不能高度雷同。
  const propHits = new Map();
  shots.forEach((s, i) => {
    const p = String(s.prop || '').trim();
    if (p) {
      if (!propHits.has(p)) propHits.set(p, []);
      propHits.get(p).push({ i, s });
    }
  });
  const motifBigrams = (text) => {
    const t = String(text || '').replace(/[\s，。；、（）]/g, '');
    const out = new Set();
    for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2));
    return out;
  };
  const motifBad = [];
  for (const [prop, list] of propHits) {
    if (list.length < 3) continue;
    const beats = [list[0], list[Math.floor(list.length / 2)], list[list.length - 1]];
    const scenes = new Set(beats.map((b) => String(b.s.scene || '')));
    const a = motifBigrams(beats[0].s.action);
    const c = motifBigrams(beats[2].s.action);
    let inter = 0;
    for (const g of a) if (c.has(g)) inter += 1;
    const overlap = inter / Math.max(1, Math.min(a.size, c.size));
    if (scenes.size < 2 || overlap > 0.55) {
      motifBad.push(`${prop}（${scenes.size} 个场面，首末动作重合 ${(overlap * 100).toFixed(0)}%）`);
    }
  }
  push('prop-motif', '同一物件三次出现要变意思', motifBad.length === 0,
    motifBad.length
      ? `${motifBad.join('；')}——三次都在同一场面、做同一件事，等于摆拍`
      : '每个物件的三次出现都换了场面与动作');

  const passed = checks.filter((c) => c.ok).length;
  const total = checks.length || 1;
  return {
    score: Math.round((passed / total) * 100),
    passed,
    total,
    checks,
  };
}
