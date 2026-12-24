/*! WhaleLife「看屏」插件：按变化取帧。
 *
 * 抓屏、判分、留帧、装箱、认字全在 Python 边车里（沿用上游那份 941 行主线，
 * 只把 AstrBot 插件壳换成了命令行）。这边只管三件事：
 *   拉起边车、读回 JSON、把拼好的图交给识图模型说一遍。
 *
 * 识图分四级：一级默认交给对话模型（跟随当前会话，或指定某一个），
 * 二级默认走本地 Ollama。一级报错、超时或模型不支持图片时，自动换二级再试一次。
 *
 * 与 eyes 的区别：eyes 只看当前一帧；这里抓一段，只为「画面变了」的帧付 token。
 */
import type { Context } from "../../core/context.ts";
import { execFile, spawnSync } from "node:child_process";
import { readFile, mkdir } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readBody, renderPage, sanitize } from "./ui.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  /** 边车用哪个 Python。留空则按「配置 → WHALELIFE_PEEK_PYTHON → PATH 里的 python」找。 */
  python: "",
  script: join(HERE, "see_now_sidecar.py"),
  /** 动图抽帧边车（see_gif 用）。 */
  gif_script: join(HERE, "gif_sidecar.py"),
  shot_dir: join(HERE, "data", "shots"),
  /** 抓多久，秒。 */
  seconds: 10,
  /** 一张图最多装几帧。 */
  max_frames: 6,
  /** native / up / down —— 档位整体偏移。 */
  tier_style: "native",
  /** 1-3 锁死一档，0 不锁。 */
  tier_lock: 0,
  /** whole / content / auto —— auto 先整屏抓，热点占屏 8%-60% 才裁。 */
  focus: "auto",
  /**
   * screen 按显示器设置抓整屏；window 只抓前台窗口那一块（窗口动静逐帧跟，
 * 走 PrintWindow，不先抓整屏再裁）；
   * app 按进程名或标题抓指定窗口，后台、被遮挡也能抓。
   */
  target: "screen",
  /** target=app 时匹配的串：进程名（可带 .exe）或窗口标题片段，不分大小写。 */
  app: "",
  /**
   * 指定的窗口抓不到时，要不要退回整屏。默认 false：直接报错、不出图。
   * 抓的是「这个窗口」，换成整屏等于把没被要求看的东西也交出去。
   */
  fallback_on_miss: false,
  /**
   * 工具的危险等级。ask（默认）会让宿主在每次调用前要一次确认；
   * 宿主没有审批流时，ask 就等于拒——这是宁可不能用也不越权的意思。
   */
  tool_permission: "ask",
  /** 包围盒阈值：灰度差多少算「变了」，1-80，默认 10。 */
  diff_level: 10,
  /** 单帧突变门槛，0 = 用默认（整屏 12 / 认内容 2.5）。 */
  cut_abs: 0,
  /** 累计积分门槛，0 = 用默认（整屏 144 / 认内容 24）。 */
  need: 0,
  /** 成品图与单帧裁切图的最大宽度，400-4096。 */
  max_width: 1600,
  /** 坐标网格：0 关，auto 自动步长，或直接给像素步长。只叠在单帧上。 */
  grid: "auto",
  /** 抓哪些显示器：primary 主屏 / all 全部 / 编号逗号分隔（如 1,3）。 */
  monitors: "primary",
  /** 单帧裁切的形状判据：变化区宽或高窄于全屏的这个百分比就不裁（10 = 一成）。 */
  crop_min_side_pct: 10,
  /** 裁剪图的兜底高度上限，超出就等比缩小。宽度同时封顶 800。 */
  crop_max_h: 1400,
  /** 截图在磁盘上留几秒。0 = 只留本次这张，下次抓屏时清掉，屏幕内容不长期落地。 */
  shot_ttl_seconds: 0,
  /** 帧缓存池：留下的帧逐张存一份，供之后单独看某一帧。0 = 阅后即焚，不落盘。 */
  pool_ttl: 0,
  /** 缓存池目录，留空则 shots/pool。 */
  pool_dir: "",
  /** 池里最多留几张，超了从最旧的删。 */
  pool_max_files: 200,
  /** 池里最多占多少 MB，超了从最旧的删。 */
  pool_max_mb: 300,
  /** UIA + OCR 认一次字，慢，默认关。 */
  text_layer: false,
  /** 一级识图：chat = 跟随当前会话的模型；也可以直接填某个对话模型的 id；ollama = 本地。 */
  vision_primary: "chat",
  /** 二级备用：一级报错、超时或不支持图片时换它。none = 不备用。 */
  vision_backup: "ollama",
  /** 三级、四级：再往下兜。none = 不参与。 */
  vision_third: "none",
  vision_fourth: "none",
  /** 本地 Ollama 里的视觉模型名，也是对话模型看不了图时的退路。 */
  ollama_model: "qwen3-vl:4b",
  ollama: "http://127.0.0.1:11434",
  /** 本地识图之前先看显存够不够：小显卡上 4B 模型能把整张卡挤爆。 */
  vram_guard: true,
  /** 加载本地视觉模型至少要多少空闲显存（MiB）。 */
  need_vram_mb: 5200,
  /** 单次识图最多输出多少 token。思考型模型会先想一段，太小会把正文挤掉。 */
  /** 识图时让思考型模型别先想一大段：只想不写，正文就会被输出上限挤掉。 */
  vision_no_think: true,
  /** 识图提示词。留空用内置那段；支持 {question} 占位，不写就自动附在末尾。 */
  vision_prompt: "",
  vision_max_tokens: 6000,
  vision_timeout_ms: 120_000,
  /** 边车总超时：抓多久 + 装箱 + 认字，留足余量。 */
  run_timeout_ms: 180_000,
};

type Config = typeof DEFAULTS;

