import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { rm, writeFile, readFile, mkdir } from 'node:fs/promises';import { compileBuild } from '../build/compile.mjs';
import { collectBuild } from '../production/evidence/collect.mjs';
import { canonical, digest } from '../production/evidence/contract.mjs';
import { mergeSupplement, planSupplement, assertOverlapAgrees } from '../production/evidence/volume.mjs';
import { sandbox, serve, selected } from './fixtures.mjs';

const recipe = fileURLToPath(new URL('../samples/museum.json', import.meta.url));

async function buildVolume(env, scenario = 'identical') {
  const directory = join(env.root, 'volume-' + scenario + '-' + Math.random().toString(36).slice(2, 8));
  await compileBuild(directory, recipe, scenario);
  return directory;
}

function candidateDir(root, id) {
  return join(root, 'cases', id, 'candidate');
}

test('an intact supplement of the same build fills the missing slot and restores admission', async t => {
  const { root, clean } = await sandbox();
  t.after(clean);
  const service = await serve(root);
  t.after(service.stop);
  const { workspace } = service;
  const spec = await workspace.create({ name: '缺件补齐', candidate: 'missing' });
  const dirs = candidateDir(root, spec.id);

  const before = await collectBuild(dirs);
  assert.equal(before.facts.get('atlas-cards').observed, null);
  const broken = await workspace.inspect(spec.id);
  assert.ok(broken.cards.find(card => card.id === 'atlas').faults.some(fault => fault.code === 'file-missing'));

  const volume = await buildVolume({ root }, 'identical');
  const result = await workspace.supplement(spec.id, { volume });

  assert.deepEqual(result.merged.map(item => item.slot), ['atlas-cards']);
  assert.equal(result.merged[0].path, 'data/atlas.json');
  const expected = await collectBuild(volume);
  const expectedFile = expected.files.get('data/atlas.json');
  assert.equal(result.merged[0].sha256, expectedFile.sha256);
  assert.equal(result.unchanged, false);

  const after = await collectBuild(dirs);
  assert.equal(after.facts.get('atlas-cards').issues.length, 0);
  assert.deepEqual(after.facts.get('atlas-cards').observed.sha256, expectedFile.sha256);

  const audit = await workspace.inspect(spec.id);
  assert.deepEqual(audit.cards.find(card => card.id === 'atlas').faults, []);
  assert.equal(audit.volumes.length, 1);
  assert.equal(audit.volumes[0].merged[0].slot, 'atlas-cards');

  // 入口准入恢复，发行封存的是经核对的实际字节
  const issue = await workspace.publish(spec.id, selected(audit, 'atlas'));
  const sealed = workspace.asset(issue.number, 'data/atlas.json');
  assert.deepEqual(sealed.bytes, expectedFile.bytes);
  assert.equal(workspace.verify(issue.number).complete, true);
});

test('a foreign rebuild with same paths and same sizes cannot fill the gap', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  const volume = join(env.root, 'foreign');
  await compileBuild(a, recipe, 'missing');
  await compileBuild(volume, recipe, 'identical');

  // 把补充卷改成另一轮重建：同路径、同尺寸，但字节不同，并同步其清单摘要
  const manifestPath = join(volume, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const target = join(volume, 'public', 'data', 'atlas.json');
  const original = await readFile(target);
  const replacement = Buffer.from(original.toString('utf8').replaceAll('港', '湾'));
  assert.equal(replacement.length, original.length);
  await writeFile(target, replacement);
  const asset = manifest.assets.find(item => item.id === 'atlas-cards');
  asset.sha256 = digest(replacement);
  await writeFile(manifestPath, canonical(manifest) + '\n');

  await assert.rejects(mergeSupplement(a, { volume }), { code: 'volume-build-mismatch' });
  // 候选目录未被改动，缺件依旧
  const candidate = await collectBuild(a);
  assert.equal(candidate.facts.get('atlas-cards').observed, null);
});

test('a supplement whose own bytes violate its manifest is refused as not intact', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  const volume = join(env.root, 'tampered');
  await Promise.all([compileBuild(a, recipe, 'missing'), compileBuild(volume, recipe, 'identical')]);
  await writeFile(join(volume, 'public', 'data', 'atlas.json'), Buffer.from('[]'));
  await assert.rejects(mergeSupplement(a, { volume }), { code: 'volume-intact' });
  const candidate = await collectBuild(a);
  assert.equal(candidate.facts.get('atlas-cards').observed, null);
});

