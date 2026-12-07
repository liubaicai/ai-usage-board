import { ADAPTERS } from "@/vendors"
import { runWithProxy } from "@/lib/http"
import type {
  Account,
  Balance,
  ProviderStatus,
  QuotaWindow,
  VendorDef,
} from "@/lib/types"
import { formatTime } from "@/lib/types"

/**
 * 厂商适配器（服务端运行）：真实厂商 API 请求全部从这里发起，
 * 具体实现按厂商拆分在 src/vendors/<vendor>.ts 中，此处只做注册与调用。
 */
export interface FetchResult {
  balance?: Balance
  windows?: QuotaWindow[]
  status?: ProviderStatus
  note?: string
  /** 套餐等级（如 Coding Plan 的 lite/pro/max） */
  plan?: string
  /** 账号真实名称（如 Codex 授权解析出的邮箱 / 用户名），用于卡片区分多账号 */
  accountName?: string
  /** 订阅到期时间（格式化字符串，如 2026-09-08） */
  subscriptionExpiresAt?: string
  /**
   * 可选：本次请求后需要写回账号配置的字段（如 token 自动刷新后的新授权内容）。
   * 由调用方（usage.ts）合并进 store 的 account.config。
   */
  configUpdate?: Record<string, string>
}

export type Adapter = (config: Record<string, string>) => Promise<FetchResult>

export function hasAdapter(vendorId: string): boolean {
  return vendorId in ADAPTERS
}

/** 拉取真实用量并合并到账号；仅当厂商已注册适配器时使用。
 *  账号配置了 proxy 时，该账号的全部厂商请求自动走代理（AsyncLocalStorage 上下文注入）。 */
export async function fetchAccountUsage(
  account: Account,
  vendor: VendorDef
): Promise<{ account: Account; configUpdate?: Record<string, string> }> {
  const adapter = ADAPTERS[vendor.id]
  if (!adapter) throw new Error(`「${vendor.name}」尚未接入实时查询`)
  return runWithProxy(account.config.proxy?.trim() || undefined, async () => {
    const result = await adapter(account.config)
    const now = Date.now()
    /**
     * 本次拉取只要返回了额度数据（余额或窗口），就视为**完整快照**：
     * 适配器未返回的那一类必须清空，否则上一次失败留下的占位会与新数据同时显示
     * （如 OpenRouter 曾在管理密钥失效时写入「管理密钥无效」占位窗口，
     *   密钥恢复后余额已读到，占位窗口却仍留在卡片上）。
     * 适配器两者都没返回（仅状态/备注）时保留旧值，避免误清。
     */
    const hasQuotaData = result.balance !== undefined || result.windows !== undefined
    const next: Account = {
      ...account,
      plan: result.plan ?? account.plan,
      accountName: result.accountName ?? account.accountName,
      subscriptionExpiresAt:
        result.subscriptionExpiresAt ?? account.subscriptionExpiresAt,
      balance: hasQuotaData ? result.balance : account.balance,
      windows: hasQuotaData ? result.windows : account.windows,
      status: result.status ?? "ok",
      note: result.note,
      lastFetched: now,
      updatedAt: formatTime(now),
    }
    return { account: next, configUpdate: result.configUpdate }
  })
}
