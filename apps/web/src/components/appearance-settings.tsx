import { useEffect, useState } from 'react'
import { type Appearance, applyAppearance, readAppearance, saveAppearance, systemAppearance } from '../lib/appearance'
import { RadioGroup, RadioGroupItem } from './ui/radio-group'

export function AppearanceSettings() {
  const [value, setValue] = useState<Appearance>('dark')
  useEffect(() => { setValue(readAppearance()) }, [])
  return <RadioGroup aria-label="Appearance" value={value} onValueChange={next => {
    const preference = next as Appearance
    setValue(preference); saveAppearance(preference)
  }}>
    {(['dark', 'light', 'system'] as const).map(option => <label key={option} className="flex items-center gap-2 capitalize">
      <RadioGroupItem value={option} />{option}
    </label>)}
  </RadioGroup>
}

export function AppearanceSync() {
  useEffect(() => {
    const media = window.matchMedia(systemAppearance)
    const sync = () => applyAppearance(readAppearance())
    sync()
    media.addEventListener('change', sync)
    window.addEventListener('storage', sync)
    return () => { media.removeEventListener('change', sync); window.removeEventListener('storage', sync) }
  }, [])
  return null
}
