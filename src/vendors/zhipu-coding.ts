import { authGetJson } from "@/lib/http"
import type { Adapter } from "@/lib/adapters"
import { statusFromWindows, type QuotaWindow, type VendorDef } from "@/lib/types"

/**
 * GLM Coding Plan（智谱编码套餐）· 订阅制
 * 接入方式：API Key（**裸 Key 鉴权，不带 Bearer 前缀**）；
 * 区域可选：国内站 / 国际站(z.ai) / 国内团队版（需团队 ID + 项目 ID）。
 * 查询的是订阅配额（5 小时窗口 / 每周窗口），与 Codex / Claude Code 的限额形态一致。
 * 接口来源：cc-switch 项目公开脚本（farion1231/cc-switch#1588、v3.17.0 团队版说明）。
 */
export const zhipuCoding: VendorDef = {
  id: "zhipu-coding",
  name: "GLM Coding Plan",
  vendor: "智谱 AI",
  kind: "subscription",
  authType: "apikey",
  fields: [
    {
      key: "region",
      label: "区域",
      required: true,
      options: [
        { value: "cn", label: "国内站 open.bigmodel.cn" },
        { value: "intl", label: "国际站 api.z.ai" },
        { value: "team", label: "国内团队版（需团队ID·项目ID）" },
      ],
    },
    {
      key: "apiKey",
      label: "API Key",
      placeholder: "Coding Plan 的 API Key（id.secret）",
      secret: true,
      required: true,
    },
    {
      key: "teamId",
      label: "团队 ID（organization）",
      placeholder: "请求头 bigmodel-organization 对应的团队 ID",
      required: true,
      dependsOn: { key: "region", value: "team" },
    },
    {
      key: "projectId",
      label: "项目 ID（project）",
      placeholder: "请求头 bigmodel-project 对应的项目 ID",
      required: true,
      dependsOn: { key: "region", value: "team" },
    },
  ],
}

const BASE: Record<string, string> = {
  cn: "https://open.bigmodel.cn",
  intl: "https://api.z.ai",
  team: "https://open.bigmodel.cn",
}