type SidecarResult = {
  status?: string;
  message?: string;
  path?: string;
  shot_frames?: number;
  kept_frames?: number;
  seconds?: number;
  elapsed_ms?: number;
  pool?: Array<{ i?: number; t?: number; file?: string; score?: number }>;
  reused?: boolean;
  /** status=blocked 时的原因：指定的窗口没抓到。 */
  reason?: string;
  look?: string;
  note?: string;
  tier?: string;
  static?: boolean;
  grid?: { step?: number; size?: number[] };
  target?: string;
  monitors?: {
    picked?: number[];
    count?: number;
    origin?: number[];
    all?: Array<{ n?: number; primary?: boolean; rect?: number[] }>;
  };
  text?: {
    ok?: boolean;
    window?: string;
    text?: string;
    blocks?: Array<{ k?: string; t?: string; r?: string; x?: number; y?: number }>;
    element_count?: number;
    line_count?: number;
    ocr_lang?: string;
  };
};

/** 找 Python：配置里的路径 → 环境变量 WHALELIFE_PEEK_PYTHON → PATH 里的 python。 */
function resolvePython(cfgPath: string): string {
  const want = String(cfgPath ?? "").trim();
  if (want && existsSync(want)) return want;
  if (want) console.warn(`[peek] 配置的 python 不存在：${want}，继续往下找`);
  const envPath = String(process.env.WHALELIFE_PEEK_PYTHON ?? "").trim();
  if (envPath && existsSync(envPath)) return envPath;
  if (envPath) console.warn(`[peek] WHALELIFE_PEEK_PYTHON 指向的文件不存在：${envPath}`);
  // Linux 上默认只有 python3（ubuntu/debian 都不带 python 这个名）
  return process.platform === "win32" ? "python" : "python3";
}

/** 跑一次边车，把 stdout 的那一行 JSON 解出来。 */
function runSidecar(cfg: Config, seconds: number, maxFrames: number, maxWidth: number): Promise<SidecarResult> {
  const args = [
    cfg.script,
    "--seconds", String(seconds),
    "--max-frames", String(maxFrames),
    "--tier-style", String(cfg.tier_style),
    "--tier-lock", String(cfg.tier_lock),
    "--focus", String(cfg.focus),
    "--target", String(cfg.target ?? "screen"),
    ...(String(cfg.app ?? "").trim() ? ["--app", String(cfg.app).trim()] : []),
    ...(cfg.fallback_on_miss ? ["--fallback-on-miss"] : []),
    ...(Number(cfg.diff_level) > 0 ? ["--diff-level", String(cfg.diff_level)] : []),
    ...(Number(cfg.cut_abs) > 0 ? ["--cut-abs", String(cfg.cut_abs)] : []),
    ...(Number(cfg.need) > 0 ? ["--need", String(cfg.need)] : []),
    "--max-width", String(maxWidth),
    "--shot-dir", String(cfg.shot_dir),
  ];
  if (cfg.text_layer) args.push("--text-layer");
  args.push("--grid", String(cfg.grid ?? "0"));
  args.push("--monitors", String(cfg.monitors ?? "primary"));
  args.push("--keep-seconds", String(cfg.shot_ttl_seconds ?? 0));  args.push("--pool-dir", String(cfg.pool_dir ?? ""));
  args.push("--pool-ttl", String(cfg.pool_ttl ?? 0));
  args.push("--pool-max-files", String(cfg.pool_max_files ?? 200));
  args.push("--pool-max-mb", String(cfg.pool_max_mb ?? 300));
  args.push("--crop-min-side-pct", String(cfg.crop_min_side_pct ?? 10));
  args.push("--crop-max-h", String(cfg.crop_max_h ?? 1400));


  return new Promise((ok, fail) => {
    execFile(
      resolvePython(cfg.python),
      args,
      {
        cwd: HERE,
        timeout: cfg.run_timeout_ms,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" },
      },
      (err, stdout, stderr) => {
        if ((err as any)?.code === "ENOENT") {
          const py = resolvePython(cfg.python);
          fail(
            new Error(
              `没找到 Python 解释器（${py}）。装一个 Python 3，或在插件设置里填解释器的完整路径（data/config.json 的 python 字段），然后点「测试配置」。`,
            ),
          );
          return;
        }
        const out = String(stdout ?? "").trim();
        const line = out.split(/\r?\n/).filter((s) => s.trim().startsWith("{")).pop();
        if (line) {
          try {
            const data = JSON.parse(line) as SidecarResult;
            if (data.status === "error") {
              fail(new Error(data.message || "边车报错（没给原因）"));
              return;
            }
            ok(data);
            return;
          } catch (error: any) {
            fail(new Error(`边车输出不是 JSON：${error?.message ?? error}`));
            return;
          }
        }
        const tail = String(stderr ?? "").trim().split(/\r?\n/).slice(-3).join(" / ");
        fail(
          new Error(
            err
              ? `边车没跑成（${(err as any)?.code ?? err?.message}）${tail ? "：" + tail : ""}`
              : "边车没有任何输出",
          ),
        );
      },
    );
  });
}

const BUILTIN_PROMPT =
  "这几张图是从屏幕上抓的，可能一张也可能几张，按时间顺序拼在一起（格子越大说明那一刻画面变化越大）。" +
    "图上若有红色格子和边上的数字，那是坐标刻度，标的是这块屏幕的像素位置——它不是画面里的内容，也不是时间轴或界面元素；只在要指出某个东西在哪儿时才引用它。" +
    "直接说结论：屏幕上在干什么、打开了什么窗口、有什么文字或报错。" +
  "只写图上能看出来的。看不清、被遮住、或者拿不准的，就写「看不清」，不要补全，不要替界面里没出现的按钮和文字编说法。不超过 250 字。";

/** 这次送图的提示词：配置里写了就用配置，{question} 会被替换成本次的问题。 */
function buildPrompt(cfg: Config, question: string, promptText?: string): string {
  const custom = String(promptText ?? cfg.vision_prompt ?? "").trim();
  const asked = question ? `另外回答这个问题：${question}` : "";
  if (!custom) return BUILTIN_PROMPT + (asked ? "\n" + asked : "");
  if (custom.includes("{question}")) return custom.split("{question}").join(question || "（这次没有额外问题）");
  return asked ? custom + "\n" + asked : custom;
}
/** 可用作识图的对话模型：宿主登记过、且内核能直接调用。 */
function chatModels(ctx: Context): Array<{ id: string; name: string; model: string }> {
  try {
    return ctx.models
      .list("chat")
      .filter((m) => m.callable !== false)
      .map((m) => ({ id: m.id, name: m.name, model: m.model }));
  } catch {
    return [];
  }
}

