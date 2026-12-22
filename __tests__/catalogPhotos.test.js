const { catalogSources, applyCatalogLinks } = require('../lib/catalogPhotos');

test('only known HTTPS catalog image origins are selected and duplicates are removed', () => {
  const source = 'https://cravingpoint.in/images/waffle.jpeg';
  expect(catalogSources([
    { image: source }, { image: source },
    { image: 'https://cravingpoint.in.evil.example/images/a.jpg' },
    { image: 'http://cravingpoint.in/images/a.jpg' },
    { image: 'https://cravingpoint.in/order' },
  ])).toEqual([source]);
});

test('catalog photo migration preserves custom photos, dish details and unrelated variant links', () => {
  const source = 'https://cravingpoint.in/images/waffle.jpeg';
  const hosted = 'https://res.cloudinary.com/example/image/upload/waffle.jpg';
  const custom = { id: 'custom', image: 'https://res.cloudinary.com/example/image/upload/custom.jpg' };
  const dish = { id: 'waffle', price: 95, image: source, variantImages: { large: source, small: custom.image } };
  const result = applyCatalogLinks([dish, custom], new Map([[source, hosted]]));
  expect(result.changed).toBe(true);
  expect(result.menu[0]).toEqual({ ...dish, image: hosted, variantImages: { large: hosted, small: custom.image } });
  expect(result.menu[1]).toBe(custom);
  expect(dish.image).toBe(source);
});
