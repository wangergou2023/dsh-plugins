# plugins/

我自己的 DSH 插件，一个目录一个独立包，可以直接安装：

```bash
dsh plugin --profile web add ./plugins/<name>
```

## 新建一个插件

```bash
cp -r templates/minimal-host-plugin plugins/my-plugin
```

然后至少改这几处，否则装上去是个空壳：

| 改哪里 | 改成什么 |
| --- | --- |
| `package.json` → `name` | 你的包名，例如 `dsh-my-plugin`（本地开发可用 `@local/my-plugin`） |
| `package.json` → `description` / `keywords` / `repository` | 真实描述；`keywords` 里带 `dsh-plugin`、`deepseek-harness` |
| `cordis.patch.yml` → `id` 和 `name` | `name` **必须等于** `package.json` 的 `name`，否则报 `Cannot find package` |
| `locale/en.json`、`locale/zh.json` | `meta.title` 和 `meta.description`，插件管理器不激活插件也会读 |
| `icon.svg` | 换成自己的图标（SVG/PNG/JPEG/WebP，≤ 256 KiB，必须在包内） |
| `index.js` → `apply()` | 注册你真正要做的东西 |
| `README.md` | 这个插件做什么、怎么触发、有什么配置 |

改完跑一遍检查：

```bash
node scripts/check-manifests.mjs
```

## 约定

- 目录名和 npm 包名对应（`dsh-foo` → `plugins/dsh-foo/`）。
- 工具用 `ctx.tools.register()`，由 DSH 按注册上下文卸载。HTTP 路由在 `ctx.inject(['webServer'], ...)` 中注册，disposer 绑定到同一个子上下文的 `effect`，并在第一条路由注册前就设好清理。
- ComfyUI HTTP 客户端只改 [公共源码](../shared/comfy.mjs)，然后运行 `node scripts/sync-comfy-client.mjs --write` 并提交生成副本。每个包自带副本，不依赖仓库根目录或另一个包。工作流参数和任务编排仍放在各插件内。
- 回归测试：`node --test scripts/comfy-client.test.mjs scripts/comfy-plugin-lifecycle.test.mjs`。CI 还会检查生成副本是否与源码一致。
- 不要把用户 profile 的 `cordis.patch.yml` 当成自己的配置文件读写。
- `engines.dsh` 或 `dsh.compatibility.dshReleases` 能声明就声明，DSH 还在 developer preview，破坏性变更不少。

开发要点见 [`docs/plugin-authoring.md`](../docs/plugin-authoring.md)。

## 已收录

| 插件 | 说明 |
| --- | --- |
| [`dsh-comfyui-refvideo`](dsh-comfyui-refvideo) | 参考生视频：9 图 / 3 视频 / 3 音频 → MiniMax H3 短片段 |
| [`dsh-comfyui-txt2img`](dsh-comfyui-txt2img) | 文生图：Krea2 Turbo，提示词 + LoRA + 风格后缀 |
| [`dsh-comfyui-upscale`](dsh-comfyui-upscale) | 图片放大：SeedVR2，1–8 倍 |
| [`dsh-comfyui-imgedit`](dsh-comfyui-imgedit) | 图片编辑：1–10 张参考图合成一张（Qwen-Image 2.1） |
| [`dsh-comfyui-txt2music`](dsh-comfyui-txt2music) | 文生音乐：YuE2 3B，曲风 + 歌词 → 歌（FLAC/MP3/Opus） |
| [`dsh-comfyui-firstlast`](dsh-comfyui-firstlast) | 首尾帧生视频：给定首帧和可选尾帧，由 MiniMax H3 生成过渡 |
