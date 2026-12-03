import {
  argbFromHex,
  Blend,
  Hct,
  hexFromArgb,
  MaterialDynamicColors,
  SchemeTonalSpot,
  TonalPalette,
  type DynamicColor
} from '@material/material-color-utilities'

export type ThemeMode = 'light' | 'dark'

/** Material 3 colour roles that are exposed as `--md-sys-color-*` custom properties. */
const ROLES = [
  'primary', 'onPrimary', 'primaryContainer', 'onPrimaryContainer',
  'secondary', 'onSecondary', 'secondaryContainer', 'onSecondaryContainer',
  'tertiary', 'onTertiary', 'tertiaryContainer', 'onTertiaryContainer',
  'error', 'onError', 'errorContainer', 'onErrorContainer',
  'surface', 'onSurface', 'surfaceVariant', 'onSurfaceVariant',
  'surfaceDim', 'surfaceBright',
  'surfaceContainerLowest', 'surfaceContainerLow', 'surfaceContainer', 'surfaceContainerHigh', 'surfaceContainerHighest',
  'inverseSurface', 'inverseOnSurface', 'inversePrimary',
  'outline', 'outlineVariant', 'shadow', 'scrim'
] as const

const kebab = (s: string): string => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())

/** Generates a Material 3 tonal-spot scheme from a seed colour and installs it on the document root. */
export function applyTheme(mode: ThemeMode, seed = '#2B7BD6'): void {
  const dark = mode === 'dark'
  const source = argbFromHex(seed)
  const scheme = new SchemeTonalSpot(Hct.fromInt(source), dark, 0)
  const style = document.documentElement.style
  const colors = MaterialDynamicColors as unknown as Record<string, DynamicColor>
  for (const role of ROLES) {
    style.setProperty(`--md-sys-color-${kebab(role)}`, hexFromArgb(colors[role].getArgb(scheme)))
  }

  // Extended colours (M3 "custom colors"), harmonised with the primary hue.
  const custom = (name: string, hex: string): void => {
    const palette = TonalPalette.fromInt(Blend.harmonize(argbFromHex(hex), source))
    style.setProperty(`--app-color-${name}`, hexFromArgb(palette.tone(dark ? 80 : 40)))
    style.setProperty(`--app-color-on-${name}`, hexFromArgb(palette.tone(dark ? 20 : 100)))
    style.setProperty(`--app-color-${name}-container`, hexFromArgb(palette.tone(dark ? 30 : 90)))
    style.setProperty(`--app-color-on-${name}-container`, hexFromArgb(palette.tone(dark ? 90 : 10)))
  }
  custom('success', '#2E9E4F')
  custom('warning', '#D99000')

  document.documentElement.dataset.theme = mode
  style.colorScheme = mode
}
