const express = require('express');
const request = require('supertest');
const asyncRoute = require('../lib/asyncRoute');

test('async route failures reach the error middleware', async () => {
  const app = express();
  app.get('/failure', asyncRoute(async () => {
    throw new Error('Database unavailable');
  }));
  app.use((error, req, res, next) => {
    res.status(503).json({ error: error.message });
  });
  await request(app).get('/failure').expect(503, { error: 'Database unavailable' });
});
