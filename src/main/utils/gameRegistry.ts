import * as fs from 'fs-extra'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  defaultInstallations,
  visibleGameIds,
  allGameIds,
  checkedCustomGames,
  customGame,
  registerGames,
  gameDefinition,
  GameRegistryData,
} from '../../shared/games'
import { replaceFiles, withDataLock } from './fileTransaction'

/** games.json is authoritative after import; gconfig.ini is a Nightreign compatibility mirror. */
export class GameRegistry {
  readonly file: string
  constructor(
    root: string,
    private legacy: string
  ) {
    this.file = path.join(root, 'games.json')
  }

  private async load(): Promise<GameRegistryData> {
    let raw: string
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error
      let legacyPath: string | null = null
      try {
        legacyPath = (await fs.readFile(this.legacy, 'utf8')).trim().replace(/^"|"$/g, '') || null
      } catch (error: any) {
        if (error.code !== 'ENOENT') throw error
      }
      registerGames()
      const data: GameRegistryData = {
        version: 1,
        activeGameId:
          legacyPath || (await fs.pathExists(path.join(path.dirname(this.file), 'me3p', 'config.toml')))
            ? 'nightreign'
            : 'elden-ring',
        installations: { ...defaultInstallations(), nightreign: { executablePath: legacyPath } },
      }
      await replaceFiles([{ file: this.file, data: JSON.stringify(data, null, 2) + '\n' }])
      return data
    }
    const data = JSON.parse(raw)
    if (data?.version !== 1) throw new Error('Unsupported games.json version; original file preserved')
    registerGames(data.customGames)
    if (data.customGames) data.customGames = checkedCustomGames(data.customGames)
    gameDefinition(data.activeGameId)
    if (data.visibleGames !== undefined) visibleGameIds(data.visibleGames, data.activeGameId)
    if (data.installations && !Array.isArray(data.installations) && typeof data.installations === 'object') {
      for (const id of ['sekiro', 'ds3', 'armoredcore6']) {
        if (!(id in data.installations)) data.installations[id] = { executablePath: null }
      }
    }
    for (const id of allGameIds) {
      const installation = data.installations?.[id]
      if (
        !installation ||
        !(installation.executablePath === null || typeof installation.executablePath === 'string')
      ) {
        throw new Error('Invalid games.json installation; original file preserved')
      }
    }
    return data
  }
  read(): Promise<GameRegistryData> {
    return withDataLock(() => this.load())
  }
  select(id: unknown, beforeChange: () => void = () => {}): Promise<GameRegistryData> {
    return withDataLock(async () => {
      beforeChange()
      const data = await this.load()
      const game = gameDefinition(id)
      if (data.visibleGames && !data.visibleGames.includes(game.id)) throw new Error('Game is hidden')
      data.activeGameId = game.id
      await replaceFiles([{ file: this.file, data: JSON.stringify(data, null, 2) + '\n' }])
      return data
    })
  }
  arrange(ids: unknown): Promise<GameRegistryData> {
    return withDataLock(async () => {
      const data = await this.load()
      data.visibleGames = visibleGameIds(ids, data.activeGameId)
      await replaceFiles([{ file: this.file, data: JSON.stringify(data, null, 2) + '\n' }])
      return data
    })
  }
  editCatalog(action: unknown, value: unknown): Promise<GameRegistryData> {
    return withDataLock(async () => {
      const data = await this.load()
      const visible = data.visibleGames || [...allGameIds]
      if (action === 'add') {
        const entry = customGame(value, 'custom-' + randomUUID())
        data.customGames = checkedCustomGames([...(data.customGames || []), entry])
        data.installations[entry.id] = { executablePath: null }
        data.visibleGames = [...visible, entry.id]
      } else if (action === 'remove') {
        const game = gameDefinition(value)
        if (game.id === data.activeGameId) throw Error('Switch to another game first / 请先切换游戏')
        data.visibleGames = visible.filter((id) => id !== game.id)
        if (game.baseGame) {
          data.customGames = data.customGames!.filter((record) => record.id !== game.id)
          delete data.installations[game.id]
        }
      } else if (action === 'restore') {
        data.visibleGames = [...allGameIds]
      } else throw Error('Unknown catalog operation')
      await replaceFiles([{ file: this.file, data: JSON.stringify(data, null, 2) + '\n' }])
      registerGames(data.customGames)
      return data
    })
  }
  async savePath(id: unknown, value: unknown): Promise<GameRegistryData> {
    return withDataLock(async () => {
      const data = await this.load()
      const game = gameDefinition(id)
      let executablePath: string | null = null
      if (value !== null) {
        if (
          typeof value !== 'string' ||
          !path.isAbsolute(value.trim()) ||
          path.basename(value.trim()).toLowerCase() !== game.executable
        )
          throw new Error('Select an absolute path to ' + game.executable)
        executablePath = value.trim()
        if (!(await fs.stat(executablePath)).isFile()) throw new Error('Select a file: ' + game.executable)
      }
      data.installations[game.id] = { executablePath }
      const changes = [{ file: this.file, data: JSON.stringify(data, null, 2) + '\n' }]
      if (game.id === 'nightreign')
        changes.push({ file: this.legacy, data: executablePath ? '"' + executablePath + '"\n' : '' })
      await replaceFiles(changes)
      return data
    })
  }
}
