import assert from 'node:assert/strict'
import type { Page } from 'playwright'

export async function openGeneralSettings(page: Page) {
  assert.equal(await page.getByRole('button', { name: 'Settings', exact: true }).count(), 0)
  await page.getByRole('button', { name: 'Account', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).press('Enter')
  await page.getByRole('main', { name: 'Settings', exact: true }).waitFor()
}
