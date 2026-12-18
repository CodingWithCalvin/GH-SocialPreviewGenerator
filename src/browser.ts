import puppeteer, { type Browser, type Page } from 'puppeteer-core'
import * as path from 'path'
import * as os from 'os'

const GITHUB_URL = 'https://github.com/'
const GITHUB_LOGIN_URL = 'https://github.com/login'

// Helper function to delay execution
async function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function getEdgePath(): string {
  if (process.platform === 'win32') {
    return 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  } else if (process.platform === 'darwin') {
    return '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  } else {
    return '/usr/bin/microsoft-edge'
  }
}

function getEdgeUserDataDir(): string {
  // Use a dedicated profile directory to avoid WebView2 conflicts
  // Extensions need to be installed once in this profile
  if (process.platform === 'win32') {
    return path.join(
      os.homedir(),
      'AppData',
      'Local',
      'GH-SocialPreviewGenerator',
      'EdgeProfile'
    )
  } else if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'GH-SocialPreviewGenerator'
    )
  } else {
    return path.join(os.homedir(), '.config', 'gh-social-preview-generator')
  }
}

async function launchBrowser(): Promise<Browser> {
  return puppeteer.launch({
    executablePath: getEdgePath(),
    userDataDir: getEdgeUserDataDir(),
    headless: false,
    defaultViewport: null,
    args: ['--no-first-run', '--no-default-browser-check'],
    ignoreDefaultArgs: ['--disable-extensions']
  })
}

// Runs inside the page. Every github.com page carries a user-login meta tag
// (empty when signed out) and a logged-in / logged-out class on <body>.
function pageIsLoggedIn(): boolean {
  const login = document
    .querySelector('meta[name="user-login"]')
    ?.getAttribute('content')
  return Boolean(login) || document.body?.classList.contains('logged-in')
}

/**
 * Make sure the dedicated Edge profile is signed in to GitHub. If it is not,
 * open the sign-in page and wait (with no time limit) until the user has
 * finished signing in, 2FA included. The profile keeps the session, so this
 * is normally only needed on the first run.
 */
async function ensureLoggedIn(page: Page): Promise<void> {
  if (!page.url().startsWith(GITHUB_URL)) {
    await page.goto(GITHUB_URL, { waitUntil: 'domcontentloaded' })
  }
  if (await page.evaluate(pageIsLoggedIn)) {
    return
  }

  await page.goto(GITHUB_LOGIN_URL, { waitUntil: 'domcontentloaded' })
  await page.bringToFront()
  console.log('\n  The upload browser is not signed in to GitHub.')
  console.log('  Sign in in the Edge window that just opened (2FA included).')
  console.log('  Uploads will start automatically once you are signed in.')
  console.log('  (No time limit. Press Ctrl+C here to cancel.)\n')

  await page.waitForFunction(pageIsLoggedIn, { timeout: 0, polling: 1000 })
  console.log('  Signed in to GitHub. Continuing with uploads...\n')
}

async function uploadOnPage(
  page: Page,
  owner: string,
  repo: string,
  imagePath: string
): Promise<void> {
  // Navigate to repo settings
  const settingsUrl = `https://github.com/${owner}/${repo}/settings`
  await page.goto(settingsUrl, { waitUntil: 'networkidle2' })

  // The session can expire mid-run; GitHub then redirects to the sign-in page.
  if (!(await page.evaluate(pageIsLoggedIn))) {
    await ensureLoggedIn(page)
    await page.goto(settingsUrl, { waitUntil: 'networkidle2' })
  }

  await delay(1000)

  // Scroll down to find Social preview section
  await page.evaluate(() => {
    const labels = document.querySelectorAll('label, h3, summary')
    for (const label of labels) {
      if (label.textContent?.includes('Social preview')) {
        label.scrollIntoView({ behavior: 'smooth', block: 'center' })
        break
      }
    }
  })

  await delay(1000)

  // Click the Edit button or summary to expand the social preview section
  const editClicked = await page.evaluate(() => {
    const summaries = document.querySelectorAll('summary, button')
    for (const el of summaries) {
      if (el.textContent?.includes('Edit') && el.closest('[class*="social"]')) {
        ;(el as HTMLElement).click()
        return true
      }
    }
    // Try clicking any Edit button near Social preview text
    const labels = document.querySelectorAll('label, h3')
    for (const label of labels) {
      if (label.textContent?.includes('Social preview')) {
        const parent = label.closest('div')
        const btn = parent?.querySelector('summary, button')
        if (btn) {
          ;(btn as HTMLElement).click()
          return true
        }
      }
    }
    return false
  })

  if (editClicked) {
    await delay(1000)
  }

  // Find the file input (might be hidden, use a more general selector)
  let fileInput = await page.$('input[type="file"]')
  if (!fileInput) {
    // Wait a bit more for it to appear
    await page.waitForSelector('input[type="file"]', { timeout: 5000 })
    fileInput = await page.$('input[type="file"]')
  }

  if (!fileInput) {
    throw new Error('Could not find file input for social preview upload')
  }

  await fileInput.uploadFile(imagePath)
  await delay(3000)

  // Look for and click save button
  const buttons = await page.$$('button[type="submit"], button')
  for (const button of buttons) {
    try {
      const text = await button.evaluate(
        el => el.textContent?.toLowerCase() || ''
      )
      if (text.includes('save') || text.includes('update')) {
        await button.click()
        await delay(2000)
        break
      }
    } catch {
      // Skip buttons that aren't clickable
    }
  }
}

export async function uploadSocialPreviewViaBrowser(
  owner: string,
  repo: string,
  imagePath: string
): Promise<void> {
  const browser = await launchBrowser()

  try {
    const page = await browser.newPage()
    await ensureLoggedIn(page)
    await uploadOnPage(page, owner, repo, imagePath)
    await page.close()
  } finally {
    await browser.close()
  }
}

export async function uploadAllViaBrowser(
  repos: { owner: string; repo: string; imagePath: string }[],
  onProgress?: (current: number, total: number, repo: string) => void
): Promise<{ success: number; failed: number }> {
  const browser = await launchBrowser()

  let success = 0
  let failed = 0

  try {
    const page = await browser.newPage()

    // Sign in once, before the first upload, instead of per repository.
    await ensureLoggedIn(page)

    for (let i = 0; i < repos.length; i++) {
      const { owner, repo, imagePath } = repos[i]

      if (onProgress) {
        onProgress(i + 1, repos.length, repo)
      }

      try {
        await uploadOnPage(page, owner, repo, imagePath)
        await delay(1000)
        success++
      } catch (error) {
        console.error(
          `  Error uploading to ${owner}/${repo}: ${error instanceof Error ? error.message : error}`
        )
        failed++
      }
    }

    await page.close()
  } finally {
    await browser.close()
  }

  return { success, failed }
}
