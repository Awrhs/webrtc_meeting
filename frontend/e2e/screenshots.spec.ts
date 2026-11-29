import { mkdirSync, writeFileSync } from 'node:fs'
import { test, expect, type Browser, type Page, type TestInfo } from '@playwright/test'

// 手机竖屏下会议页不能出现"顶栏压住视频区"和"整页可滚动"：顶栏底边必须在第一个视频上边之上，
// 文档高度不超过视口（Layout 为 100dvh，内层面板各自滚动）
async function expectMobileMeetingLayoutSound(page: Page) {
  const metrics = await page.evaluate(() => {
    const header = document.querySelector('.meeting-header')?.getBoundingClientRect()
    const video = document.querySelector('.meeting-video-area')?.getBoundingClientRect()
    const panel = document.querySelector('.meeting-side-panel')?.getBoundingClientRect()
    const doc = document.scrollingElement!
    return {
      headerBottom: header?.bottom ?? -1,
      headerHeight: header?.height ?? -1,
      videoTop: video?.top ?? -1,
      videoHeight: video?.height ?? -1,
      panelBottom: panel?.bottom ?? -1,
      scrollHeight: doc.scrollHeight,
      innerHeight: window.innerHeight,
    }
  })
  expect(metrics.headerHeight, JSON.stringify(metrics)).toBeGreaterThan(0)
  expect(metrics.videoHeight, JSON.stringify(metrics)).toBeGreaterThan(120)
  expect(metrics.headerBottom, JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.videoTop + 1)
  expect(metrics.panelBottom, JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.innerHeight + 1)
  expect(metrics.scrollHeight, JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.innerHeight + 1)
}

// ===================== 产品截图（README 用） =====================
// 在真实后端栈上走一遍完整产品流程并截图：登录/注册页、房间列表、双人会议（假摄像头画面）、
// 端到端加密聊天、手机竖屏布局、个人中心。只在 E2E_SCREENSHOTS=1 时执行，仅 Chromium。
// CI：.github/workflows/screenshots.yml（手动触发），产物 product-screenshots 下载后放到 docs/screenshots/。

const OUT = 'screenshots'

interface Account {
  username: string
  email: string
  phone: string
  password: string
}

function makeAccount(prefix: string, suffix: string, phonePrefix: string): Account {
  return {
    username: `${prefix}${suffix}`,
    email: `${prefix}${suffix}@example.com`,
    phone: `${phonePrefix}${suffix}`,
    password: 'Password123',
  }
}

async function fillRegisterForm(page: Page, account: Account) {
  await page.goto('/register')
  await page.getByPlaceholder('请输入用户名').fill(account.username)
  await page.getByPlaceholder('请输入邮箱').fill(account.email)
  await page.getByPlaceholder('请输入手机号').fill(account.phone)
  await page.getByPlaceholder('请输入密码').fill(account.password)
}

async function registerAndLogin(page: Page, account: Account) {
  await fillRegisterForm(page, account)
  await page.getByRole('button', { name: '注册' }).click()
  await page.waitForURL(/\/login/, { timeout: 20000 })
  await page.getByPlaceholder('手机号/邮箱/用户名').fill(account.username)
  await page.getByPlaceholder('密码').fill(account.password)
  await page.getByRole('button', { name: '登录' }).click()
  await page.waitForURL(url => url.pathname === '/', { timeout: 20000 })
}

// 两个浏览器的 console 输出始终作为附件上传：媒体 E2EE / SFU 的问题只能从这里看
const consoleCaptures: { name: string; lines: string[] }[] = []

async function newUserPage(browser: Browser, name: string, viewport = { width: 1366, height: 820 }) {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const lines: string[] = []
  page.on('console', msg => lines.push(`${new Date().toISOString()} [${msg.type()}] ${msg.text()}`))
  page.on('pageerror', err => lines.push(`${new Date().toISOString()} [pageerror] ${err.message}`))
  consoleCaptures.push({ name, lines })
  return { context, page }
}

async function attachConsoleLogs(testInfo: TestInfo) {
  mkdirSync(OUT, { recursive: true })
  for (const capture of consoleCaptures) {
    const body = capture.lines.join('\n')
    // HTML 报告会剥掉内联附件内容，所以同时写成文件随截图产物一起上传
    writeFileSync(`${OUT}/${capture.name}-console.log`, body)
    await testInfo.attach(`${capture.name}-console.log`, { body, contentType: 'text/plain' })
  }
  consoleCaptures.length = 0
}

