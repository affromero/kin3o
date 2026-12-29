import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync, zipSync } from 'fflate';
import { packageDotLottie, writeDotLottie, readDotLottie } from './packager.js';
import { PULSING_CIRCLE } from './prompts/examples.js';
import { INTERACTIVE_BUTTON } from './prompts/examples-interactive.js';
import { validateLottie } from './validator.js';
import { validateStateMachine } from './state-machine-validator.js';

const tmpPath = (name: string) => join(tmpdir(), `kin3o-test-${name}-${Date.now()}.lottie`);

describe('packageDotLottie', () => {
  it('produces a valid ZIP buffer', async () => {
    const buffer = await packageDotLottie({
      animations: [{ id: 'pulse', data: PULSING_CIRCLE }],
    });

    assert.ok(Buffer.isBuffer(buffer));
    assert.ok(buffer.length > 0);
    // ZIP magic number: PK (0x50 0x4B)
    assert.strictEqual(buffer[0], 0x50);
    assert.strictEqual(buffer[1], 0x4B);
  });

  it('roundtrips a single animation', async () => {
    const outPath = tmpPath('single');
    try {
      await writeDotLottie(outPath, {
        animations: [{ id: 'pulse', data: PULSING_CIRCLE }],
      });

      assert.ok(existsSync(outPath));

      const result = await readDotLottie(outPath);
      assert.ok('pulse' in result.animations);
      const anim = result.animations['pulse'] as Record<string, unknown>;
      assert.strictEqual(anim['fr'], 60);
      assert.strictEqual(anim['w'], 512);
      assert.strictEqual(result.stateMachine, undefined);
    } finally {
      if (existsSync(outPath)) unlinkSync(outPath);
    }
  });

  it('roundtrips multiple animations with state machine', async () => {
    const outPath = tmpPath('multi');
    const stateMachine = {
      initial: 'idle',
      states: [
        { name: 'idle', type: 'PlaybackState', animation: 'pulse' },
        { name: 'active', type: 'PlaybackState', animation: 'pulse2' },
      ],
      interactions: [],
      inputs: [],
    };

    try {
      await writeDotLottie(outPath, {
        animations: [
          { id: 'pulse', data: PULSING_CIRCLE },
          { id: 'pulse2', data: { ...PULSING_CIRCLE, fr: 30 } },
        ],
        stateMachine: { id: 'sm', data: stateMachine },
      });

      const result = await readDotLottie(outPath);
      assert.ok('pulse' in result.animations);
      assert.ok('pulse2' in result.animations);
      assert.ok(result.stateMachine !== undefined);
      const sm = result.stateMachine as Record<string, unknown>;
      assert.strictEqual(sm['initial'], 'idle');
    } finally {
      if (existsSync(outPath)) unlinkSync(outPath);
    }
  });

  it('packages interactive button example end-to-end', async () => {
    const outPath = tmpPath('interactive-button');

    // Verify the example animations are valid Lottie
    const animIds = Object.keys(INTERACTIVE_BUTTON.animations);
    for (const id of animIds) {
      const anim = INTERACTIVE_BUTTON.animations[id as keyof typeof INTERACTIVE_BUTTON.animations];
      const result = validateLottie(anim);
      assert.strictEqual(result.valid, true, `Animation "${id}" invalid: ${result.errors.join(', ')}`);
    }

    // Verify the state machine is valid
    const smResult = validateStateMachine(INTERACTIVE_BUTTON.stateMachine, animIds);
    assert.strictEqual(smResult.valid, true, `State machine invalid: ${smResult.errors.join(', ')}`);

    try {
      // Package
      await writeDotLottie(outPath, {
        animations: animIds.map(id => ({
          id,
          data: INTERACTIVE_BUTTON.animations[id as keyof typeof INTERACTIVE_BUTTON.animations],
        })),
        stateMachine: { id: 'button-sm', data: INTERACTIVE_BUTTON.stateMachine },
      });

      // Roundtrip
      const result = await readDotLottie(outPath);
      assert.strictEqual(Object.keys(result.animations).length, 3);
      assert.ok('idle' in result.animations);
      assert.ok('hover' in result.animations);
      assert.ok('pressed' in result.animations);
      assert.ok(result.stateMachine !== undefined);
    } finally {
      if (existsSync(outPath)) unlinkSync(outPath);
    }
  });
});