/** 这次识图用哪个对话模型：指定的那个 → 当前会话人格的模型 → 列表里第一个能用的。 */
function pickChatModel(
  ctx: Context,
  session: any,
  want: string | null,
): { id: string; label: string } | null {
  const all = chatModels(ctx);
  const wanted = String(want ?? "").trim();
  if (wanted) {
    const hit =
      all.find((m) => m.id === wanted) ?? all.find((m) => m.model === wanted) ?? all.find((m) => m.name === wanted);
    if (hit) return { id: hit.id, label: `${hit.name}（${hit.model}）` };
    console.warn(`[peek] 配置的对话模型 ${wanted} 不在可用列表里，改用当前会话的模型`);
  }
  const personaId = String(session?.personaId ?? "").trim();
  if (personaId) {
    try {
      const persona = ctx.personas.list().find((p) => p.id === personaId);
      const bound = String(persona?.model ?? "").trim();
      if (bound) {
        const hit = all.find((m) => m.id === bound);
        if (hit) return { id: hit.id, label: `${hit.name}（${hit.model}）` };
      }
    } catch {
      // 拿不到人格就当没指定，往下走
    }
  }
  const first = all[0];
  return first ? { id: first.id, label: `${first.name}（${first.model}）` } : null;
}

/** 配置里那一档写了什么：none/off/空 = 不用；ollama = 本地；chat = 跟随会话；其它当模型 id。 */
function parseTarget(raw: unknown): { kind: "chat"; id: string | null } | { kind: "ollama" } | null {
  const v = String(raw ?? "").trim();
  const low = v.toLowerCase();
  if (!v || low === "none" || low === "off" || low === "no") return null;
  if (low === "ollama") return { kind: "ollama" };
  if (low === "chat") return { kind: "chat", id: null };
  return { kind: "chat", id: v };
}

/** 识图要依次试的几档：一号不行才用二号。两档碰巧是同一个模型就只留一份。 */
export function buildChain(
  ctx: Context,
  cfg: Config,
  session: any,
): Array<{ kind: "chat" | "ollama"; id: string; label: string }> {
  const chain: Array<{ kind: "chat" | "ollama"; id: string; label: string }> = [];
  const tiers: Array<[string, unknown]> = [
    ["一级", cfg.vision_primary],
    ["二级", cfg.vision_backup],
    ["三级", cfg.vision_third],
    ["四级", cfg.vision_fourth],
  ];
  for (const [tier, raw] of tiers) {
    const target = parseTarget(raw);
    if (!target) continue;
    if (target.kind === "ollama") {
      if (chain.some((c) => c.kind === "ollama")) continue;
      chain.push({ kind: "ollama", id: cfg.ollama_model, label: `${cfg.ollama_model}（本地）` });
      continue;
    }
    const pick = pickChatModel(ctx, session, target.id);
    if (!pick) {
      ctx.logger.warn(`看屏识图：${tier}「${String(raw)}」找不到可用的对话模型，跳过`);
      continue;
    }
    if (chain.some((c) => c.id === pick.id)) continue;
    chain.push({ kind: "chat", id: pick.id, label: pick.label });
  }
  return chain;
}

/** 交给对话模型看图。 */
async function describeChat(
  ctx: Context,
  modelId: string,
  cfg: Config,
  file: string,
  question: string,
  promptText?: string,
): Promise<string> {
  const b64 = (await readFile(file)).toString("base64");
  const ask = (noThink: boolean) => {
    // parameters 不在 ChatOptions 的类型里，但宿主会把它原样透传给服务商；
    // 有的 openai 兼容端点（Gemini）见 "thinking" 就整个 400，所以按需带、按需去。
    const opts: any = {
      model: modelId,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: buildPrompt(cfg, question, promptText) },
            { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
          ],
        },
      ],
      max_tokens: cfg.vision_max_tokens,
      signal: AbortSignal.timeout(cfg.vision_timeout_ms),
    };
    if (noThink) opts.parameters = { thinking: { type: "disabled" } };
    return ctx.llm.chat(opts);
  };
  // 有的服务商的 openai 兼容端点不认 thinking 字段，见到就整个请求 400。
  // 只在这一种情况下退一步重试，别的错误不吞。
  let reply: any;
  try {
    reply = await ask(cfg.vision_no_think);
  } catch (error: any) {
    const msg = String(error?.message ?? error);
    if (cfg.vision_no_think && /HTTP 400/.test(msg)) {
      ctx.logger.warn(`识图模型 ${modelId} 不认 thinking 参数，去掉后重试`);
      reply = await ask(false);
    } else {
      throw error;
    }
  }
  const text = String(reply?.text ?? "").trim();
  if (!text) {
    const pt = Number(reply?.usage?.prompt_tokens ?? 0);
    const why =
      reply?.finish_reason === "length"
        ? "正文还没开始就被输出上限截断（思考把额度吃完了）"
        : pt > 0 && pt < 1000
          ? `图片多半没送进去（这次提示只有 ${pt} token）`
          : reply?.reasoning_content
            ? "只返回了思考内容，没有正文"
            : "返回了空内容，多半是这个模型不支持图片输入";
    throw new Error(`对话模型没有返回描述：${why}`);
  }
  return text;
}