async function shot(page: Page, name: string) {
  // 等提示消息消失、页面回到顶部、再给一帧动画/视频渲染稳定
  await expect(page.locator('.ant-message-notice')).toHaveCount(0, { timeout: 15000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${OUT}/${name}.png` })
}

// 所有 <video> 都真正出画面（远端轨道要等关键帧到达，刚挂上流时是黑的）
async function waitVideosPlaying(page: Page) {
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('video')).every(v => v.videoWidth > 0 && v.currentTime > 0.5),
    undefined,
    { timeout: 40000 },
  )
}

test.describe('product screenshots (E2E_SCREENSHOTS=1 + backend stack)', () => {
  test.skip(!process.env.E2E_SCREENSHOTS, 'set E2E_SCREENSHOTS=1 to enable')
  test.skip(({ browserName }) => browserName !== 'chromium', 'fake media devices are only available in Chromium')

  test.afterEach(async ({}, testInfo) => {
    await attachConsoleLogs(testInfo)
  })

  test('walk through the product and capture screenshots', async ({ browser }) => {
    test.setTimeout(240_000)
    const suffix = String(Date.now()).slice(-6)
    const aliceAccount = makeAccount('xiaoming', suffix, '139')
    const bobAccount = makeAccount('xiaohong', suffix, '138')

    // 1) 登录页 / 注册页
    const alice = await newUserPage(browser, 'alice')
    await alice.page.goto('/login')
    await expect(alice.page.getByPlaceholder('手机号/邮箱/用户名')).toBeVisible()
    await shot(alice.page, '01-login')

    await fillRegisterForm(alice.page, aliceAccount)
    await shot(alice.page, '02-register')
    await alice.page.getByRole('button', { name: '注册' }).click()
    await alice.page.waitForURL(/\/login/, { timeout: 20000 })
    await alice.page.getByPlaceholder('手机号/邮箱/用户名').fill(aliceAccount.username)
    await alice.page.getByPlaceholder('密码').fill(aliceAccount.password)
    await alice.page.getByRole('button', { name: '登录' }).click()
    await alice.page.waitForURL(url => url.pathname === '/', { timeout: 20000 })

    // 2) 创建房间 → 进入会议；回到首页截房间列表
    await alice.page.getByRole('button', { name: '创建房间' }).click()
    await alice.page.getByPlaceholder('请输入房间名称').fill('周一产品例会')
    await shot(alice.page, '03-create-room')
    await alice.page.getByRole('button', { name: /^创\s?建$/ }).click()
    await alice.page.waitForURL(/\/meeting\/\d+/, { timeout: 20000 })
    const meetingUrl = alice.page.url()
    await expect(alice.page.getByTestId('media-status')).toHaveText('媒体已连接', { timeout: 40000 })

    await alice.page.goto('/')
    await expect(alice.page.getByText('周一产品例会').first()).toBeVisible({ timeout: 15000 })
    await shot(alice.page, '04-room-list')
    await alice.page.goto(meetingUrl)
    await expect(alice.page.getByTestId('media-status')).toHaveText('媒体已连接', { timeout: 40000 })

    // 3) 第二位成员加入，双方开摄像头（Chromium 假摄像头输出测试画面）
    const bob = await newUserPage(browser, 'bob')
    await registerAndLogin(bob.page, bobAccount)
    await bob.page.goto(meetingUrl)
    await expect(bob.page.getByTestId('media-status')).toHaveText('媒体已连接', { timeout: 40000 })
    await expect(alice.page.getByText(bobAccount.username).first()).toBeVisible({ timeout: 30000 })

    await alice.page.getByRole('button', { name: '开启摄像头' }).click()
    await bob.page.getByRole('button', { name: '开启摄像头' }).click()
    await expect(alice.page.locator('video')).toHaveCount(2, { timeout: 40000 })
    await expect(bob.page.locator('video')).toHaveCount(2, { timeout: 40000 })
    // 先截一张诊断图（无论视频是否出画面），再等待所有视频真正播放
    await alice.page.screenshot({ path: `${OUT}/debug-before-wait.png` })
    await waitVideosPlaying(alice.page)
    await waitVideosPlaying(bob.page)
    await shot(alice.page, '05-meeting-two-users')

    // 4) 端到端加密聊天
    await alice.page.getByRole('tab', { name: '聊天' }).click()
    await bob.page.getByRole('tab', { name: '聊天' }).click()
    const aliceInput = alice.page.getByPlaceholder('输入消息（端到端加密）')
    const bobInput = bob.page.getByPlaceholder('输入消息（端到端加密）')
    await expect(aliceInput).toBeEnabled({ timeout: 40000 })
    await expect(bobInput).toBeEnabled({ timeout: 40000 })

    const lines: [Page, string][] = [
      [alice.page, '大家好，今天先过一下上周的进度'],
      [bob.page, '收到，我这边的接口已经合并了'],
      [alice.page, '好的，待会共享屏幕一起看一下'],
    ]
    for (const [page, text] of lines) {
      const input = page.getByPlaceholder('输入消息（端到端加密）')
      await input.fill(text)
      await input.press('Enter')
      await expect(alice.page.getByText(text)).toBeVisible({ timeout: 30000 })
      await expect(bob.page.getByText(text)).toBeVisible({ timeout: 30000 })
    }
    await shot(alice.page, '06-e2ee-chat')

    // 5) 手机竖屏布局（PWA）
    await bob.page.setViewportSize({ width: 390, height: 844 })
    await bob.page.waitForTimeout(1000)
    await expectMobileMeetingLayoutSound(bob.page)
    await shot(bob.page, '07-mobile-meeting')

    // 6) 个人中心（设备管理 / 修改密码 / E2EE 安全）
    await alice.page.goto('/profile')
    await expect(alice.page.getByText(aliceAccount.username).first()).toBeVisible({ timeout: 15000 })
    await shot(alice.page, '08-profile')

    await alice.context.close()
    await bob.context.close()
  })
})
