/**
 * The app's dark-theme tokens for server-rendered surfaces (confirmation mail,
 * the pages its links open). Mirrors `AppColors` in
 * `apps/mobile/lib/theme/app_colors.dart` — change them together. Hex only (no
 * alpha, no CSS variables): mail clients strip both.
 */
export const BRAND = {
  bg: '#15121b',
  card: '#221d2d',
  border: '#2d2838',
  text: '#f4f1f8',
  textSecondary: '#a79fb5',
  textMuted: '#8b8398',
  indigo: '#8e9bff',
  /** Text on an indigo fill. */
  onIndigo: '#15121b',
  green: '#4fd9a8',
  coral: '#ff7a6b',
  amber: '#e8a44d',
  font: `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`,
} as const;

export type Tone = 'default' | 'success' | 'warning';

export function toneColor(tone: Tone): string {
  return tone === 'success' ? BRAND.green : tone === 'warning' ? BRAND.amber : BRAND.indigo;
}
