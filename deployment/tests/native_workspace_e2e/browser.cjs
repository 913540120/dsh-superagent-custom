// Browser-side integration test for the isolated DSH pair created by run.py.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const puppeteer = require(path.join(process.argv[2], 'puppeteer'))
async function main() {
  const primary = 'http://127.0.0.1:3082'
  const prefix = '/orchestrator/native/22/'
  const launch = fs.readFileSync(0, 'utf8').trim()
  assert.equal(new URL(launch).origin, primary)
  const browser = await puppeteer.launch({ executablePath: process.argv[3], headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=en-US'], defaultViewport: { width: 1380, height: 860 } })
  const page = await browser.newPage()
  page.setDefaultTimeout(40000)
  const clickNamed = async (selector, en, zh) => {
    const find = await page.waitForFunction((css, names) => [...document.querySelectorAll(css)].find(el =>
      el.getClientRects().length && names.some(word => [el.textContent.trim(), el.getAttribute('aria-label'), el.title].includes(word))),
    {}, selector, [en, zh])
    await find.asElement().click()
  }
  const urls = new Map()
  const debugging = await page.createCDPSession()
  await debugging.send('Network.enable')
  debugging.on('Network.webSocketCreated', ({ requestId, url }) => urls.set(requestId, { url: new URL(url), frames: 0 }))
  debugging.on('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
    if (urls.has(requestId)) urls.get(requestId).status = response.status
  })
  const failed = new Set()
  page.on('response', res => { if (res.status() >= 400) failed.add(res.status()+' '+new URL(res.url()).pathname) })
  page.on('requestfailed', req => { failed.add((req.failure()?.errorText || 'failed')+' '+new URL(req.url()).pathname) })
  page.on('pageerror', err => failed.add(err.name + ' ' + String(err.message).replace(/https?:\/\/\S+/g, '[url]').slice(0, 180)))
  debugging.on('Network.webSocketFrameError', ({requestId, errorMessage}) => {
    if (urls.has(requestId)) urls.get(requestId).error = errorMessage.slice(0, 160)
  })
  debugging.on('Network.webSocketClosed', ({ requestId }) => { if (urls.has(requestId)) urls.get(requestId).closed = true })
  debugging.on('Network.webSocketFrameSent', ({ requestId }) => {
    if (urls.has(requestId)) { const ws = urls.get(requestId); ws.sent = (ws.sent || 0) + 1 }
  })
  debugging.on('Network.webSocketFrameReceived', ({requestId}) => { if (urls.has(requestId)) ++urls.get(requestId).frames })
  try {
    await page.goto(launch)
    await clickNamed('button,[role=button]', 'Superagent', 'Superagent')
    await clickNamed('button,[role=tab]', 'Projects', '项目')
    await page.waitForSelector('.dt-project-row')
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.dt-project-row')].find(el => el.innerText.includes('data/satellite'))
      const view = [...row.querySelectorAll('button')].find(el => ['View project','查看项目'].includes(el.innerText.trim()))
      view.click()
    })
    await page.waitForFunction(() => [...document.querySelectorAll('.dt-workspace-group summary')].some(el => el.innerText.includes('satellite-workspace')))
    await page.evaluate(() => [...document.querySelectorAll('.dt-workspace-group summary')].find(el => el.innerText.includes('satellite-workspace')).click())
    await page.waitForSelector('.dt-workspace-session', { visible: true })
    if (process.argv.includes('--bootstrap-only')) { console.log('fixture verified in real DSH sidebar'); return }
    const unauth = await browser.createBrowserContext()
    try {
      const guest = await unauth.newPage()
      const url = primary + prefix + 'api'
      const response = await guest.goto(url)
      assert.ok([401,403].includes(response.status()), 'unauthenticated project API denied')
    } finally { await unauth.close() }
    await page.click('.dt-workspace-session')
    async function assertNative() {
      await page.waitForFunction(prefix => location.pathname === prefix &&
        [...document.querySelectorAll('strong,b')].some(el => el.textContent === 'satellite native result') &&
        [...document.querySelectorAll('code')].some(el => el.textContent === 'README.md') &&
        document.body.innerText.includes('Read the satellite workspace.'), {}, prefix)
      assert.equal(await page.$eval('body', el => el.innerText.includes('primary native result')), false)
      assert.ok([...urls.values()].some(socket => socket.url.pathname.startsWith(prefix) && socket.frames > 0),
        'satellite WebSocket received frames')
    }
    await assertNative()
    const nativeDocument = await page.evaluate(() => performance.timeOrigin)
    const editor = await page.waitForFunction(() => [...document.querySelectorAll('textarea,[contenteditable=true]')]
      .find(el => el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true'))
    await editor.asElement().type('Unsent fixture draft')
    assert.equal(await editor.evaluate(el => el.value ?? el.textContent), 'Unsent fixture draft')
    // Publish real Session events to the selected runtime. The browser receives them on its existing native connection.
    fs.writeFileSync(path.join(process.env.HOME, 'publish-followup'), 'ready')
    await page.waitForFunction(() => [...document.querySelectorAll('strong,b')].some(el => el.textContent === 'satellite live update'))
    assert.equal(await page.evaluate(() => performance.timeOrigin), nativeDocument)
    assert.equal(await editor.evaluate(el => el.value ?? el.textContent), 'Unsent fixture draft')
    await page.reload()
    await assertNative()
    await clickNamed('a', 'Back to project panel', '返回项目面板')
    await page.waitForFunction(() => location.pathname === '/' &&
      document.querySelector('.dt-workspace-repo')?.textContent === 'data/satellite')
    console.log('passed: native satellite session, scoped WebSocket, Markdown, editable draft, live same-session update, refresh, return to selected panel, unauthenticated API')
  } catch (error) {
    console.error('requests:', [...failed], 'websockets:', [...urls.values()].map(({url, ...rest}) => [url.pathname, rest]))
    console.error('browser state:', new URL(page.url()).pathname,
      await page.evaluate(() => document.body.innerText.slice(-2100)).catch(() => 'navigation'))
    throw error
  } finally { await browser.close() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
