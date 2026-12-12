// Appearance settings. One JSON document per school (school_id = 0 holds the platform default),
// stored in the existing app_settings table, so no migration is needed.
// Everything is validated against fixed lists and patterns: a theme can never carry markup,
// script, URLs or arbitrary CSS, only colours, choices from short lists, short text and a small image.

const HEX = /^#[0-9a-fA-F]{6}$/;
const LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
export const MAX_LOGO_CHARS = 120000;
export const MAX_LOGIN_IMAGE_CHARS = 200000;
const PHOTO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const SITE = /^https?:\/\/[A-Za-z0-9][^\s"'<>\\]{2,190}$/;

export const CHOICES = {
  mode: ['light', 'dark', 'auto'],
  font: ['system', 'humanist', 'serif', 'rounded'],
  radius: ['sharp', 'soft', 'round'],
  density: ['compact', 'comfortable'],
  splashStyle: ['centered', 'corner', 'bar'],
  splashSeconds: [0, 1, 2, 3, 5],
};
const COLOURS = ['primary', 'accent', 'sidebar', 'splashBg', 'loadingBg', 'loadingAccent'];
const TEXTS = { name: 60, tagline: 120, motto: 40, loginTitle: 80, loginHighlight: 30, loginText: 160, loadingTitle: 80, loadingText: 160 };
const LABELS = { name: 'System name', tagline: 'Tagline', motto: 'Motto', loginTitle: 'Sign-in headline', loginHighlight: 'Highlighted words', loginText: 'Sign-in text', loadingTitle: 'Loading screen title', loadingText: 'Loading screen message' };

export const DEFAULT_THEME = Object.freeze({
  name: '', tagline: '', motto: '', loginTitle: '', loginHighlight: '', loginText: '', website: '', loginImage: null,
  mode: 'light', font: 'system', radius: 'soft', density: 'comfortable',
  primary: '#14795a', accent: '#d4782c', sidebar: '#ffffff',
  splashStyle: 'centered', splashSeconds: 1, splashBg: '#101713',
  loadingTitle: '', loadingText: '', loadingBg: '#101713', loadingAccent: '#4cc59a',
  logo: null,
});
const PLATFORM_NAME = 'School Management System';

// Returns { theme } or { error }. Keys missing from `input` keep their value from `base`.
export function validateTheme(input, base = DEFAULT_THEME) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Send the appearance settings as an object' };
  const t = { ...DEFAULT_THEME, ...base };
  for (const k of COLOURS) if (k in input) {
    if (typeof input[k] !== 'string' || !HEX.test(input[k])) return { error: 'Colours must look like #14324f' };
    t[k] = input[k].toLowerCase();
  }
  for (const [k, max] of Object.entries(TEXTS)) if (k in input) {
    if (typeof input[k] !== 'string' || input[k].length > max * 2) return { error: `${LABELS[k]} must be text of at most ${max} characters` };
    const v = input[k].replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (v.length > max) return { error: `${LABELS[k]} must be at most ${max} characters` };
    t[k] = v;
  }
  for (const [k, list] of Object.entries(CHOICES)) if (k in input) {
    if (!list.includes(input[k])) return { error: `Unsupported value for ${k}` };
    t[k] = input[k];
  }
  if ('logo' in input) {
    if (input.logo === null || input.logo === '') t.logo = null;
    else if (typeof input.logo !== 'string' || !LOGO.test(input.logo)) return { error: 'The logo must be a PNG, JPEG or WebP image' };
    else if (input.logo.length > MAX_LOGO_CHARS) return { error: 'The logo file is too large. Use an image under about 80 KB.' };
    else t.logo = input.logo;
  }
  if ('website' in input) {
    if (input.website === null || input.website === '') t.website = '';
    else if (typeof input.website !== 'string' || !SITE.test(input.website.trim())) return { error: 'The school website must start with http:// or https://' };
    else t.website = input.website.trim();
  }
  if ('loginImage' in input) {
    if (input.loginImage === null || input.loginImage === '') t.loginImage = null;
    else if (typeof input.loginImage !== 'string' || !PHOTO.test(input.loginImage)) return { error: 'The sign-in photo must be a PNG, JPEG or WebP image' };
    else if (input.loginImage.length > MAX_LOGIN_IMAGE_CHARS) return { error: 'The sign-in photo is too large. Use a smaller image.' };
    else t.loginImage = input.loginImage;
  }
  return { theme: t };
}

async function readSaved(db, schoolId) {
  const r = await db.prepare("SELECT value FROM app_settings WHERE school_id=? AND key='theme'").bind(schoolId).first();
  if (!r) return null;
  try { return validateTheme(JSON.parse(r.value)).theme ?? null; } catch { return null; }
}
export async function saveTheme(db, schoolId, theme) {
  await db.prepare("INSERT INTO app_settings (school_id,key,value) VALUES (?,'theme',?) ON CONFLICT(school_id,key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')")
    .bind(schoolId, JSON.stringify(theme)).run();
}
export async function deleteTheme(db, schoolId) {
  await db.prepare("DELETE FROM app_settings WHERE school_id=? AND key='theme'").bind(schoolId).run();
}

// A school that has not customised anything uses the official palette.
export async function schoolTheme(db, schoolId) {
  const s = await db.prepare('SELECT name FROM schools WHERE id=?').bind(schoolId).first();
  const saved = await readSaved(db, schoolId);
  return { theme: saved || { ...DEFAULT_THEME }, isCustom: !!saved, fallbackName: s?.name || PLATFORM_NAME };
}
export async function platformTheme(db) {
  const saved = await readSaved(db, 0);
  return { theme: saved || { ...DEFAULT_THEME }, isCustom: !!saved, fallbackName: PLATFORM_NAME };
}
