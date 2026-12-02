import { BRAND, toneColor, type Tone } from './brand.js';
import { escapeHtml } from './site-page.js';

/**
 * The page a mailed link opens (confirm, unsubscribe and their outcomes): one
 * centred card in the app's dark theme, a small status mark, and a full-width
 * button on a phone. `title` is text (escaped here); `body` is trusted markup —
 * paragraphs and `<form method="post"><button>` — so escape anything
 * interpolated into it. A `<button class="secondary">` is the quiet variant
 * (Undo). noindex: these pages are one-time, token-keyed.
 */
export function actionPage(title: string, body: string, tone: Tone = 'default'): string {
  const accent = toneColor(tone);
  const mark = tone === 'success' ? '✓' : tone === 'warning' ? '!' : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(title)} · I Got That</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: ${BRAND.bg}; color: ${BRAND.text};
    font: 16px/1.55 ${BRAND.font}; -webkit-text-size-adjust: 100%;
    display: flex; flex-direction: column; align-items: center; padding: 32px 16px; }
  .brand { width: 100%; max-width: 440px; margin: 0 0 16px 4px; font-weight: 700; font-size: 15px;
    letter-spacing: .02em; color: ${BRAND.indigo}; }
  .card { width: 100%; max-width: 440px; background: ${BRAND.card}; border: 1px solid ${BRAND.border};
    border-radius: 16px; padding: 28px 22px; }
  .mark { width: 44px; height: 44px; border-radius: 12px; margin-bottom: 16px; display: flex;
    align-items: center; justify-content: center; font-size: 22px; font-weight: 700;
    background: ${accent}24; color: ${accent}; }
  h1 { margin: 0 0 12px; font-size: 22px; line-height: 1.25; }
  p { margin: 0 0 14px; color: ${BRAND.textSecondary}; }
  form { margin: 22px 0 0; }
  button { display: block; width: 100%; min-height: 48px; padding: 12px 20px; border: 0; border-radius: 12px;
    background: ${BRAND.indigo}; color: ${BRAND.onIndigo}; font: inherit; font-weight: 700; cursor: pointer; }
  button:active { opacity: .85; }
  button:focus-visible { outline: 2px solid ${BRAND.text}; outline-offset: 2px; }
  button.secondary { background: transparent; color: ${BRAND.text}; border: 1px solid ${BRAND.border}; }
</style>
</head>
<body>
<div class="brand">I Got That</div>
<main class="card">
${mark ? `<div class="mark" aria-hidden="true">${mark}</div>` : ''}
<h1>${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>`;
}