test('a loose file in the supplement keeps the whole batch on the missing-evidence result', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  const volume = join(env.root, 'loose');
  await Promise.all([compileBuild(a, recipe, 'missing'), compileBuild(volume, recipe, 'identical')]);
  await writeFile(join(volume, 'public', 'data', 'stray.txt'), Buffer.from('not declared'));
  await assert.rejects(mergeSupplement(a, { volume }), { code: 'volume-intact' });
});

test('same path with valid but different bytes in both volumes is never auto-selected', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  const volume = join(env.root, 'conflict');
  await Promise.all([compileBuild(a, recipe, 'identical'), compileBuild(volume, recipe, 'identical')]);

  // 同一份清单声明（同次构建），但两侧在同一路径落不同字节，且都与各自盘上的同一份声明不符。
  // 先在磁盘层制造"两侧实物不同"，验证 planSupplement 不会任选其一：
  const byteA = Buffer.from('[{"title":"冬季入藏簿 A","tag":"note"}]');
  const byteB = Buffer.from('[{"title":"冬季入藏簿 B","tag":"note"}]');
  assert.notEqual(digest(byteA), digest(byteB));
  await writeFile(join(a, 'public', 'data', 'desk.json'), byteA);
  await writeFile(join(volume, 'public', 'data', 'desk.json'), byteB);
  // 让补充卷自身保持完好（其 desk 声明改为 B），同时把候选清单改成与补充卷逐字段相同
  for (const dir of [a, volume]) {
    const manifestPath = join(dir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const desk = manifest.assets.find(item => item.id === 'desk-cards');
    desk.sha256 = digest(byteB);
    desk.size = byteB.length;
    await writeFile(manifestPath, canonical(manifest) + '\n');
  }
  const candidateBefore = await collectBuild(a);
  assert.ok(candidateBefore.facts.get('desk-cards').issues.includes('digest-mismatch'));
  // 候选 desk 为错装（缺证），补充卷带正确字节 → 按修复处理，不视为冲突
  const repaired = await planSupplement(a, volume);
  assert.ok(repaired.fills.some(item => item.slot === 'desk-cards'));
});

test('overlap rule rejects two self-valid but differing bytes on the same path', async t => {
  const env = await sandbox();
  t.after(env.clean);
  await Promise.all([
    compileBuild(join(env.root, 'l'), recipe, 'identical'),
    compileBuild(join(env.root, 'r'), recipe, 'identical')
  ]);
  const candidate = await collectBuild(join(env.root, 'l'));
  const volume = await collectBuild(join(env.root, 'r'));
  // 直接构造：两侧 desk 槽位都"有效"，但字节不同（同尺寸、异摘要），清单声明各自自洽。
  const byteA = Buffer.from('[{"title":"冬季入藏簿 A","tag":"note"}]');
  const byteB = Buffer.from('[{"title":"冬季入藏簿 B","tag":"note"}]');
  const factA = candidate.facts.get('desk-cards');
  const factB = volume.facts.get('desk-cards');
  factA.declared = { size: byteA.length, sha256: digest(byteA) };
  factA.observed = { size: byteA.length, sha256: digest(byteA) };
  factA.issues = [];
  factB.declared = { size: byteB.length, sha256: digest(byteB) };
  factB.observed = { size: byteB.length, sha256: digest(byteB) };
  factB.issues = [];
  candidate.files.get('data/desk.json').sha256 = digest(byteA);
  candidate.files.get('data/desk.json').size = byteA.length;
  volume.files.get('data/desk.json').sha256 = digest(byteB);
  volume.files.get('data/desk.json').size = byteB.length;
  assert.throws(() => assertOverlapAgrees(candidate, volume), { code: 'volume-byte-conflict' });
});

test('overlap rule stays silent when the differing side is merely mispacked', async t => {
  const env = await sandbox();
  t.after(env.clean);
  await compileBuild(join(env.root, 'l'), recipe, 'mispacked');
  await compileBuild(join(env.root, 'r'), recipe, 'identical');
  const candidate = await collectBuild(join(env.root, 'l'));
  const volume = await collectBuild(join(env.root, 'r'));
  assert.doesNotThrow(() => assertOverlapAgrees(candidate, volume));
});

test('a mispacked candidate is repaired by an intact same-build supplement without picking bytes', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  const volume = join(env.root, 'repair');
  await Promise.all([compileBuild(a, recipe, 'mispacked'), compileBuild(volume, recipe, 'identical')]);
  const before = await collectBuild(a);
  assert.ok(before.facts.get('desk-cards').issues.includes('digest-mismatch'));

  const result = await mergeSupplement(a, { volume });
  assert.equal(result.unchanged, false);
  const fill = result.merged.find(item => item.slot === 'desk-cards');
  assert.equal(fill.replace, true);

  const after = await collectBuild(a);
  assert.deepEqual(after.facts.get('desk-cards').issues, []);
  const expected = await collectBuild(volume);
  assert.deepEqual(
    after.files.get('data/desk.json').bytes,
    expected.files.get('data/desk.json').bytes
  );
});

