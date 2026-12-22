'use strict';

/** Only the built-in catalog's known Craving Point website images can be imported remotely. */
function catalogSources(menu) {
  return [...new Set(menu.map(dish => dish.image).filter(value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'cravingpoint.in' &&
        !url.username && !url.password && url.pathname.startsWith('/images/');
    } catch { return false; }
  }))];
}

function applyCatalogLinks(menu, links) {
  let changed = false;
  const updated = (Array.isArray(menu) ? menu : []).map(dish => {
    if (!dish || typeof dish !== 'object') return dish;
    const image = links.get(dish.image);
    const variants = Object.entries(dish.variantImages || {});
    const variantChanges = variants.some(([, value]) => links.has(value));
    if (!image && !variantChanges) return dish;
    changed = true;
    return {
      ...dish,
      ...(image ? { image } : {}),
      ...(variantChanges ? { variantImages: Object.fromEntries(variants.map(([key, value]) => [key, links.get(value) || value])) } : {}),
    };
  });
  return { menu: changed ? updated : menu, changed };
}

module.exports = { catalogSources, applyCatalogLinks };