/** nextResetTime(毫秒时间戳) → "6d 23h" / "3h 12m" 倒计时（周级窗口按天展示） */
function formatResetIn(ts: number): string {
  const ms = ts - Date.now()
  if (ms <= 0) return "即将重置"
  const d = Math.floor(ms / 86_400_000)
  const h = Math.floor((ms % 86_400_000) / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  if (d > 0) return `${d}d ${String(h).padStart(2, "0")}h`
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`
}

/**
 * 用量/配额查询：GET {base}/api/monitor/usage/quota/limit（裸 Key）
 * 个人版：无额外参数；团队版：追加 ?type=2 与请求头 bigmodel-organization / bigmodel-project
 * 响应示例（个人版，按令牌计费）：
 * { "code": 200, "msg": "操作成功", "success": true, "data": {
 *   "level": "pro",
 *   "limits": [
 *     { "type": "TIME_LIMIT", "percentage": 7, "usage": 1000,
 *       "currentValue": 72, "remaining": 928 },
 *     { "type": "TOKENS_LIMIT", "percentage": 44, "nextResetTime": ... },  // 5h 窗口
 *     { "type": "TOKENS_LIMIT", "percentage": 53, "nextResetTime": ... }   // 每周窗口
 *   ] } }
 * 团队套餐（region=team）返回的是积分制条目，没有 TOKENS_LIMIT，但窗口语义相同：
 * { "type": "CREDIT_LIMIT", "unit": 3, "number": 5, "usage": 35000, ... }   // 5 小时窗口
 * { "type": "CREDIT_LIMIT", "unit": 6, "number": 1, "usage": 155000, ... }  // 每周窗口
 * number×unit 编码窗口时长（3=小时、6=周，由两条额度的重置间隔反推）；
 * 窗口尚未开始时接口不给 nextResetTime，因此标签只能由 unit/number 判定，不能依赖时间戳。
 * 主数字显示剩余额度，进度条仍用接口给的 percentage。
 */
export const adapter: Adapter = async (config) => {
  const key = config.apiKey?.trim()
  const region = config.region ?? "cn"
  const base = BASE[region] ?? BASE.cn
  if (!key) throw new Error("缺少 API Key，请在编辑中填写")

  // 团队版：?type=2 + 组织/项目两个请求头（参考 cc-switch v3.17.0 团队模板）
  let url = `${base}/api/monitor/usage/quota/limit`
  const extraHeaders: Record<string, string> = {}
  if (region === "team") {
    const teamId = config.teamId?.trim()
    const projectId = config.projectId?.trim()
    if (!teamId || !projectId) {
      throw new Error("团队版需要同时填写团队 ID 与项目 ID")
    }
    url += "?type=2"
    extraHeaders["bigmodel-organization"] = teamId
    extraHeaders["bigmodel-project"] = projectId
  }

  const data = (await authGetJson(url, key, {
    raw: true,
    headers: extraHeaders,
  })) as {
    code?: number
    success?: boolean
    msg?: string
    data?: {
      level?: string
      limits?: {
        type: string
        /** CREDIT_LIMIT 的时长编码：3=小时、6=周 */
        unit?: number
        number?: number
        percentage?: number
        nextResetTime?: number
        usage?: number
        currentValue?: number
        remaining?: number
      }[]
    }
  }
  if (data.success !== true || data.code !== 200 || !data.data) {
    throw new Error(`接口异常：${data.msg ?? JSON.stringify(data).slice(0, 120)}`)
  }
  const d = data.data

  type LimitItem = NonNullable<NonNullable<typeof d.limits>[number]>
  const all: LimitItem[] = d.limits ?? []

  // TOKENS_LIMIT 按重置时间升序 → 5 小时窗口、每周窗口
  const tokens = all
    .filter((l) => l.type === "TOKENS_LIMIT")
    .sort((a, b) => (a.nextResetTime ?? 0) - (b.nextResetTime ?? 0))
  const mkWindow = (l: LimitItem, label: string): QuotaWindow => ({
    id: `${l.type}-${label}`,
    label,
    usedPercent: Math.round(l.percentage ?? 0),
    resetIn: l.nextResetTime ? formatResetIn(l.nextResetTime) : undefined,
    detail:
      l.remaining !== undefined && l.number !== undefined
        ? `${l.remaining}/${l.number}`
        : l.usage !== undefined && l.currentValue !== undefined
          ? `${l.currentValue}/${l.usage}`
          : undefined,
  })

  /**
   * 积分制条目（团队套餐）：没有窗口概念，主数字显示剩余额度，进度条用接口百分比；
   * 接口未给百分比时按 (usage - remaining) / usage 折算。
   */
  const mkCreditWindow = (l: LimitItem, label: string, index: number): QuotaWindow => {
    const remain = l.remaining
    const total = l.usage
    const percent =
      typeof l.percentage === "number"
        ? Math.round(l.percentage)
        : remain !== undefined && total
          ? Math.round(((total - remain) / total) * 100)
          : 0
    return {
      id: `credit-${index}`,
      label,
      usedPercent: Math.min(100, Math.max(0, percent)),
      resetIn: l.nextResetTime ? formatResetIn(l.nextResetTime) : undefined,
      value: remain !== undefined ? `${Math.round(remain)}` : undefined,
      detail: total !== undefined ? `共 ${Math.round(total)}` : undefined,
    }
  }

  /**
   * CREDIT_LIMIT 的窗口名：number×unit 编码窗口时长（3=小时、6=周）。
   * 编码未公开，映射来自实测：unit=3/number=5 的条目约 5 小时后重置，
   * unit=6/number=1 的条目约 7 天后重置。未知编码退化为「周期额度 / 总额度」。
   */
  const creditLabel = (l: LimitItem): string => {
    const n = l.number
    if (n && l.unit === 3) return `${n} 小时额度`
    if (n === 1 && l.unit === 6) return "每周额度"
    if (n && l.unit === 6) return `${n} 周额度`
    return l.nextResetTime ? "周期额度" : "总额度"
  }

  const windows: QuotaWindow[] = []
  if (tokens[0]) windows.push(mkWindow(tokens[0], "5 小时限额"))
  if (tokens[1]) windows.push(mkWindow(tokens[1], "每周限额"))

  // 团队套餐等积分制：没有令牌窗口时，按 number×unit 还原 5 小时 / 每周窗口
  if (!windows.length) {
    const credits = all.filter((l) => l.type === "CREDIT_LIMIT")
    const duplicates = new Map<string, number>()
    for (const l of credits) {
      const key = creditLabel(l)
      duplicates.set(key, (duplicates.get(key) ?? 0) + 1)
    }
    const seq = new Map<string, number>()
    credits.forEach((l, i) => {
      const key = creditLabel(l)
      const n = (seq.get(key) ?? 0) + 1
      seq.set(key, n)
      windows.push(mkCreditWindow(l, (duplicates.get(key) ?? 0) > 1 ? `${key} ${n}` : key, i))
    })
  }

  // 兜底：既无令牌窗口也无积分条目时，用 TIME_LIMIT 作为 5 小时窗口
  if (!windows.length) {
    const tl = all.find((l) => l.type === "TIME_LIMIT")
    if (tl) windows.push(mkWindow(tl, "5 小时窗口"))
  }

  if (!windows.length) {
    // 注意：limits 可能存在却全是未知类型，报错要能区分这两种情况
    const types = Array.from(new Set(all.map((l) => l.type))).join(" / ")
    throw new Error(
      all.length
        ? `未识别的额度类型：${types}`
        : `响应缺少 limits：${JSON.stringify(d).slice(0, 120)}`
    )
  }

  return {
    windows,
    status: statusFromWindows(windows),
    plan: d.level ? `Coding ${d.level}` : undefined,
  }
}