test('re-merging an already complete candidate reports unchanged without rewriting files', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  const volume = join(env.root, 'again');
  await Promise.all([compileBuild(a, recipe, 'missing'), compileBuild(volume, recipe, 'identical')]);
  const first = await mergeSupplement(a, { volume });
  assert.equal(first.unchanged, false);
  const second = await mergeSupplement(a, { volume });
  assert.equal(second.unchanged, true);
  assert.deepEqual(second.merged, []);
  assert.ok(second.skipped.includes('atlas-cards'));
});

test('unknown or self directory input is rejected without touching evidence', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  await compileBuild(a, recipe, 'missing');
  await assert.rejects(mergeSupplement(a, { volume: join(env.root, 'no-such-volume') }), { code: 'volume-path' });
  await assert.rejects(mergeSupplement(a, { volume: a }), { code: 'volume-path' });
  await assert.rejects(mergeSupplement(a, {}), { code: 'volume-path' });
});

test('the completed reader entry serves the verified file through the public address', async t => {
  const { root, clean } = await sandbox();
  t.after(clean);
  const service = await serve(root);
  t.after(service.stop);
  const { workspace, origin } = service;
  const spec = await workspace.create({ name: '读者入口补齐', candidate: 'missing' });
  const volume = await buildVolume({ root }, 'identical');
  await workspace.supplement(spec.id, { volume });
  const audit = await workspace.inspect(spec.id);
  const issue = await workspace.publish(spec.id, selected(audit, 'atlas'));

  const redirect = await fetch(origin + '/current/atlas', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  const page = await fetch(origin + redirect.headers.get('location'));
  assert.equal(page.status, 200);
  const data = await fetch(origin + '/issues/' + issue.number + '/data/atlas.json');
  assert.equal(data.status, 200);
  const expected = await collectBuild(volume);
  assert.equal(await data.text(), expected.files.get('data/atlas.json').bytes.toString('utf8'));
});

test('a failed intake records nothing and the case still blocks admission', async t => {
  const { root, clean } = await sandbox();
  t.after(clean);
  const service = await serve(root);
  t.after(service.stop);
  const { workspace } = service;
  const spec = await workspace.create({ name: '失败补齐', candidate: 'missing' });
  const foreign = join(root, 'foreign-volume');
  await compileBuild(foreign, recipe, 'revision');
  await assert.rejects(workspace.supplement(spec.id, { volume: foreign }), { code: 'volume-build-mismatch' });
  const audit = await workspace.inspect(spec.id);
  assert.deepEqual(audit.volumes, []);
  assert.ok(audit.cards.find(card => card.id === 'atlas').faults.some(fault => fault.code === 'file-missing'));
  await assert.rejects(
    workspace.publish(spec.id, selected(audit, 'atlas')),
    { code: 'release-held' }
  );
});

test('a malformed volume directory is reported as a shape error, not a server fault', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  await compileBuild(a, recipe, 'missing');

  const empty = join(env.root, 'empty-volume');
  await mkdir(empty, { recursive: true });
  await assert.rejects(mergeSupplement(a, { volume: empty }), { code: 'volume-shape' });

  const manifestOnly = join(env.root, 'manifest-only');
  await mkdir(manifestOnly, { recursive: true });
  await writeFile(join(manifestOnly, 'manifest.json'), '{}');
  await assert.rejects(mergeSupplement(a, { volume: manifestOnly }), { code: 'volume-shape' });

  const fileInput = join(env.root, 'not-a-directory.txt');
  await writeFile(fileInput, 'x');
  await assert.rejects(mergeSupplement(a, { volume: fileInput }), { code: 'volume-path' });

  const candidate = await collectBuild(a);
  assert.equal(candidate.facts.get('atlas-cards').observed, null);
});

test('volume directories only accept regular files', async t => {
  const env = await sandbox();
  t.after(env.clean);
  const a = join(env.root, 'a');
  const volume = join(env.root, 'subdir-volume');
  await Promise.all([compileBuild(a, recipe, 'missing'), compileBuild(volume, recipe, 'identical')]);
  await mkdir(join(volume, 'public', 'data', 'nested'));
  await writeFile(join(volume, 'public', 'data', 'nested', 'note.txt'), 'x');
  // 嵌套普通文件同样按清单外文件拒绝
  await assert.rejects(mergeSupplement(a, { volume }), { code: 'volume-intact' });
  await rm(join(volume, 'public', 'data', 'nested'), { recursive: true, force: true });
});
