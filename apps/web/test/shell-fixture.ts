import assert from 'node:assert/strict'
import type { Page } from 'playwright'

export async function openWorkspaceNavigation(page: Page) {
  const drawer = page.getByRole('dialog', { name: 'Stories and Threads' })
  const toggle = page.locator('button[aria-label="Open Stories and Threads"]')
  // On narrow workspace routes the drawer toggle appears after hydration.
  // Wait for it rather than silently skipping navigation during that transition.
  if (!await page.evaluate(() => matchMedia('(width < 900px)').matches) ||
      !/^\/stories\/[^/]+(?:\/[^/]+)?$/.test(new URL(page.url()).pathname)) return
  if (await toggle.getAttribute('aria-expanded') !== 'true') {
    await drawer.waitFor({ state: 'hidden' })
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


export async function openArchivedRail(page: Page) {
  await openWorkspaceNavigation(page)
  const section = page.getByRole('region', { name: 'Archived', exact: true })
  const toggle = section.getByRole('button', { name: 'Archived', exact: true })
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click()
  return section
}

export async function railAction(page: Page, kind: 'Story' | 'Thread', title: string, action: string, archived = false) {
  if (!archived) await openWorkspaceNavigation(page)
  const section = archived ? await openArchivedRail(page) : page.getByRole('region', { name: kind === 'Story' ? 'Stories' : 'Active Threads', exact: true })
  const trigger = section.getByRole('button', { name: kind + ' actions for ' + title, exact: true })
  // A row may reappear before a restore mutation's router refresh settles.
  // Keyboard press does not auto-wait for enabled state, unlike pointer click.
  await trigger.and(page.locator(':enabled')).waitFor()
  await trigger.focus()
  await trigger.press('Enter')
  await page.getByRole('menuitem', { name: action + ' ' + kind, exact: true }).click()
  if (await page.evaluate(() => matchMedia('(width < 900px)').matches)) {
    await page.getByRole('dialog', { name: 'Stories and Threads' }).waitFor({ state: 'hidden' })
  }
}