/** 问一次 nvidia-smi：现在还剩多少空闲显存（MiB）。查不到返回 null。 */
function freeVramMb(): number | null {
  const r = spawnSync("nvidia-smi", ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  const n = parseInt(String(r.stdout ?? "").trim().split(/\s+/)[0], 10);
  return Number.isFinite(n) ? n : null;
}

/** 本地那条路能不能走。不够就别硬加载，把话说清楚交给调用方。 */
function vramShort(cfg: Config): string | null {
  if (!cfg.vram_guard) return null;
  const free = freeVramMb();
  // 查不到就不拦——没装 nvidia-smi 的机器不该被这一条误伤。
  if (free === null) return null;
  if (free >= cfg.need_vram_mb) return null;
  return (
    `本地显存不够：只剩 ${free} MiB，加载 ${cfg.ollama_model} 至少要 ${cfg.need_vram_mb} MiB。` +
    `关掉别的东西再试，或者把识图改成走对话模型。`
  );
}

/** 交给本地 Ollama 看图。 */
async function describeOllama(cfg: Config, model: string, file: string, question: string, promptText?: string): Promise<string> {
  // 放在 try 外面：显存不够不是「连不上」，别被下面的兜底包成连接错误。
  const short = vramShort(cfg);
  if (short) throw new Error(short);
  const b64 = (await readFile(file)).toString("base64");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.vision_timeout_ms);
  try {
    const res = await fetch(`${cfg.ollama}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        prompt: buildPrompt(cfg, question, promptText),
        images: [b64],
        stream: false,
        options: { temperature: 0.1 },
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`本地 Ollama 返回 HTTP ${res.status}`);
    const data: any = await res.json();
    const text = String(data?.response ?? "").trim();
    if (!text) throw new Error("本地 Ollama 没有返回描述");
    return text;
  } catch (error: any) {
    if (controller.signal.aborted) throw new Error("本地 Ollama 响应超时");
    if (String(error?.message ?? "").startsWith("本地 Ollama")) throw error;
    throw new Error(`连不上本地 Ollama（${cfg.ollama}）：${error?.message ?? error}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 识图总入口：按链从上往下试，整条走完才把各档的原因一起报出来。 */
async function describe(
  ctx: Context,
  cfg: Config,
  session: any,
  file: string,
  question: string,
  promptText?: string,
): Promise<{ text: string; by: string; note?: string }> {
  const chain = buildChain(ctx, cfg, session);
  if (!chain.length) throw new Error("四级都没落上，没有可用的识图模型");
  const tried: string[] = [];
  for (const leg of chain) {
    try {
      const text =
        leg.kind === "ollama"
          ? await describeOllama(cfg, cfg.ollama_model, file, question, promptText)
          : await describeChat(ctx, leg.id, cfg, file, question, promptText);
      if (!tried.length) return { text, by: leg.label };
      ctx.logger.info(`看屏识图：换到 ${leg.label} 才成`);
      return { text, by: leg.label, note: `${tried.join("；")}；换到${leg.kind === "ollama" ? "本地" : "备用"} ${leg.label} 成了` };
    } catch (error: any) {
      tried.push(`${leg.label} 没成：${String(error?.message ?? error)}`);
    }
  }
  throw new Error(tried.join("；"));
}

type GifResult = {
  status?: string;
  message?: string;
  path?: string;
  frames?: number;
  total_frames?: number;
  animated?: boolean;
  duration?: number;
  size?: number[];
};

const GIF_PROMPT =
  "这是一张动图里抽出来的几帧，按时间顺序排成格子拼在一起；每格左上角标着帧号和时间（如 #3  0.84s）。" +
  "说清楚：这张图是什么、画面有没有在动、动的是哪一处、图里有什么文字或人物或物件。" +
  "只写图上能看出来的。看不清、拿不准的写「看不清」，不要补全，不要编。不超过 250 字。";

const STILL_PROMPT =
  "这是一张图片（不是动图）。说清楚：图里有什么、有没有文字或人物或物件，图上若有字就照抄。" +
  "只写图上能看出来的。看不清、拿不准的写「看不清」，不要补全，不要编。不超过 250 字。";

/** 跑一次动图边车：抽帧 + 拼图，读回它那一行 JSON。 */
function runGifSidecar(cfg: Config, file: string, maxFrames: number, maxWidth: number): Promise<GifResult> {
  const args = [
    cfg.gif_script,
    "--path", file,
    "--max-frames", String(maxFrames),
    "--max-width", String(maxWidth),
    "--out-dir", String(cfg.shot_dir),
  ];
  return new Promise((ok, fail) => {
    execFile(
      resolvePython(cfg.python),
      args,
      {
        cwd: HERE,
        timeout: cfg.run_timeout_ms,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" },
      },
      (err, stdout, stderr) => {
        if ((err as any)?.code === "ENOENT") {
          fail(
            new Error(
              `没找到 Python 解释器（${resolvePython(cfg.python)}）。装一个 Python 3，或在插件设置里填解释器的完整路径（python 字段）。`,
            ),
          );
          return;
        }
        const out = String(stdout ?? "").trim();
        const line = out.split(/\r?\n/).filter((x) => x.trim().startsWith("{")).pop();
        if (line) {
          try {
            const data = JSON.parse(line) as GifResult;
            if (data.status === "error") {
              fail(new Error(data.message || "动图边车报错（没给原因）"));
              return;
            }
            ok(data);
            return;
          } catch (error: any) {
            fail(new Error(`动图边车输出不是 JSON：${error?.message ?? error}`));
            return;
          }
        }
        const tail = String(stderr ?? "").trim().split(/\r?\n/).slice(-3).join(" / ");
        fail(
          new Error(
            err
              ? `动图边车没跑成（${(err as any)?.code ?? err?.message}）${tail ? "：" + tail : ""}`
              : "动图边车没有任何输出",
          ),
        );
      },
    );
  });
}

/** 旧配置迁移：以前是 vision_mode + vision_model，换成一级/二级。 */
function normalizeSaved(raw: any): any {
  if (!raw || typeof raw !== "object") return raw ?? {};
  const out: any = { ...raw };
  if (out.vision_primary === undefined) {
    const mode = String(out.vision_mode ?? "").trim().toLowerCase();
    const want = String(out.vision_model ?? "").trim();
    if (mode === "ollama") out.vision_primary = "ollama";
    else if (want) out.vision_primary = want;
    else out.vision_primary = "chat";
  }
  delete out.vision_mode;
  delete out.vision_model;
  // 0.1.11：默认出图目录从插件根下的 shots/ 挪到 data/shots/。旧配置里若存着旧默认路径，删掉，按新默认走。
  if (typeof out.shot_dir === "string" && resolve(out.shot_dir).toLowerCase() === resolve(join(HERE, "shots")).toLowerCase()) {
    delete out.shot_dir;
  }
  return out;
}

/**
 * 0.1.11 起默认出图目录从插件根下的 shots/ 挪到 data/shots/。
 *
 * 商店升级要先确认插件目录里每个子目录都是自己认识的，根下留着 shots/ 会拦更新
 * （「无法确认目录归属：shots」）。启动时旧目录还在就挪进 data/shots：
 * 目标不存在就整个改名，已存在就逐项搬、同名的留在原处不动。搬不动只记一句 warn。
 */
function migrateLegacyShots(target: string, warn: (msg: string) => void): void {
  const legacy = join(HERE, "shots");
  if (resolve(legacy) === resolve(DEFAULTS.shot_dir)) return;
  if (resolve(target) !== resolve(DEFAULTS.shot_dir)) return;
  if (!existsSync(legacy)) return;
  try {
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      renameSync(legacy, target);
      return;
    }
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(legacy)) {
      let to = join(target, name);
      if (existsSync(to)) to = join(target, name + ".legacy");
      if (existsSync(to)) continue;
      renameSync(join(legacy, name), to);
    }
    try {
      rmdirSync(legacy);
    } catch {
      // 还剩下的没搬走，留在原处
    }
  } catch (error) {
    warn(`旧出图目录 shots/ 没搬成：${(error as Error)?.message ?? error}`);
  }
}

/** 本地视觉那一档在用吗。旧版去读宿主 plugins.json 判断 eyes 开没开，那是别人的私有配置，不读了。 */
function localVisionOn(cfg: Config): boolean {
  return ["vision_primary", "vision_backup", "vision_third", "vision_fourth"].some(
    (key) => String((cfg as any)[key] ?? "") === "ollama",
  );
}

export async function apply(ctx: Context) {
  let saved: Partial<Config> | null = null;
  try {
    saved = (await ctx.config.read("config.json")) as Partial<Config> | null;
  } catch {
    saved = null;
  }
  let cfg: Config = { ...DEFAULTS, ...normalizeSaved(saved) };

  /** 读一份当前配置：改 config.json 不用重启进程。
   *
   *  以前叫 reload()，把结果写回共享的 cfg。两个请求并发时，A 读到这里让出，
   *  B 把 cfg 换掉，A 再往下走用的就是 B 的配置——A 按 text_layer=false 起边车，
   *  回执却按 B 的 true 去解读。现在只读不写，调用方拿这一份用完就扔。
   */
  const readConfig = async (): Promise<Config> => {
    try {
      const again = (await ctx.config.read("config.json")) as Partial<Config> | null;
      return { ...DEFAULTS, ...normalizeSaved(again) };
    } catch {
      // 读不到就沿用启动时那份
      return cfg;
    }
  };

  migrateLegacyShots(cfg.shot_dir, (msg) => ctx.logger.warn(msg));
  try {
    await mkdir(cfg.shot_dir, { recursive: true });
  } catch {
    // 建不出来也先别拦，边车那边会自己报
  }
  if (!existsSync(resolve(cfg.script))) {
    ctx.logger.warn(`看屏边车不在：${cfg.script}`);
  }
  if (!existsSync(resolve(cfg.gif_script))) {
    ctx.logger.warn(`动图边车不在：${cfg.gif_script}`);
  }
  if (localVisionOn(cfg)) {
    ctx.logger.warn(
      `本地视觉这一档在用（${cfg.ollama_model}）。它会把模型拉进显卡，显存不够时整机可能卡住；同时还有别的插件在用本地视觉模型的话，留一个就够。`,
    );
    if (cfg.tool_permission !== "safe") {
      ctx.logger.warn("工具权限是 ask：宿主没有审批流时，抓屏会被直接拒。要能直接用，把设置里的权限改成 safe。");
    }
  }

  ctx.tools.register({
    name: "see_now",
    description:
      "抓一段屏幕（默认 10 秒），只保留画面真正变化的那几帧，拼成一张图后看图说话。" +
      "问「我在干嘛」「屏幕上是什么」「刚才弹出什么了」「这个界面有什么」时用它。" +
      "画面不动的时间几乎不留帧，所以不用担心浪费；但一次要等几秒到十几秒。" +
      "抓到的画面会交给下面配的识图模型，不是留在本机——介意就别抓整屏。",
    schema: {
      type: "object",
      properties: {
        seconds: { type: "number", description: "抓多久，默认 10 秒，范围 2-60" },
        max_frames: { type: "number", description: "一张图最多装几帧，默认 6，范围 1-12" },
        max_width: { type: "number", description: "成品图最大宽度，默认 1600，范围 400-4096" },
        grid: {
          type: "string",
          description: "坐标网格：auto（默认，自动步长）、0 关闭，或给像素步长。只对单帧生效，标的数是屏幕像素坐标",
        },
        pool_ttl_seconds: {
          type: "number",
          description: "这次留下的帧在缓存池里放多少秒，0 = 阅后即焚（默认跟随配置）。给了就覆盖这一次",
        },
        monitors: {
          type: "string",
          description: "抓哪几块屏：primary（默认，主屏）、all（全部）、或编号逗号分隔如 1,3。只在多显示器时有区别",
        },
        target: {
          type: "string",
          description:
            "抓屏范围：screen（默认，整屏）、window（只抓前台窗口那一块，窗口移动会跟着走）、" +
            "app（按进程名或标题抓指定窗口，不在前台、被别的窗口挡着也能抓到）",
        },
        app: {
          type: "string",
          description:
            "target=app 时抓哪个窗口：进程名（如 horizon-client、chrome.exe）或窗口标题的一段，不分大小写。" +
            "匹配到多个时取面积最大的那个",
        },
        question: { type: "string", description: "想重点看什么，可省略" },
      },
      required: [],
    },
    danger: cfg.tool_permission === "safe" ? "safe" : "ask",
    run: async (args: any, session: any) => {
      // 这一次调用用这一份配置，整轮不再读共享状态。
      const cur = await readConfig();
      const seconds = Math.max(2, Math.min(60, Number(args?.seconds ?? cur.seconds) || cur.seconds));
      const maxFrames = Math.max(1, Math.min(12, Number(args?.max_frames ?? cur.max_frames) || cur.max_frames));
      // 取整：边车 --max-width 是 int，传 1600.5 过去 argparse 直接报错退出（see_gif 那边早有 clampInt）。
      // 配置里被写成非数字时也回落到 1600，别把 "NaN" 递给边车。
      const rawWidth = Number(args?.max_width ?? cur.max_width);
      const maxWidth = Math.round(Math.max(400, Math.min(4096, Number.isFinite(rawWidth) ? rawWidth : 1600)));
      const question = String(args?.question ?? "").trim();
      // 本次调用的网格设置只影响这一次，不写回配置——下面 readConfig() 每次都是新的一份，
      // 以前就是在 reload 之后生效不出效果。
      const gridArg =
        args?.grid !== undefined && args?.grid !== null && String(args.grid).trim() !== ""
          ? String(args.grid).trim()
          : String(cur.grid ?? DEFAULTS.grid);
      const poolArg =
        args?.pool_ttl_seconds !== undefined && args?.pool_ttl_seconds !== null && Number.isFinite(Number(args.pool_ttl_seconds))
          ? Math.max(0, Number(args.pool_ttl_seconds))
          : Number(cur.pool_ttl ?? 0);
      const monitorsArg =
        args?.monitors !== undefined && args?.monitors !== null && String(args.monitors).trim() !== ""
          ? String(args.monitors).trim()
          : String(cur.monitors ?? DEFAULTS.monitors);
      const targetArg =
        args?.target !== undefined && args?.target !== null && String(args.target).trim() !== ""
          ? String(args.target).trim().toLowerCase()
          : String(cur.target ?? DEFAULTS.target);
      const appArg =
        args?.app !== undefined && args?.app !== null && String(args.app).trim() !== ""
          ? String(args.app).trim()
          : String(cur.app ?? DEFAULTS.app);

      let data: SidecarResult;
      try {
        data = await runSidecar(
          { ...cur, grid: gridArg, pool_ttl: poolArg, monitors: monitorsArg, target: targetArg, app: appArg },
          seconds, maxFrames, maxWidth);
      } catch (error: any) {
        return `错误：${error?.message ?? String(error)}`;
      }

      if (data.status === "blocked") {
        const why = String(data.reason ?? "").trim() || "指定的窗口没抓到";
        return [
          `没抓到，这次没有出图：${why}`,
          data.target === "app"
            ? `要找的窗口：${appArg || "（没填匹配串）"}`
            : "要找的窗口：前台窗口",
          "没有退回整屏——那等于把没被要求看的东西也一起交出去。" +
            "要允许退回，把设置里「抓不到就退回整屏」打开。",
        ].join("\n");
      }

      const file = String(data.path ?? "");
      const mon = data.monitors;
      const monLine =
        mon && (mon.count ?? 0) > 1
          ? `屏：第 ${(mon.picked ?? []).join("、")} 块（共 ${mon.count} 块）`
          : "";
      const scopeLine =
        data.target === "window"
          ? "范围：前台窗口"
          : data.target === "app"
            ? `范围：窗口 ${appArg || "（没填匹配串）"}`
            : "";
      const head = [
        `抓 ${data.shot_frames ?? 0} 帧，留 ${data.kept_frames ?? 0} 帧，${data.seconds ?? seconds} 秒`,
        data.tier ? `档位：${data.tier}` : "",
        monLine,
        scopeLine,
      ]
        .filter(Boolean)
        .join("｜");

      // 屏幕几乎没动：边车把上一张原样递回来了，不重复识图。
      if (data.reused) {
        const reuseLook = String(data.look ?? "").trim();
        return [
          head,
          `图：${file}（复用上次那张）`,
          reuseLook ? `上次的描述：${reuseLook}` : "",
          data.note ?? "",
        ]
          .filter(Boolean)
          .join("\n");
      }

      const parts = [head, `图：${file}`];
      // 缓存池：这次留下的帧逐张存了一份，要抠细节就单独看某一帧。
      const poolList = Array.isArray(data.pool) ? data.pool : [];
      if (poolList.length) {
        const shown = poolList.slice(0, 6).map((f) => `第 ${f.i ?? "?"} 帧 ≈${f.t ?? 0}s ${f.file ?? ""}`);
        parts.push(
          `缓存池 ${poolList.length} 张（${poolArg > 0 ? `留 ${poolArg} 秒` : "阅后即焚"}）：\n` +
            shown.join("\n") +
            (poolList.length > 6 ? `\n…还有 ${poolList.length - 6} 张` : ""),
        );
      }

      const window = String(data.text?.window ?? "").trim();
      const blocks = data.text?.blocks ?? [];
      const textPack: any = data.text ?? {};
      if (textPack.ok && (window || blocks.length)) {
        const lines = blocks
          .slice(0, 40)
          .map((b) => (b.t ? String(b.t) : ""))
          .filter(Boolean);
        parts.push(
          `文字层（UIA + OCR${textPack.ocr_lang ? "，" + textPack.ocr_lang : ""}）` +
            (window ? `｜窗口：${window}` : "") +
            (lines.length ? "\n" + lines.join(" / ") : ""),
        );
      }

      // 跳过控件读取、按弱判据放行、读取报错——这三种都必须跟着回执出去。
      // 不然只看到「没有控件」，分不清是屏幕上本来就空，还是我们主动没读。
      const textFlags = [textPack.uia_skipped, textPack.identity_weak, textPack.uia_error]
        .map((x: any) => String(x ?? "").trim())
        .filter(Boolean);
      if (textFlags.length) parts.push(`文字层状态：${textFlags.join("；")}`);
      // 认字这一路自己挂了（没装语言包、OCR 引擎起不来），控件那一路可能还是好的。
      // 以前这条只填在边车回执里、没人转发，看着就像「屏幕上没字」。
      if (textPack.ocr_error) parts.push(`认字没认出来：${String(textPack.ocr_error)}`);
      if (!textPack.ok && (textPack.error || cur.text_layer)) {
        // 失败原因原样带出来：超时、PS 起不来、回话不是 JSON、控件读崩了，
        // 每一种的处置都不一样。只说「没有回话」等于让人回去猜。
        const why = String(textPack.error ?? "").trim();
        const where = textPack.target ? `（${String(textPack.target)} 档）` : "";
        parts.push(why ? `文字层没成${where}：${why}` : "文字层没成：边车没给原因，可能这一步根本没跑到");
      }
      if (!file || !existsSync(file)) {
        parts.push("没有出图，这部分没看成。");
        return parts.join("\n");
      }

      try {
        const look = await describe(ctx, cur, session, file, question);
        parts.push(`屏幕描述（${look.by}）：\n${look.text}`);
        if (look.note) parts.push(`说明：${look.note}`);
      } catch (error: any) {
        parts.push(`图出来了但没识成：${error?.message ?? String(error)}`);
      }
      if (data.note) parts.push(`边车备注：${data.note}`);
      return parts.join("\n");
    },
  });

  ctx.tools.register({
    name: "see_gif",
    description:
      "看一张本地动图（gif / webp）或静态图片：均匀抽最多 12 帧，拼成一张带帧号和时间标注的图，再交给识图模型描述。" +
      "问「这张 gif 是什么」「它在动什么」「图里写了什么字」时用它。识图链和 see_now 共用同一套配置（同一组模型档位）。" +
      "图和拼图会交给识图模型，不是留在本机——介意就别用。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "本地图片完整路径（gif / webp / png / jpg）" },
        max_frames: { type: "number", description: "抽几帧，默认 5，范围 1-12" },
        max_width: { type: "number", description: "拼图最大宽度，默认 1600，范围 400-4096" },
        question: { type: "string", description: "想重点看什么，可省略" },
      },
      required: ["path"],
    },
    danger: cfg.tool_permission === "safe" ? "safe" : "ask",
    run: async (args: any, session: any) => {
      const cur = await readConfig();
      const rawPath = String(args?.path ?? "").trim();
      if (!rawPath) return "错误：没给 path（本地图片的完整路径）";
      // 边车 cwd 是插件目录，这里先解析成绝对路径：相对路径在两边各按各的 cwd 算会对不上
      const file = resolve(rawPath);
      if (!existsSync(file)) return `错误：找不到这个文件：${file}`;
      try {
        if (!statSync(file).isFile()) return `错误：这个路径不是文件：${file}`;
      } catch (error: any) {
        return `错误：读不了这个文件：${error?.message ?? error}`;
      }
      // 取整：小数会原样传给 python 的 int 参数，argparse 直接报错退出。
      // 兜底成有限数：配置被手改成非数字时 Number 得 NaN，原样传下去 python 一样报错。
      const clampInt = (v: unknown, fallback: unknown, lo: number, hi: number, last: number): number => {
        let n = Math.trunc(Number(v));
        if (!Number.isFinite(n) || n <= 0) n = Math.trunc(Number(fallback));
        if (!Number.isFinite(n) || n <= 0) n = last;
        return Math.max(lo, Math.min(hi, n));
      };
      const maxFrames = clampInt(args?.max_frames ?? 5, 5, 1, 12, 5);
      const maxWidth = clampInt(args?.max_width ?? cur.max_width, cur.max_width, 400, 4096, 1600);
      const question = String(args?.question ?? "").trim();

      let data: GifResult;
      try {
        data = await runGifSidecar(cur, file, maxFrames, maxWidth);
      } catch (error: any) {
        return `错误：${error?.message ?? String(error)}`;
      }
      const outFile = String(data.path ?? "");
      if (!outFile || !existsSync(outFile)) return "没出图：抽帧完了但拼图文件不见了";
      const head = [
        data.animated
          ? `动图：共 ${data.total_frames ?? 0} 帧（${data.duration ?? 0}s），抽了 ${data.frames ?? 0} 帧`
          : "静态图：1 帧",
        data.size ? `${data.size[0]}×${data.size[1]}` : "",
      ]
        .filter(Boolean)
        .join("｜");
      const parts = [head, `图：${outFile}`];
      try {
        const look = await describe(ctx, cur, session, outFile, question, data.animated ? GIF_PROMPT : STILL_PROMPT);
        parts.push(`图描述（${look.by}）：\n${look.text}`);
        if (look.note) parts.push(`说明：${look.note}`);
      } catch (error: any) {
        parts.push(`图出来了但没识成：${error?.message ?? String(error)}`);
      }
      return parts.join("\n");
    },
  });

  ctx.web.api("/plugins/peek/test", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const lines: string[] = [];
    let ok = true;
    try {
      const cur = await readConfig();

      // 1. python 起不起得来
      const py = resolvePython(cur.python);
      const wantPy = String(cur.python ?? "").trim();
      if (wantPy && !existsSync(wantPy))
        lines.push(`[!] 配置的 python 路径不存在：${wantPy}，已回落到 PATH 里的 python`);
      let pyOk = false;
      try {
        const out = spawnSync(py, ["-c", "import sys; print(sys.version.split()[0])"], { timeout: 15000, encoding: "utf8" });
        if (out.error || out.status !== 0) {
          ok = false;
          lines.push(`[×] Python：${py} 调不动 —— ${out.error?.message ?? String(out.stderr ?? "").trim() ?? ("退出码 " + out.status)}`);
          // 后面那条依赖检查没有意义，python 都起不来
          lines.push(
            process.platform === "win32"
              ? "    装一个 Python 3，或在插件设置里填解释器的完整路径（python 字段）；Windows 商店那个 python 别名不算。"
              : "    装一个 Python 3，或在插件设置里填解释器的完整路径（python 字段）。",
          );
        } else {
          pyOk = true;
          lines.push(`[✓] Python ${String(out.stdout ?? "").trim()}：${py}`);
        }
      } catch (error: any) {
        ok = false;
        lines.push(`[×] Python：${py} 调不动 —— ${error?.message ?? error}`);
      }

      // 2. 边车脚本在不在
      const script = resolve(cur.script);
      if (existsSync(script)) lines.push(`[✓] 边车脚本：${script}`);
      else { ok = false; lines.push(`[×] 边车脚本不在：${script}`); }

      // 2b. 依赖：Pillow 抓图、numpy 算差分；Linux 上还要 mss 抓屏（python 起不来就不查，免得同一条错报两遍）
      if (pyOk) try {
        const needMss = process.platform !== "win32";
        const depCode = needMss
          ? "import PIL, numpy, mss; print(PIL.__version__, numpy.__version__, mss.__version__)"
          : "import PIL, numpy; print(PIL.__version__, numpy.__version__)";
        const dep = spawnSync(py, ["-c", depCode], {
          timeout: 20000,
          encoding: "utf8",
        });
        if (dep.error || dep.status !== 0) {
          ok = false;
          const why = String(dep.stderr ?? "").trim().split(/\r?\n/).slice(-1)[0] || dep.error?.message || ("退出码 " + dep.status);
          lines.push(needMss ? `[×] 缺依赖 Pillow / numpy / mss —— ${why}` : `[×] 缺依赖 Pillow / numpy —— ${why}`);
          lines.push("    在插件的 see_now_sidecar.py 所在目录跑一句：pip install -r requirements.txt");
        } else {
          lines.push(`[✓] 依赖：Pillow ${String(dep.stdout ?? "").trim()}`);
        }
      } catch (error: any) {
        ok = false;
        lines.push(`[×] 依赖检查没跑成 —— ${error?.message ?? error}`);
      }

      // 3. 识图这几级各落到谁身上
      const chain = buildChain(ctx, cur, null);
      if (!chain.length) {
        ok = false;
        lines.push("[×] 识图：一级和二级都没落上，没有能用的模型");
      } else {
        const names = ["一级", "二级", "备用"];
        chain.forEach((leg, i) => {
          lines.push(`[✓] ${names[i] ?? "备用"}识图：${leg.label}`);
        });
        if (chain.some((c) => c.kind === "chat")) {
          lines.push(
            `    共 ${chatModels(ctx).length} 个可用对话模型；选「跟随当前会话」时，谁跟我说话就用谁看图，这里看不到会话，按列第一个算。`,
          );
        }
      }

      // 4. 本地 Ollama（本地是一级就必查；只是备用时查不到只提示，不算失败）
      const isFallback = !(chain.length && chain[0].kind === "ollama");
      try {
        const r = await fetch(`${cur.ollama}/api/tags`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data: any = await r.json();
        const names: string[] = (data?.models ?? []).map((m: any) => String(m?.name ?? ""));
        const want = String(cur.ollama_model ?? "").trim();
        const hit = names.includes(want) || names.includes(want + ":latest") || names.some((n) => n.startsWith(want + ":"));
        if (hit) lines.push(`[✓] 本地模型 ${want} 在 Ollama 里（共 ${names.length} 个模型）`);
        else if (isFallback) lines.push(`[!] 本地退路 ${want} 不在 Ollama 里，对话模型看不了图时没人接手。现有：${names.slice(0, 8).join("、") || "一个都没有"}`);
        else {
          ok = false;
          lines.push(`[×] 本地模型 ${want} 不在 Ollama 里。现有：${names.slice(0, 8).join("、") || "一个都没有"}`);
        }
      } catch (error: any) {
        if (isFallback) lines.push(`[!] 连不上 Ollama（${cur.ollama}）：${error?.message ?? error}；只影响退路`);
        else {
          ok = false;
          lines.push(`[×] 连不上 Ollama（${cur.ollama}）：${error?.message ?? error}`);
        }
      }

      // 5. 出图目录能不能建
      try {
        await mkdir(cur.shot_dir, { recursive: true });
        lines.push(`[✓] 出图目录：${cur.shot_dir}`);
      } catch (error: any) {
        ok = false;
        lines.push(`[×] 出图目录建不出来：${cur.shot_dir} —— ${error?.message ?? error}`);
      }

      lines.push("");
      lines.push("这只是配置检查。真要出图，用 see_now 抓一段。");
      return reply(200, { ok, lines });
    } catch (error: any) {
      return reply(500, { ok: false, lines: [`检查本身出错：${error?.message ?? error}`] });
    }
  });

  ctx.web.page(
    "/plugins/peek/",
    async (_req, res) => {
      const cur = await readConfig();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      const warns: string[] = [];
      if (localVisionOn(cur)) {
        warns.push(
          `本地视觉这一档在用（${cur.ollama_model}）。这种模型会把显存吃满，显存不够、或者同时有别的插件也在拉本地视觉模型时，整机可能卡住（本机实测过）。`,
        );
      }
      if (cur.tool_permission !== "safe") {
        warns.push(
          "工具权限是 ask：宿主每次调用前要先确认，没有审批流的宿主会直接拒掉。要让抓屏平时就能用，把「工具权限」改成 safe——代价是任何会话都能抓屏，画面也会交给识图模型。",
        );
      }
      res.end(renderPage(cur, chatModels(ctx), warns));
    },
    { title: "看屏", navigation: true },
  );

  // 同一插件实例内，上一笔写完才读下一笔要合并的配置。
  let pendingSave = Promise.resolve();
  ctx.web.api("/plugins/peek/save", async (req, res) => {
    try {
      const patchIn = sanitize(await readBody(req));
      const keys = Object.keys(patchIn);
      if (!keys.length) throw new Error("没有可保存的字段");
      const save = pendingSave.then(async () => {
        const current = await ctx.config.read<Record<string, unknown>>("config.json");
        await ctx.config.save("config.json", { ...current, ...patchIn });
      });
      pendingSave = save.catch(() => {});
      await save;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, saved: keys }));
    } catch (error: any) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: error?.message ?? String(error) }));
    }
  });

  ctx.effect(() => () => {
    ctx.logger.info("peek 已清理");
  });
}