const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
const file = { 'a/test.json': encode(PULSING_CIRCLE) };
const manifest = { version: '2', animations: [{ id: 'test' }] };

async function readSample(data: Uint8Array) {
  const path = tmpPath('sample');
  try {
    writeFileSync(path, data);
    return await readDotLottie(path);
  } finally {
    if (existsSync(path)) unlinkSync(path);
  }
}

describe('dotLottie compatibility', () => {
  it('reads both shipped interactive examples', async () => {
    for (const [name, ids] of [
      ['interactive-button', ['idle', 'hover', 'pressed']],
      ['mascot', ['idle', 'hover']],
    ] as const) {
      const sample = await readDotLottie(join('examples', name + '.lottie'));
      assert.deepEqual(Object.keys(sample.animations), ids);
      assert.ok(sample.stateMachine);
      assert.ok(validateStateMachine(sample.stateMachine, [...ids]).valid);
    }
  });

  it('reads v1 animations and leaves external image references alone', async () => {
    const data = { ...PULSING_CIRCLE, assets: [{ id: 'icon', p: 'images/icon.png' }] };
    const sample = await readSample(zipSync({
      'animations/test.json': encode(data),
      'manifest.json': encode({ ...manifest, version: '1' }),
      'images/icon.png': new Uint8Array([1, 2, 3]),
    }));
    assert.deepEqual(sample.animations.test, data);
    assert.equal(sample.stateMachine, undefined);
  });

  it('takes the first declared state machine even when the entries are reversed', async () => {
    const stateMachines = [{ id: 'primary' }, { id: 'second' }];
    const sample = await readSample(zipSync({
      's/second.json': encode({ initial: 'inactive' }),
      ...file,
      's/primary.json': encode({ initial: 'idle' }),
      'manifest.json': encode({ ...manifest, stateMachines }),
    }));
    assert.deepEqual(sample.stateMachine, { initial: 'idle' });
  });

  it('packs an image once across animations and preserves the source objects', async () => {
    const content = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX///+nxBvIAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';
    const asset = { id: 'icon', u: '', e: 1, p: 'data:image/png;base64,' + content };
    const data = { ...PULSING_CIRCLE, assets: [asset] };
    const names = ['uno dos', 'círculo'];
    const archive = await packageDotLottie({ animations: names.map(id => ({ id, data })) });
    const entries = unzipSync(archive);
    assert.equal(Buffer.from(entries['i/icon.png']!).toString('base64'), content);
    assert.deepEqual(JSON.parse(Buffer.from(entries['manifest.json']!).toString()).animations,
      names.map(id => ({ id })));
    const sample = await readSample(archive);
    for (const name of names) {
      assert.deepEqual(sample.animations[name], {
        ...PULSING_CIRCLE, assets: [{ id: 'icon', u: '/i/', p: 'icon.png', e: 0 }],
      });
    }
    assert.equal(asset.p, 'data:image/png;base64,' + content);
    assert.equal(asset.e, 1);
    const other = { ...data, assets: [{ ...asset, p: 'data:image/png;base64,YWJj' }] };
    await assert.rejects(packageDotLottie({
      animations: [{ id: 'first', data }, { id: 'other', data: other }],
    }), /Conflicting/);
  });
});

