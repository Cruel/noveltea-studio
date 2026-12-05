import assert from 'node:assert/strict'
import type { Page } from 'playwright'

export async function openWorkspaceNavigation(page: Page) {
  const drawer = page.getByRole('dialog', { name: 'Stories and Threads' })
  const toggle = page.getByRole('button', { name: 'Open Stories and Threads' })
  // On narrow workspace routes the drawer toggle appears after hydration.
  // Wait for it rather than silently skipping navigation during that transition.
  if (!await page.evaluate(() => matchMedia('(width < 900px)').matches) ||
      !/^\/stories\/[^/]+(?:\/[^/]+)?$/.test(new URL(page.url()).pathname)) return
  if (!await drawer.isVisible()) {
    await toggle.click()
    await drawer.waitFor()
  }
}

export async function openGeneralSettings(page: Page) {
  await openWorkspaceNavigation(page)
  assert.equal(await page.getByRole('button', { name: 'Settings', exact: true }).count(), 0)
  await page.getByRole('button', { name: 'Account', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).press('Enter')
  await page.getByRole('main', { name: 'Settings', exact: true }).waitFor()
}
