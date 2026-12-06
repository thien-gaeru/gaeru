'use strict';

function normalizeLabelKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function formatDisplayLabel(value) {
  return String(value ?? '').replace(/\bmicro\s*usb\b/gi, 'Micro USB');
}

const GENERIC_VARIANT_NAME_RE = /^(?:phien ban tieu chuan|tieu chuan|mac dinh|default|standard)$/;

function resolveVariantDisplayName(variant) {
  const rawName = formatDisplayLabel(variant?.name ?? variant?.variantName ?? '').trim();
  if (!rawName || GENERIC_VARIANT_NAME_RE.test(normalizeLabelKey(rawName))) {
    const options = [
      ...new Set(
        Object.values(variant?.options || {})
          .filter((value) => typeof value === 'string' && value.trim())
          .map((value) => formatDisplayLabel(value).trim())
      )
    ];
    if (options.length) return options.join(' · ');
  }
  return rawName;
}

function isStorefrontMarketplaceUrl(rawUrl, provider, sharedAcrossProducts = false) {
  if (sharedAcrossProducts) return true;
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.startsWith('http') ? rawUrl : 'https://' + rawUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (provider === 'shopee') {
      return host === 'shp.ee' || host.endsWith('.shp.ee') || host === 'shope.ee' || host.endsWith('.shope.ee') || !pathname;
    }
    if (provider === 'tiktok') {
      const pageParam = (parsed.searchParams.get('page') || '').toLowerCase();
      return host === 'vt.tiktok.com' || host === 'vm.tiktok.com' || pageParam === 'tiktokshop' || !pathname;
    }
    return false;
  } catch (_) {
    return false;
  }
}

module.exports = {
  formatDisplayLabel,
  resolveVariantDisplayName,
  isStorefrontMarketplaceUrl
};
