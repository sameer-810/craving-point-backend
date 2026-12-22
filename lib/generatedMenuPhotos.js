'use strict';

// These files are uploaded to Cloudinary before their URLs are used by the POS.
const GENERATED_MENU_PHOTOS = Object.freeze({
  'shawarma-llb-chicken-loaded': 'llb-chicken-shawarma-loaded.jpg',
  'momo-chicken-cheese-pasta': 'chicken-cheese-white-pasta-sauce-momo.jpg',
  'shawarma-chicken-cheese-tandoori-bowl': 'chicken-cheese-tandoori-bowl.jpg',
  'shawarma-chicken-kurkure-bowl': 'chicken-kurkure-shawarma-bowl.jpg',
});

// Only replace a previous managed URL on the dish it belongs to.
function applyGeneratedPhotoAliases(menu, sourcesById, links, aliases) {
  let changed = false;
  const updated = (Array.isArray(menu) ? menu : []).map(dish => {
    const target = links.get(sourcesById.get(dish?.id));
    if (!target || dish.image === target || aliases.get(dish.image) !== target) return dish;
    changed = true;
    return { ...dish, image: target };
  });
  return { menu: changed ? updated : menu, changed };
}

module.exports = { GENERATED_MENU_PHOTOS, applyGeneratedPhotoAliases };
