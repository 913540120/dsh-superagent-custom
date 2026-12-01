// Offline browser integration test against the two real DSH runtimes created by run.py.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const puppeteer = require(path.join(process.argv[2], 'puppeteer'))

async function main() {
  const primary = 'http://127.0.0.1:3082'
  const launch = fs.readFileSync(0, 'utf8').trim()
  assert.equal(new URL(launch).origin, primary)
  const seeds = Object.fromEntries(['primary', 'satellite'].map(label => [label,
    JSON.parse(fs.readFileSync(path.join(process.env.HOME, label + '-seed.json'), 'utf8'))]))
  assert.equal(seeds.primary.sessionId, seeds.satellite.sessionId, 'fixture deliberately uses the same raw session ID in two stores')
  const browser = await puppeteer.launch({ executablePath: process.argv[3], headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=en-US'], defaultViewport: { width: 1380, height: 860 } })
  const page = await browser.newPage()
  page.setDefaultTimeout(40000)
  const clickNamed = async (target, selector, en, zh) => {
    const found = await target.waitForFunction((css, names) => [...document.querySelectorAll(css)].find(el =>
      el.getClientRects().length && names.some(word => [el.textContent.trim(), el.getAttribute('aria-label'), el.title].includes(word))),
    {}, selector, [en, zh])
    await found.asElement().click()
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
  debugging.on('Network.webSocketFrameReceived', ({requestId}) => { if (urls.has(requestId)) ++urls.get(requestId).frames })
  const ui = { primary: { id: '11', label: 'primary' }, satellite: { id: '22', label: 'satellite' } }
  const frames = new Map()

  async function chooseProject(project) {
    await page.waitForSelector('select.dt-project-picker', { visible: true })
    await page.select('select.dt-project-picker', project.id)
    await page.waitForFunction(() => document.querySelector('.dt-project-panel')?.hidden === true)
    await page.waitForFunction(repository => document.querySelector('.dt-workspace-repo')?.textContent === repository,
      {}, 'data/' + project.label)
  }
  async function selectedWorkspace(project) {
    await page.waitForFunction(label => [...document.querySelectorAll('.dt-workspace-group summary')]
      .some(el => el.innerText.includes(label + '-workspace')), {}, project.label)
    // Selecting a project must enter its native conversation. Never click a workspace or Worker row here:
    // doing so would accidentally mask the exact two-step regression this test is meant to catch.
    const element = await page.waitForSelector('iframe[data-project-id="' + project.id + '"]', { visible: true })
    const frame = await element.contentFrame()
    assert.ok(frame, 'native conversation has its own document')
    frames.set(project.id, frame)
    return frame
  }
  async function assertNative(frame, project) {
    await frame.waitForFunction(label => [...document.querySelectorAll('strong,b')]
      .some(el => el.textContent === label + ' native result') &&
      [...document.querySelectorAll('code')].some(el => el.textContent === 'README.md') &&
      document.body.innerText.includes('Read the ' + label + ' workspace.'), {}, project.label)
    const other = project.label === 'primary' ? 'satellite' : 'primary'
    assert.equal(await frame.$eval('body', (el, text) => el.innerText.includes(text), other + ' native result'), false,
      'other project history is absent')
    const child = new URL(frame.url())
    assert.equal(child.searchParams.get('superagent-embed'), project.id)
    assert.equal(child.pathname, '/orchestrator/native/' + project.id + '/')
    assert.equal(new URLSearchParams(child.hash.slice(1)).get('session'), seeds[project.label].sessionId)
    assert.equal(await page.evaluate(() => location.pathname), '/', 'outer page stays on the management origin')
    await frame.waitForFunction(() => {
      const sidebar = document.querySelector('[data-superagent-native-sidebar]')
      return sidebar && getComputedStyle(sidebar).visibility === 'hidden'
    })
    await page.waitForFunction(id => !document.querySelector(`iframe[data-project-id="${id}"]`)
      ?.closest('section')?.querySelector('.dt-native-loading'), {}, project.id)
  }
  async function editor(frame) {
    const found = await frame.waitForFunction(() => [...document.querySelectorAll('textarea,[contenteditable=true]')]
      .find(el => el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true'))
    return found.asElement()
  }
  const draft = async frame => (await editor(frame)).evaluate(el => el.value ?? el.textContent)
  const documentId = frame => frame.evaluate(() => performance.timeOrigin)
  const persistedDraft = async (id, value) => page.waitForFunction((projectId, text) => Object.keys(localStorage)
    .some(key => key.startsWith('dsh.superagent.project.' + projectId + '.dsh.conversation') &&
      localStorage.getItem(key)?.includes(text)), {}, id, value)
  async function rememberScroll(frame, label) {
    return frame.evaluate(async projectLabel => {
      const marker = [...document.querySelectorAll('strong,b')].find(el => el.textContent === projectLabel + ' native result')
      let scroller = marker?.parentElement
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(scroller).overflowY)))
        scroller = scroller.parentElement
      if (!scroller) throw new Error('Native conversation is not scrollable')
      window.__workspaceScrollNode = scroller
      scroller.scrollTop = projectLabel === 'primary' ? 120 : 240
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return scroller.scrollTop
    }, label)
  }
  async function assertScroll(frame, expected) {
    const actual = await frame.evaluate(() => window.__workspaceScrollNode?.scrollTop)
    assert.ok(expected > 0 && Math.abs(actual - expected) < 2,
      'returning to a cached project retains the native conversation scroll position')
  }

  try {
    await page.goto(launch)
    await clickNamed(page, 'button,[role=button]', 'Superagent', 'Superagent')
    await page.evaluate(() => {
      window.__workspaceRowClicks = 0
      document.addEventListener('click', event => {
        if (event.target.closest?.('.dt-workspace-session')) ++window.__workspaceRowClicks
      }, true)
    })
    const outerDocument = await documentId(page)
    await chooseProject(ui.satellite)
    if (process.argv.includes('--bootstrap-only')) {
      await page.waitForSelector('.dt-workspace-group')
      console.log('fixture verified in real DSH project selector and sidebar')
      return
    }
    const unauth = await browser.createBrowserContext()
    try {
      const guest = await unauth.newPage()
      const response = await guest.goto(primary + '/orchestrator/native/22/api')
      assert.ok([401,403].includes(response.status()), 'unauthenticated project API denied')
    } finally { await unauth.close() }

    const satellite = await selectedWorkspace(ui.satellite)
    await assertNative(satellite, ui.satellite)
    const satelliteDocument = await documentId(satellite)
    await (await editor(satellite)).type('Unsent satellite draft')
    assert.equal(await draft(satellite), 'Unsent satellite draft')
    await persistedDraft('22', 'Unsent satellite draft')

    await chooseProject(ui.primary)
    const primaryFrame = await selectedWorkspace(ui.primary)
    await assertNative(primaryFrame, ui.primary)
    const primaryDocument = await documentId(primaryFrame)
    assert.equal(await draft(primaryFrame), '', 'satellite draft does not appear in primary even with matching raw session IDs')
    await (await editor(primaryFrame)).type('Unsent primary draft')
    assert.equal(await draft(primaryFrame), 'Unsent primary draft')
    await persistedDraft('11', 'Unsent primary draft')
    await persistedDraft('22', 'Unsent satellite draft')
    assert.equal(await documentId(page), outerDocument, 'project change never reloads outer document')
    assert.equal(await page.$$eval('iframe[data-project-id]', elements => elements.length), 2, 'only two recent native views are mounted')

    // The hidden satellite keeps its own stream; both runtimes publish to their original Sessions.
    for (const label of ['satellite', 'primary']) fs.writeFileSync(path.join(process.env.HOME, 'publish-followup-' + label), 'ready')
    for (const project of [ui.satellite, ui.primary]) {
      const frame = frames.get(project.id)
      await frame.waitForFunction(label => [...document.querySelectorAll('strong,b')]
        .some(el => el.textContent === label + ' live update'), {}, project.label)
      const receiptFile = path.join(process.env.HOME, 'followup-' + project.label + '.json')
      for (let n = 0; n < 100 && !fs.existsSync(receiptFile); n++) await new Promise(resolve => setTimeout(resolve, 50))
      const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'))
      assert.equal(receipt.sessionId, seeds[project.label].sessionId, 'follow-up stays in original session')
      assert.equal(receipt.pid, seeds[project.label].pid, 'UI switching never restarts a runtime')
      assert.equal(receipt.turn, 2)
    }

    const scrollPositions = new Map()
    for (const project of [ui.primary, ui.satellite]) {
      await chooseProject(project)
      const frame = await selectedWorkspace(project)
      await assertNative(frame, project)
      scrollPositions.set(project.id, await rememberScroll(frame, project.label))
    }

    for (let cycle = 0; cycle < 2; cycle++) {
      for (const [project, expectedDocument, expectedDraft] of [
        [ui.satellite, satelliteDocument, 'Unsent satellite draft'],
        [ui.primary, primaryDocument, 'Unsent primary draft'],
      ]) {
        await chooseProject(project)
        const frame = await selectedWorkspace(project)
        await assertNative(frame, project)
        assert.equal(await documentId(frame), expectedDocument, 'returning to a cached project retains native document')
        assert.equal(await draft(frame), expectedDraft, 'each unsent draft survives switching independently')
        await assertScroll(frame, scrollPositions.get(project.id))
        assert.equal(await documentId(page), outerDocument)
      }
    }

    await page.click('.dt-conversation-back')
    await page.waitForFunction(() => [...document.querySelectorAll('iframe[data-project-id]')]
      .every(el => !el.getClientRects().length))
    assert.equal(await documentId(page), outerDocument, 'returning to panel never reloads outer document')
    await chooseProject(ui.satellite)
    await chooseProject(ui.primary)
    const returned = await selectedWorkspace(ui.primary)
    assert.equal(await documentId(returned), primaryDocument, 'returning from panel reuses original conversation')
    assert.equal(await draft(returned), 'Unsent primary draft')
    await assertScroll(returned, scrollPositions.get(ui.primary.id))
    assert.equal(await page.evaluate(() => window.__workspaceRowClicks), 0,
      'cold, warm and panel-return project selections require no workspace or Worker click')

    // A full browser refresh has no in-memory frames. The remembered project and verified Worker must reopen automatically.
    await page.reload()
    await clickNamed(page, 'button,[role=button]', 'Superagent', 'Superagent')
    await page.waitForFunction(() => document.querySelector('select.dt-project-picker')?.value === '11' &&
      document.querySelector('.dt-project-panel')?.hidden === true)
    const restoredPrimary = await selectedWorkspace(ui.primary)
    await assertNative(restoredPrimary, ui.primary)
    assert.equal(await draft(restoredPrimary), 'Unsent primary draft', 'refresh restores the remembered native draft')
    await chooseProject(ui.satellite)
    const restoredSatellite = await selectedWorkspace(ui.satellite)
    await assertNative(restoredSatellite, ui.satellite)
    assert.equal(await draft(restoredSatellite), 'Unsent satellite draft', 'another project restores its independent saved target after refresh')

    // Existing bookmarked standalone native links remain valid after the embedded route is introduced.
    const standalone = await browser.newPage()
    standalone.setDefaultTimeout(40000)
    const ticketId = seeds.satellite.sessionId.slice('worker-'.length)
    await standalone.goto(primary + '/orchestrator/native/22/#' + new URLSearchParams({
      'superagent-worker': ticketId, session: seeds.satellite.sessionId,
    }))
    await standalone.waitForFunction(() => [...document.querySelectorAll('strong,b')]
      .some(el => el.textContent === 'satellite native result'))
    await standalone.reload()
    await standalone.waitForFunction(() => [...document.querySelectorAll('strong,b')]
      .some(el => el.textContent === 'satellite live update'))
    await clickNamed(standalone, 'a', 'Back to project panel', '返回项目面板')
    await standalone.waitForFunction(() => location.pathname === '/' &&
      document.querySelector('.dt-workspace-repo')?.textContent === 'data/satellite')
    await standalone.close()

    const socketPaths = [...urls.values()].filter(socket => socket.status === 101 && socket.frames > 0).map(socket => socket.url.pathname)
    assert.ok(socketPaths.some(value => value === '/orchestrator/native/11/api/remote.mux'), 'primary embedded WebSocket receives events')
    assert.ok(socketPaths.some(value => value === '/orchestrator/native/22/api/remote.mux'), 'satellite embedded WebSocket receives events')
    console.log('passed: single-action primary/satellite selection with zero workspace clicks; original Worker IDs and native Markdown; matching-ID draft isolation; scroll retention; hidden live updates; unchanged documents and runtime PIDs; panel return and refresh restore; standalone refresh; anonymous access denied')
  } catch (error) {
    console.error('requests:', [...failed], 'websockets:', [...urls.values()].map(({url, ...rest}) => [url.pathname, rest]))
    console.error('browser state:', new URL(page.url()).pathname,
      await page.evaluate(() => document.body.innerText.slice(-2100)).catch(() => 'navigation'))
    for (const [id, frame] of frames) console.error('frame', id,
      await frame.evaluate(() => document.body.innerText.slice(-1800)).catch(() => 'detached'))
    throw error
  } finally { await browser.close() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
