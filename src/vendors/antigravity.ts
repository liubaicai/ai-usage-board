import type { Adapter } from "@/lib/adapters"
import { statusFromWindows, type QuotaWindow, type VendorDef } from "@/lib/types"

/**
 * Google Antigravity（agy CLI）· 订阅制
 *
 * 接入方式：**直接执行官方命令 `agy -p /usage`**，解析其输出。
 * 官方政策收紧后不再允许用登录 token 直连内部配额接口，故旧实现
 * （OAuth 刷新 → loadCodeAssist → retrieveUserQuotaSummary / fetchAvailableModels）
 * 已整体移除，账号配置不再需要 token / Client ID / Client Secret / 项目 ID，也不需要代理。
 *
 * 命令输出（制表符或多个空格分隔，时间可能是 ISO UTC 或 `YYYY-MM-DD HH:mm CST`）：
 *   Quota:
 *   Gemini Models          Weekly Limit Remaining     80%   2026-12-13 12:11 CST
 *   Gemini Models          Five Hour Limit Remaining  47%   2026-12-08 15:28 CST
 *   Claude and GPT models  Weekly Limit Remaining     100%  1970-01-01 08:00 CST
 *   Claude and GPT models  Five Hour Limit Remaining  100%  1970-01-01 08:00 CST
 *
 * 语义：百分比是**剩余**比例（与本面板进度条口径一致），时间戳是重置时刻；
 * 1970-01-01 表示该窗口尚未使用、无重置时间。
 *
 * 前置条件：部署机需安装 agy CLI 并已完成 Google 登录（凭据由 CLI 自行管理）。
 * 可执行文件默认按 PATH 查找 `agy`，可用环境变量 AGY_BIN / ANTIGRAVITY_AGY_BIN 指定绝对路径。
 */

export const antigravity: VendorDef = {
  id: "antigravity",
  name: "Antigravity",
  vendor: "Google",
  kind: "subscription",
  authType: "cli",
  /** 走本机命令、不发网络请求，表单不展示代理输入 */
  noProxy: true,
  // 无需任何凭据输入：配额由服务端调用本机 agy 读取
  fields: [],
}

/** 命令超时：实测正常返回约 7 秒，留足余量 */
const AGY_TIMEOUT_MS = 60_000

/** 去掉 ANSI 颜色序列（CLI 在不同终端下可能带色） */
function stripAnsi(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "")
}

/** 执行 `agy -p /usage` 并返回 stdout（纯文本）。
 *  注意：动态 import node:child_process —— 客户端 bundle 也会加载厂商文件（只取 VendorDef），
 *  顶层静态引入 Node 内建模块会被 next.config 的 alias 置空，动态引入可确保只在服务端解析。 */
async function runAgyUsage(): Promise<string> {
  const bin =
    (process.env.AGY_BIN || process.env.ANTIGRAVITY_AGY_BIN || "agy").trim() || "agy"
  const { execFile } = await import("child_process")
  return new Promise<string>((resolve, reject) => {
    execFile(
      bin,
      ["-p", "/usage"],
      {
        timeout: AGY_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      },
      (err, stdout, stderr) => {
        const out = stripAnsi(String(stdout ?? ""))
        if (!err) {
          resolve(out)
          return
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean }
        if (e.code === "ENOENT") {
          reject(
            new Error(
              `未找到 agy 命令（${bin}）：请在部署机安装 Antigravity CLI 并完成登录，或用环境变量 AGY_BIN 指定可执行文件路径`
            )
          )
          return
        }
        if (e.killed) {
          reject(new Error(`agy -p /usage 超时（${AGY_TIMEOUT_MS / 1000} 秒）`))
          return
        }
        const detail = stripAnsi(String(stderr ?? "")).trim().slice(0, 200)
        reject(
          new Error(
            `agy -p /usage 执行失败：${e.message.trim()}${detail ? ` ｜ ${detail}` : ""}`
          )
        )
      }
    )
  })
}

interface UsageRow {
  /** 原始分组名，如 Gemini Models / Claude and GPT models */
  group: string
  /** 原始窗口名，如 Weekly Limit Remaining */
  window: string
  /** 剩余百分比 0-100 */
  remaining: number
  /** 重置时刻原文 */
  resetRaw?: string
}

/** 匹配一行配额：<分组> <窗口> Limit Remaining <百分比>% [重置时间] */
const ROW_RE =
  /^(.+?)\s+((?:five[\s-]*hour|weekly|monthly|daily|hourly)\s+limit\s+remaining)\s+(\d+(?:\.\d+)?)%\s*(.*)$/i

