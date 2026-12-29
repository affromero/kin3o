import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { zipSync } from 'fflate';
import { fromBufferPromise, type Entry, type ZipFile } from 'yauzl';
import { validateLottie } from './validator.js';
import { validateStateMachine } from './state-machine-validator.js';

export interface PackageOptions {
  animations: Array<{ id: string; data: object }>;
  stateMachine?: { id: string; data: object };
}

const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_ENTRY = 16 * 1024 * 1024;
const MAX_CONTENTS = 64 * 1024 * 1024;
const MAX_ENTRIES = 512;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 255
    || /[/\\:\x00-\x1f\x7f]/.test(id) || Buffer.from(id).toString() !== id
    || ['.', '..', '__proto__', 'constructor', 'prototype'].includes(id)) {
    throw new Error('Invalid dotLottie ID');
  }
}

function ids(items: unknown, kind: string): string[] {
  if (!Array.isArray(items) || items.length >= MAX_ENTRIES) {
    throw new Error('Invalid dotLottie ' + kind);
  }
  const seen = new Set<string>();
  return items.map(item => {
    if (!record(item)) throw new Error('Invalid dotLottie ' + kind);
    const id = item.id;
    validId(id);
    if (seen.has(id.normalize())) throw new Error('Duplicate dotLottie ID in ' + kind);
    seen.add(id.normalize());
    return id;
  });
}

function checkBudget(count: number, size: number, total: number): void {
  if (count > MAX_ENTRIES || !Number.isSafeInteger(size) || size < 0
    || size > MAX_ENTRY || total > MAX_CONTENTS) {
    throw new Error('dotLottie exceeds archive limits');
  }
}

type AddFile = (path: string, bytes: Buffer) => void;

// Only move embedded images. Leave links and precompositions as supplied.
function withImages(animation: object, add: AddFile): object {
  if (!record(animation) || !Array.isArray(animation.assets)) return animation;
  const assets = animation.assets.map((asset: unknown) => {
    if (!record(asset) || typeof asset.p !== 'string') return asset;
    const image = /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,/i.exec(asset.p);
    if (!image) return asset;
    validId(asset.id);
    const encoded = asset.p.slice(image[0].length);
    if (encoded.length > Math.ceil(MAX_ENTRY / 3) * 4) throw new Error('Image exceeds archive limits');
    const bytes = Buffer.from(encoded, 'base64');
    const canonical = bytes.toString('base64');
    if (!bytes.length || (encoded !== canonical && encoded !== canonical.replace(/=+$/, ''))) {
      throw new Error('Invalid embedded image');
    }
    const extension = image[1]!.toLowerCase().replace('svg+xml', 'svg');
    const name = asset.id.normalize() + '.' + extension;
    add('i/' + name, bytes);
    return { ...asset, p: name, u: '/i/', e: 0 };
  });
  return { ...animation, assets };
}

export async function packageDotLottie(options: PackageOptions): Promise<Buffer> {
  const animations = ids(options.animations, 'animations');
  if (!animations.length) throw new Error('Expected at least one animation');
  const machine = options.stateMachine;
  if (machine) {
    validId(machine.id);
    const result = validateStateMachine(machine.data, animations);
    if (!result.valid) throw new Error('Invalid state machine: ' + result.errors.join(', '));
  }
  const files = new Map<string, Buffer>();
  let total = 0;
  const add: AddFile = (path, bytes) => {
    const previous = files.get(path);
    if (previous?.equals(bytes)) return;
    if (previous) throw new Error('Conflicting dotLottie assets');
    total += bytes.length;
    checkBudget(files.size + 1, bytes.length, total);
    files.set(path, bytes);
  };
  const json = (path: string, data: object) => add(path, Buffer.from(JSON.stringify(data)));
  json('manifest.json', {
    version: '2',
    generator: 'kin3o',
    animations: animations.map(id => ({ id })),
    ...(machine && { stateMachines: [{ id: machine.id }] }),
  });
  for (const { id, data } of options.animations) {
    const result = validateLottie(data);
    if (!result.valid) throw new Error('Invalid animation: ' + result.errors.join(', '));
    json('a/' + id + '.json', withImages(data, add));
  }
  if (machine) json('s/' + machine.id + '.json', machine.data);
  const archive = zipSync(Object.fromEntries(files));
  if (archive.length > MAX_ARCHIVE) throw new Error('dotLottie exceeds archive limits');
  return Buffer.from(archive);
}

