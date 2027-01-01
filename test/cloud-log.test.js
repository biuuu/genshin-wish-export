const assert = require('assert').strict
const fs = require('fs')
const fsp = fs.promises
const os = require('os')
const path = require('path')
const vm = require('vm')

const source = fs.readFileSync(path.join(__dirname, '../src/main/getData.js'), 'utf8')
const url = key => 'https://webstatic.mihoyo.com/hk4e/event/gacha/index.html?auth_appid=webview_gacha&authkey=' + key + '&game_biz=hk4e_cn&lang=zh-cn'
const nativeLine = value => '[INFO] InvokeWebView, the func name is:load "' + value + '"\n'

async function runCase (name, logs, verify, options = {}) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gwe-cloud-test-'))
  const logDir = path.join(home, 'AppData/Local/miHoYo/GenshinImpactCloudGame/config/logs')
  const handlers = {}
  const messages = []
  const requests = []
  const config = { logType: options.logType ?? 3, current: 0, urls: new Map(), save: async () => {} }
  let copied
  let saved
  const mockFs = { ...fsp, constants: fs.constants, ensureDir: dir => fsp.mkdir(dir, { recursive: true }) }
  const modules = {
    'fs-extra': mockFs,
    electron: {
      app: { getLocale: () => 'zh-CN', getPath: () => home },
      ipcMain: { handle: (name, handler) => { handlers[name] = handler } },
      clipboard: { writeText: value => { copied = value } }
    },
    './utils': {
      readdir: fsp.readdir,
      userDataPath: path.join(home, 'userData'),
      sendMsg: value => messages.push(value),
      request: async value => {
        const requested = new URL(value)
        requests.push(requested)
        const list = requested.pathname.endsWith('/getGachaLog') &&
          requested.searchParams.get('page') === '1' ? [{
            uid: '123456789', id: '1', time: '2026-12-31 00:00:00',
            name: 'Test item', item_type: 'Test', rank_type: '3', gacha_type: '301'
          }] : []
        return { retcode: 0, data: { list } }
      },
      sleep: async () => {},
      saveJSON: async (name, data) => { saved = { name, data } },
      getCacheText: async () => [options.desktopUrl, 'C:/game/Cache_Data/data_2']
    },
    './config': config,
    './gachaTypeMap': { getItemTypeNameMap: () => new Map([['301', 'Test']]) },
    './i18n': {
      log: {
        file: { notFound: 'file missing', readFailed: 'file read failed' },
        url: { notFound: 'URL missing', notFound2: 'URL not found', lackAuth: 'auth missing' },
        fetch: { current: 'fetch', interval: 'interval' }
      },
      parse: value => value
    },
    './module/system-proxy': {},
    './module/node-mitmproxy': {}
  }
  try {
    await fsp.mkdir(logDir, { recursive: true })
    for (const [file, contents] of Object.entries(logs)) {
      if (contents === null) await fsp.mkdir(path.join(logDir, file))
      else await fsp.writeFile(path.join(logDir, file), contents)
    }
    if (options.desktopUrl) {
      const file = path.join(home, 'AppData/LocalLow/miHoYo/原神/output_log.txt')
      await fsp.mkdir(path.dirname(file), { recursive: true })
      await fsp.writeFile(file, 'C:/Game/YuanShen_Data')
    }
    vm.runInNewContext(source, {
      require: name => Object.hasOwn(modules, name) ? modules[name] : require(name),
      process: { env: {} }, console: { log () {}, error () {} }, exports: {}
    }, { filename: 'getData.js' })
    await verify({
      handlers, requests, messages, getCopied: () => copied, getSaved: () => saved
    })
    console.log('PASS ' + name)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
}

const verifyCopy = expected => async ({ handlers, requests, getCopied }) => {
  assert.equal(await handlers.COPY_URL(), true)
  assert.equal(getCopied(), expected)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].pathname, '/gacha_info/api/getConfigList')
  assert.equal(requests[0].searchParams.get('authkey'), new URL(expected).searchParams.get('authkey'))
}

async function main () {
  const old = url('legacy-test')
  const modern = url('native-test') + '&from_cloud=1'
  await runCase('new log exists without legacy log', {
    'NativeSDK.log': nativeLine(modern)
  }, verifyCopy(modern))
  await runCase('native URL wins and latest matching entry selected', {
    'NativeSDK.log': nativeLine(url('earlier-test')) + nativeLine(modern) +
      nativeLine('https://example.invalid/?auth_appid=other&authkey=ignore&game_biz=hk4e_cn'),
    'MiHoYoSDK.log': old
  }, verifyCopy(modern))
  await runCase('legacy-only client', { 'MiHoYoSDK.log': old }, verifyCopy(old))
  await runCase('empty native log falls back to legacy', {
    'NativeSDK.log': '[INFO] no wish URL', 'MiHoYoSDK.log': old
  }, verifyCopy(old))
  await runCase('unreadable native path falls back to legacy', {
    'NativeSDK.log': null, 'MiHoYoSDK.log': old
  }, verifyCopy(old))
  const reordered = 'https://webstatic.mihoyo.com/gacha?game_biz=hk4e_cn&from_cloud=1&authkey=fake%2Btest%3D&auth_appid=webview_gacha&lang=zh-cn#/log'
  await runCase('query order and cloud flag preserved', {
    'NativeSDK.log': nativeLine(reordered)
  }, async ctx => {
    await verifyCopy(reordered)(ctx)
    assert.equal(ctx.requests[0].searchParams.get('from_cloud'), '1')
  })
  await runCase('no matching URL: no invalid URL exception or API request', {
    'NativeSDK.log': nativeLine('https://webstatic.mihoyo.com/?auth_appid=webview_gacha&game_biz=hk4e_cn')
  }, async ({ handlers, requests, messages }) => {
    assert.equal(await handlers.COPY_URL(), false)
    assert.equal(await handlers.FETCH_DATA(null), false)
    assert.equal(requests.length, 0)
    assert.ok(messages.includes('URL missing'))
  })
  await runCase('no logs: no API request', {}, async ({ handlers, requests, messages }) => {
    assert.equal(await handlers.COPY_URL(), false)
    assert.equal(requests.length, 0)
    assert.ok(messages.includes('file missing'))
  })
  await runCase('desktop path and ordering unchanged', { 'NativeSDK.log': nativeLine(modern) },
    verifyCopy(old.split('&lang=')[0]), { desktopUrl: old, logType: 1 })
  await runCase('update data IPC uses native URL and saves mocked history', {
    'NativeSDK.log': nativeLine(modern)
  }, async ({ handlers, requests, getSaved }) => {
    const result = await handlers.FETCH_DATA(null)
    assert.equal(result.current, '123456789')
    assert.equal(getSaved().name, 'gacha-list-123456789.json')
    assert.ok(requests.some(req => req.pathname.endsWith('/getGachaLog')))
    assert.ok(requests.every(req => req.searchParams.get('from_cloud') === '1'))
  })
}
main().catch(error => { console.error(error); process.exitCode = 1 })
