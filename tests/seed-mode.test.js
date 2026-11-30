'use strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed, removeSamplePlayers } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const svc = require('../src/services');

describe('seed safety and sample-player cleanup', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_PASSWORD = 'test-password-123';
    delete process.env.SEED_SAMPLE_PLAYERS;
  });

  afterEach(async () => {
    delete process.env.SEED_SAMPLE_PLAYERS;
    await closeTestDatabase();
  });

  after(async () => {
    delete process.env.SEED_SAMPLE_PLAYERS;
  });

  it('skips sample players when SEED_SAMPLE_PLAYERS=0', async () => {
    process.env.SEED_SAMPLE_PLAYERS = '0';
    await openTestDatabase();
    const result = await seed();
    assert.equal(result.games.playersSeeded, false);
    assert.equal(result.games.rsvpsSeeded, false);
    const players = await svc.listPlayers({ includeInactive: true });
    assert.equal(players.length, 0);
    const admin = await getDb().get('SELECT * FROM admin_users WHERE email = ?', ['eric@example.com']);
    assert.ok(admin);
  });

  it('does not wipe existing players or add sample RSVPs on a later seed', async () => {
    await openTestDatabase();
    await seed();
    const before = await svc.listPlayers({ includeInactive: true });
    assert.ok(before.length >= 7);
    await svc.createPlayer({ name: 'Real Player', email: 'real@myfavoritehand.com', phone: null, active: true });
    const again = await seed();
    assert.equal(again.games.playersSeeded, false);
    assert.equal(again.games.rsvpsSeeded, false);
    const after = await svc.listPlayers({ includeInactive: true });
    assert.equal(after.length, before.length + 1);
    assert.ok(after.some((p) => p.email === 'real@myfavoritehand.com'));
    assert.ok(after.some((p) => p.email === 'mike@example.com'));
  });

  it('removeSamplePlayers deletes only @example.com players', async () => {
    await openTestDatabase();
    await seed();
    await svc.createPlayer({ name: 'Real Player', email: 'real@myfavoritehand.com', phone: null, active: true });
    const result = await removeSamplePlayers();
    assert.ok(result.removed >= 7);
    const left = await svc.listPlayers({ includeInactive: true });
    assert.equal(left.length, 1);
    assert.equal(left[0].email, 'real@myfavoritehand.com');
    const admin = await getDb().get('SELECT * FROM admin_users WHERE email = ?', ['eric@example.com']);
    assert.ok(admin);
  });
});
