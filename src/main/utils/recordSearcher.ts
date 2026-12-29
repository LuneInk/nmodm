/**
 * recordSearcher.ts
 * 战绩查询（对应 Python PlayerSearchWorker）
 * - 用户名搜索: nightreigngg.com/api/searchUser
 * - SteamID 查询: nightreigngg.onrender.com/api/getRunHistory
 */
import { getHttpsJson as httpsGet } from './boundedHttps'

export interface PlayerData {
  steamID: string
  username: string
  totalGames: number
  totalWins: number
  timePlayed: number
}

export interface SearchResult {
  success: boolean
  player?: PlayerData
  error?: string
}

/**
 * 通过用户名搜索 Steam ID
 */
async function searchByUsername(username: string): Promise<string | null> {
  const url = `https://www.nightreigngg.com/api/searchUser?name=${encodeURIComponent(username)}`
  const results = await httpsGet(url, 10000)
  if (!results || results.length === 0) return null
  const steamId = results[0]?.steamID
  if (typeof steamId !== 'string' || !/^\d{17}$/.test(steamId)) throw new Error('查询服务返回了无效的 Steam ID')
  return steamId
}

/**
 * 通过 Steam ID 获取游戏历史
 */
async function searchBySteamId(steamId: string): Promise<PlayerData> {
  const url = `https://nightreigngg.onrender.com/api/getRunHistory?steamID=${encodeURIComponent(steamId)}`
  const runHistory = await httpsGet(url, 15000)
  if (!runHistory || runHistory.length === 0) {
    throw new Error('未找到该玩家的游戏数据')
  }

  // 计算统计
  const totalGames = runHistory.length
  const totalWins = runHistory.filter((g: any) => g.win === true).length

  // 获取用户名
  let username = 'Unknown'
  const players = runHistory[0]?.players || []
  for (const player of players) {
    if (player?.name) { username = player.name; break }
  }

  return {
    steamID: steamId,
    username,
    totalGames,
    totalWins,
    timePlayed: 0,
  }
}

/**
 * 搜索玩家战绩
 * 对应 Python PlayerSearchWorker.run
 */
export async function searchPlayerRecord(query: string): Promise<SearchResult> {
  try {
    const trimmed = query.trim()
    if (!trimmed) {
      return { success: false, error: '请输入查询内容' }
    }

    // 17 位纯数字 = Steam ID
    let steamId: string
    if (/^\d{17}$/.test(trimmed)) {
      steamId = trimmed
    } else {
      const found = await searchByUsername(trimmed)
      if (!found) {
        return { success: false, error: '未找到该用户' }
      }
      steamId = found
    }

    const playerData = await searchBySteamId(steamId)
    return { success: true, player: playerData }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}
