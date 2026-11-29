export type Appearance = 'dark' | 'light' | 'system'
export const appearanceKey = 'studio.appearance'
export const systemAppearance = '(prefers-color-scheme: dark)'

export function parseAppearance(value: string | null): Appearance {
  return value === 'light' || value === 'system' ? value : 'dark'
}

export function readAppearance(): Appearance {
  try { return parseAppearance(localStorage.getItem(appearanceKey)) } catch { return 'dark' }
}

export function applyAppearance(value: Appearance) {
  const dark = value === 'dark' || (value === 'system' && window.matchMedia(systemAppearance).matches)
  document.documentElement.classList.toggle('dark', dark)
}

export function saveAppearance(value: Appearance) {
  try { localStorage.setItem(appearanceKey, value) } catch {}
  applyAppearance(value)
}

// Run synchronously in the document head before the first painted frame.
export const appearanceScript = `try{var p=localStorage.getItem(${JSON.stringify(appearanceKey)});document.documentElement.classList.toggle('dark',p==='system'?matchMedia(${JSON.stringify(systemAppearance)}).matches:p!=='light')}catch{}`
