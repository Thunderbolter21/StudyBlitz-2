// presets.repo.test.js — editing a custom preset updates the SAME row
// (never a duplicate) and syncs per-row like any other table; duplicating
// a built-in only ever creates a brand new custom row and never touches
// the built-in itself (built-ins aren't rows at all — they ship in code).

import { describe, it, expect, beforeEach } from 'vitest';
import { createMockServer } from './testing/mock-supabase.js';
import { makeDevice, createWallClock } from './testing/make-device.js';
import { BUILT_IN_PRESETS } from '../ai/presets.js';

const USER = '33333333-3333-4333-8333-333333333333';

let server, clock, n;
beforeEach(() => {
  server = createMockServer();
  clock = createWallClock();
  n = 0;
});
const newDevice = () => makeDevice({ server, userId: USER, clock, name: `p${++n}` });

describe('presets — edit updates the same row, never a duplicate', () => {
  it('update() changes the existing row in place', async () => {
    const a = await newDevice();
    await a.settle();
    const preset = await a.repos.presets.create({ name: 'Original', body: 'Do X.', description: 'desc' });

    await a.repos.presets.update(preset.id, { name: 'Renamed', body: 'Do Y.', description: 'new desc' });

    const all = await a.repos.presets.list();
    expect(all).toHaveLength(1); // no duplicate row
    expect(all[0].id).toBe(preset.id); // same row
    expect(all[0].name).toBe('Renamed');
    expect(all[0].body).toBe('Do Y.');
    expect(all[0].description).toBe('new desc');
  });

  it('an edit syncs to another device as a per-row update, not a new row', async () => {
    const a = await newDevice();
    await a.settle();
    const preset = await a.repos.presets.create({ name: 'Original', body: 'Do X.' });
    await a.sync.flush();

    await a.repos.presets.update(preset.id, { name: 'Renamed', body: 'Do Y.' });
    await a.sync.flush();

    const b = await newDevice();
    await b.settle();
    const seenByB = await b.repos.presets.list();
    expect(seenByB).toHaveLength(1);
    expect(seenByB[0].id).toBe(preset.id);
    expect(seenByB[0].name).toBe('Renamed');
  });
});

describe('presets — duplicating a built-in creates a new custom row and leaves the built-in untouched', () => {
  it('create() from a built-in\'s fields makes a brand new row, distinct from the built-in', async () => {
    const a = await newDevice();
    await a.settle();
    const builtin = BUILT_IN_PRESETS[0];
    const before = JSON.stringify(BUILT_IN_PRESETS); // snapshot — built-ins are a plain code array

    const created = await a.repos.presets.create({
      name: `Copy of ${builtin.name}`, body: builtin.body, description: builtin.description,
    });

    expect(created.id).not.toBe(builtin.id); // a real new row, not the built-in's (fake) id
    const all = await a.repos.presets.list();
    expect(all).toHaveLength(1);
    expect(all[0].name).toBe(`Copy of ${builtin.name}`);
    // The built-in array itself was never mutated by anything above.
    expect(JSON.stringify(BUILT_IN_PRESETS)).toBe(before);
    expect(BUILT_IN_PRESETS).toHaveLength(6);
  });

  it('duplicating does not create or touch any row with the built-in\'s id', async () => {
    const a = await newDevice();
    await a.settle();
    const builtin = BUILT_IN_PRESETS[1];
    await a.repos.presets.create({ name: `Copy of ${builtin.name}`, body: builtin.body });

    const all = await a.repos.presets.list();
    expect(all.some((p) => p.id === builtin.id)).toBe(false);
  });
});

describe('presets — delete is a soft delete that syncs', () => {
  it('remove() tombstones the row and it disappears from list() everywhere', async () => {
    const a = await newDevice();
    await a.settle();
    const preset = await a.repos.presets.create({ name: 'Temp', body: 'x' });
    await a.sync.flush();

    await a.repos.presets.remove(preset.id);
    await a.sync.flush();

    expect(await a.repos.presets.list()).toEqual([]);
    const b = await newDevice();
    await b.settle();
    expect(await b.repos.presets.list()).toEqual([]);
  });
});