function parseRows(output: string): UsageRow[] {
  const rows: UsageRow[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^quota[:：]?$/i.test(line)) continue
    const m = ROW_RE.exec(line)
    if (!m) continue
    const remaining = Number(m[3])
    if (!Number.isFinite(remaining)) continue
    rows.push({
      group: m[1].trim(),
      window: m[2].trim(),
      remaining,
      resetRaw: m[4].trim() || undefined,
    })
  }
  return rows
}

/**
 * 解析重置时刻 → 毫秒时间戳；无法解析或为 epoch（未使用、无重置）时返回 null。
 * 支持 `2026-12-13T04:11:52Z` 与 `2026-12-13 12:11 CST`（CST 按东八区）。
 */
function parseResetAt(raw?: string): number | null {
  if (!raw) return null
  const text = raw.trim()
  if (!text) return null
  let iso = text
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([A-Za-z]{2,5})?$/.exec(text)
  if (m) {
    const [, date, time, tz] = m
    const offset = !tz || /^(utc|z)$/i.test(tz) ? "Z" : /^cst$/i.test(tz) ? "+08:00" : null
    if (offset) iso = `${date}T${time.length === 5 ? `${time}:00` : time}${offset}`
  }
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  // 1970-01-01：窗口尚未使用，接口不给真实重置时间
  if (ms <= 0) return null
  return ms
}

function formatResetIn(ms: number | null): string | undefined {
  if (ms === null) return undefined
  const diff = ms - Date.now()
  if (diff <= 0) return "即将重置"
  const d = Math.floor(diff / 86_400_000)
  const h = Math.floor((diff % 86_400_000) / 3_600_000)
  const min = Math.floor((diff % 3_600_000) / 60_000)
  if (d > 0) return `${d}d ${String(h).padStart(2, "0")}h`
  return h > 0 ? `${h}h ${String(min).padStart(2, "0")}m` : `${min}m`
}

/** 窗口名 → 展示标签与稳定 ID 后缀 */
function windowMeta(raw: string): { label: string; key: string; order: number } {
  if (/five[\s-]*hour/i.test(raw)) return { label: "5 小时限额", key: "5h", order: 0 }
  if (/week/i.test(raw)) return { label: "每周限额", key: "weekly", order: 1 }
  if (/month/i.test(raw)) return { label: "每月限额", key: "monthly", order: 2 }
  if (/day/i.test(raw)) return { label: "每日限额", key: "daily", order: 3 }
  if (/hour/i.test(raw)) return { label: "小时限额", key: "hourly", order: 4 }
  return { label: raw, key: raw.toLowerCase().replace(/[^a-z0-9]+/g, "-"), order: 9 }
}

/** 分组名 → 卡片上的短名（保持官方语义，只做缩写） */
function groupLabel(raw: string): string {
  if (/gemini/i.test(raw)) return "Gemini"
  if (/claude/i.test(raw) && /gpt/i.test(raw)) return "Claude & GPT"
  return raw
}

function slug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
}

export const adapter: Adapter = async () => {
  const output = await runAgyUsage()
  const rows = parseRows(output)
  if (!rows.length) {
    throw new Error(`未能从 agy -p /usage 解析出配额行：${output.trim().slice(0, 200)}`)
  }

  // 按分组聚合，组内按 5 小时 → 每周 → 其它排序；分组顺序保持命令输出顺序
  const groups = new Map<string, UsageRow[]>()
  for (const row of rows) {
    const list = groups.get(row.group)
    if (list) list.push(row)
    else groups.set(row.group, [row])
  }

  const windows: QuotaWindow[] = []
  for (const [group, list] of groups) {
    const name = groupLabel(group)
    const gid = slug(group)
    list
      .map((row) => ({ row, meta: windowMeta(row.window) }))
      .sort((a, b) => a.meta.order - b.meta.order)
      .forEach(({ row, meta }) => {
        const remaining = Math.min(100, Math.max(0, row.remaining))
        windows.push({
          id: `antigravity-${gid}-${meta.key}`,
          label: meta.label,
          group: name,
          // 数据侧统一用「已用百分比」，展示层再换算为剩余
          usedPercent: Math.min(100, Math.max(0, Math.round(100 - remaining))),
          resetIn: formatResetIn(parseResetAt(row.resetRaw)),
        })
      })
  }

  return {
    windows,
    status: statusFromWindows(windows),
    note: "agy CLI 配额",
  }
}
