const fs = require('fs');
const path = require('path');
const { GENERATED_MENU_PHOTOS, applyGeneratedPhotoAliases } = require('../lib/generatedMenuPhotos');
const menu = require('../lib/cravingPointMenu.json');

test('each generated dish has a matching bundled JPEG', () => {
  expect(Object.keys(GENERATED_MENU_PHOTOS)).toHaveLength(4);
  for (const [id, file] of Object.entries(GENERATED_MENU_PHOTOS)) {
    expect(menu.some(dish => dish.id === id)).toBe(true);
    const bytes = fs.readFileSync(path.join(__dirname, '..', 'assets', 'menu', file));
    expect(bytes.subarray(0, 3).toString('hex')).toBe('ffd8ff');
  }
});

test('previous managed images are replaced only on their own dish', () => {
  const sources = new Map([['a', 'source']]);
  const links = new Map([['source', 'new']]);
  const aliases = new Map([['old', 'new']]);
  const dishes = [{ id: 'a', image: 'old' }, { id: 'b', image: 'old' }, { id: 'a', image: 'custom' }];
  const result = applyGeneratedPhotoAliases(dishes, sources, links, aliases);
  expect(result.menu).toEqual([{ id: 'a', image: 'new' }, dishes[1], dishes[2]]);
  expect(dishes[0].image).toBe('old');
});