export async function writeDotLottie(outputPath: string, options: PackageOptions): Promise<void> {
  const buffer = await packageDotLottie(options);
  writeFileSync(outputPath, buffer);
}

// Read a bounded snapshot from the same handle we checked, even if the file changes.
function readArchive(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_ARCHIVE) throw new Error('Invalid dotLottie file or size');
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw new Error('Truncated dotLottie archive');
      offset += read;
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

async function readEntry(zip: ZipFile, entry: Entry): Promise<Buffer> {
  const header = await zip.readLocalFileHeaderPromise(entry);
  if (!header.fileName.equals(entry.fileNameRaw) || header.compressionMethod !== entry.compressionMethod
    || header.generalPurposeBitFlag !== entry.generalPurposeBitFlag) {
    throw new Error('Inconsistent dotLottie entry');
  }
  const bytes = Buffer.alloc(entry.uncompressedSize);
  let offset = 0;
  const stream = await zip.openReadStreamPromise(entry);
  for await (const chunk of stream) {
    if (offset + chunk.length > bytes.length) throw new Error('Invalid dotLottie entry size');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== bytes.length || crc32(bytes) !== entry.crc32) throw new Error('Corrupt dotLottie entry');
  return bytes;
}

async function readDocuments(path: string): Promise<Map<string, Buffer>> {
  const zip = await fromBufferPromise(readArchive(path), { strictFileNames: true, validateEntrySizes: true });
  const documents = new Map<string, Buffer>();
  const seen = new Set<string>();
  let total = 0;
  try {
    checkBudget(zip.entryCount, 0, 0);
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const key = name.replace(/\/$/, '').normalize();
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      if (!entry.canDecodeFileData() || (mode && mode !== 0x8000 && mode !== 0x4000)
        || /[\\:\x00-\x1f\x7f]/.test(name) || key.split('/').some(part => !part || part === '.' || part === '..')
        || seen.has(key)) {
        throw new Error('Unsafe or duplicate dotLottie entry');
      }
      seen.add(key);
      total += entry.uncompressedSize;
      checkBudget(seen.size, entry.uncompressedSize, total);
      const bytes = await readEntry(zip, entry);
      if (name === 'manifest.json' || /^(a|animations|s)\/[^/]+\.json$/.test(name)) {
        documents.set(name, bytes);
      }
    }
  } finally {
    zip.close();
  }
  return documents;
}

export async function readDotLottie(filePath: string): Promise<{
  animations: Record<string, object>;
  stateMachine?: object;
}> {
  const docs = await readDocuments(filePath);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function document(name: string): Record<string, unknown> {
    const bytes = docs.get(name);
    if (!bytes) throw new Error('Missing dotLottie document: ' + name);
    docs.delete(name);
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!record(value)) throw new Error('Invalid dotLottie document: ' + name);
    return value;
  }

  const manifest = document('manifest.json');
  if (manifest.version !== '1' && manifest.version !== '2') throw new Error('Unsupported dotLottie version');
  const directory = manifest.version === '1' ? 'animations/' : 'a/';
  const animationIds = ids(manifest.animations, 'animations');
  if (!animationIds.length) throw new Error('Expected at least one animation');
  const animations: Record<string, object> = {};
  for (const id of animationIds) animations[id] = document(directory + id + '.json');
  let stateMachine: object | undefined;
  if (manifest.version === '2' && manifest.stateMachines !== undefined) {
    for (const id of ids(manifest.stateMachines, 'state machines')) {
      const machine = document('s/' + id + '.json');
      stateMachine ??= machine;
    }
  }
  if (docs.size) throw new Error('Unlisted dotLottie document');
  return { animations, stateMachine };
}
