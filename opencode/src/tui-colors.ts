import type { RGBA } from '@opentui/core'

type Color = string | RGBA

function channels(color: Color | undefined): readonly number[] | undefined {
  if (typeof color !== 'string') return color?.toInts()
  const hex = color.replace(/^#/, '')
  if (!/^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(hex)) return
  const full = hex.length < 5 ? [...hex].map(value => value + value).join('') : hex
  return [0, 2, 4, 6].map(offset => offset < full.length ? Number.parseInt(full.slice(offset, offset + 2), 16) : 255)
}

function luminance(rgb: readonly number[]): number {
  const linear = rgb.slice(0, 3).map(value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4 })
  return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722
}

// Both terminal generations supply resolved theme colors. A transparent
// background means the real terminal surface is unknown. Preserve the host hue.
export function contrastOn(surface: Color | undefined) {
  const background = channels(surface)
  if (!background || background[3] !== 255) return
  const behind = luminance(background)
  return (color: Color): number => {
    const rgba = channels(color)
    if (!rgba) return 0
    const alpha = rgba[3]! / 255
    const foreground = luminance(rgba.slice(0, 3).map((channel, index) => channel * alpha + background[index]! * (1 - alpha)))
    return (Math.max(foreground, behind) + 0.05) / (Math.min(foreground, behind) + 0.05)
  }
}

export function legibleShade(preferred: Color, text: Color, contrast: (color: Color) => number) {
  const from = channels(preferred), to = channels(text)
  if (from && to) for (const amount of [0.25, 0.4, 0.55]) {
    const shade = '#' + from.slice(0, 3).map((c, i) => Math.round(c + (to[i]! - c) * amount).toString(16).padStart(2, '0')).join('')
    if (contrast(shade) >= 4.5) return shade
  }
}
