// Static transport inventory; presence does not establish behavior parity.
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const root = path.resolve(__dirname, '../../..')
const parse = (file) => ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
const walk = (node, visitor) => { visitor(node); ts.forEachChild(node, child => walk(child, visitor)) }
const at = (source, node) => `${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`
const registrations = []
const main = parse('src/main/ipcHandlers.ts')
walk(main, node => {
  if (ts.isCallExpression(node) && ['ipcMain.handle', 'ipcMain.on'].includes(node.expression.getText(main)) && ts.isStringLiteral(node.arguments[0])) {
    registrations.push({ channel: node.arguments[0].text, handler: at(main, node) })
  }
})
const rendererUses = new Map()
const rendererFiles = ['src/renderer/src/App.tsx', ...fs.readdirSync(path.join(root, 'src/renderer/src/pages')).filter(f => f.endsWith('.tsx')).map(f => 'src/renderer/src/pages/' + f)]
for (const file of rendererFiles) {
  const source = parse(file)
  walk(source, node => {
    if (!ts.isPropertyAccessExpression(node) || node.expression.getText(source) !== 'window.electronAPI') return
    const name = node.name.text
    if (!rendererUses.has(name)) rendererUses.set(name, [])
    rendererUses.get(name).push(at(source, node))
  })
}
const preload = parse('src/preload/index.ts')
const apis = []
walk(preload, node => {
  if (!ts.isCallExpression(node) || node.expression.getText(preload) !== 'contextBridge.exposeInMainWorld') return
  for (const prop of node.arguments[1].properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const name = prop.name.getText(preload)
    const transports = []
    walk(prop.initializer, inner => {
      if (ts.isCallExpression(inner) && ['ipcRenderer.invoke', 'ipcRenderer.send', 'ipcRenderer.on'].includes(inner.expression.getText(preload)) && ts.isStringLiteral(inner.arguments[0])) {
        const kind = inner.expression.getText(preload).split('.')[1]
        const channel = inner.arguments[0].text
        transports.push({ kind, channel, handler: registrations.find(r => r.channel === channel)?.handler || null })
      }
    })
    apis.push({ name, preload: at(preload, prop), transports, renderer: rendererUses.get(name) || [] })
  }
})
const missingHandlers = apis.flatMap(api => api.transports.filter(t => t.kind !== 'on' && !t.handler).map(t => ({ api: api.name, channel: t.channel })))
const unexposedHandlers = registrations.filter(r => !apis.some(api => api.transports.some(t => t.channel === r.channel)))
console.log(JSON.stringify({ apiCount: apis.length, missingHandlers, unexposedHandlers, apis }, null, 2))
if (missingHandlers.length) process.exitCode = 1