describe('dotLottie validation', () => {
  it('rejects missing, invalid, repeated or ambiguous animation IDs', async () => {
    const item = { id: 'test', data: PULSING_CIRCLE };
    await assert.rejects(packageDotLottie({ animations: [] }), /at least one/);
    await assert.rejects(packageDotLottie({ animations: [item, item] }), /Duplicate/);
    for (const id of [' ', '..', 'a/b', 'a\\b', 'a\0b', '__proto__', 'constructor']) {
      await assert.rejects(packageDotLottie({ animations: [{ ...item, id }] }), /Invalid dotLottie ID/);
    }
    await assert.rejects(packageDotLottie({ animations: [{ ...item, data: {} }] }), /Invalid animation/);
    await assert.rejects(packageDotLottie({ animations: [item], stateMachine: { id: 'sm', data: {} } }),
      /Invalid state machine/);
  });

  it('rejects unsupported, inconsistent and malformed manifests and documents', async () => {
    for (const fields of [
      { version: '3' }, { animations: [] }, { animations: [{ id: 'missing' }] },
      { animations: [{ id: 'test' }, { id: 'test' }] }, { animations: [{ id: '__proto__' }] },
      { stateMachines: [{ id: 'missing' }] },
    ]) {
      await assert.rejects(readSample(zipSync({ ...file, 'manifest.json': encode({ ...manifest, ...fields }) })));
    }
    const valid = { 'manifest.json': encode(manifest), ...file };
    await assert.rejects(readSample(zipSync(file)), /Missing/);
    await assert.rejects(readSample(zipSync({ ...valid, 'a/test.json': encode(null) })), /Invalid/);
    await assert.rejects(readSample(zipSync({ ...valid, 'a/test.json': Buffer.from('{') })), SyntaxError);
    await assert.rejects(readSample(zipSync({ ...valid, 'a/other.json': encode({}) })), /Unlisted/);
  });

  it('rejects unsafe or ambiguous archive names and file types', async () => {
    const valid = { 'manifest.json': encode(manifest), ...file };
    for (const name of ['../bad', 'x\\y', '/abs', 'a/./b', 'x//y']) {
      await assert.rejects(readSample(zipSync({ ...valid, [name]: encode({}) })));
    }
    await assert.rejects(readSample(zipSync({
      ...valid, 'i/café.png': encode(1), 'i/cafe\u0301.png': encode(2),
    })), /duplicate/);
    await assert.rejects(readSample(zipSync({
      ...valid, link: [encode('target'), { os: 3, attrs: 0xa1ff0000 }],
    })), /Unsafe/);
  });

  it('rejects truncated, modified and encrypted input and excessive sizes', async () => {
    const sample = Buffer.from(zipSync({ 'manifest.json': encode(manifest), ...file }, { level: 0 }));
    await assert.rejects(readSample(sample.subarray(0, -5)));
    const changed = Buffer.from(sample);
    changed[changed.indexOf('version')] = 97;
    await assert.rejects(readSample(changed), /Corrupt/);
    const header = sample.indexOf(Buffer.from('PK\x01\x02'));
    const encrypted = Buffer.from(zipSync({ 'manifest.json': encode(manifest), ...file }));
    const encryptedHeader = encrypted.indexOf(Buffer.from('PK\x01\x02'));
    encrypted.writeUInt16LE(1, encryptedHeader + 8);
    encrypted.writeUInt16LE(1, 6);
    await assert.rejects(readSample(encrypted), /Unsafe/);
    const undersized = Buffer.from(zipSync({ 'manifest.json': encode(manifest), ...file }));
    undersized.writeUInt32LE(1, undersized.indexOf(Buffer.from('PK\x01\x02')) + 24);
    await assert.rejects(readSample(undersized), /size|bytes/);
    const tooLarge = Buffer.from(sample);
    tooLarge.writeUInt16LE(8, header + 10);
    tooLarge.writeUInt32LE(64 * 1024 * 1024, header + 24);
    await assert.rejects(readSample(tooLarge), /archive limits/);
    const many = Object.fromEntries(Array.from({ length: 513 }, (_, n) => ['file' + n, encode(0)]));
    await assert.rejects(readSample(zipSync(many)), /archive limits/);
  });
});
