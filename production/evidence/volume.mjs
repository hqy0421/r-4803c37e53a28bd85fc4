import { lstat, readdir, readFile, writeFile, rename, mkdir, rm } from 'node:fs/promises';
import { join, resolve, basename, dirname } from 'node:path';
import { canonical, digest, ordered } from './contract.mjs';
import { collectBuild } from './collect.mjs';
import { DecisionError } from '../review/decisions.mjs';

function volumeFault(code, details = {}) {
  return { code, ...details };
}

function reject(code, message, details = {}) {
  throw new DecisionError(code, message, details);
}

async function resolveVolumeDirectory(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DecisionError('volume-path', '需要补充卷在本机的目录位置');
  }
  const trimmed = value.trim();
  if (trimmed.length > 4096) {
    throw new DecisionError('volume-path', '补充卷目录位置过长');
  }
  const directory = resolve(trimmed);
  let stat;
  try {
    stat = await lstat(directory);
  } catch {
    reject('volume-path', '找不到这份补充卷目录');
  }
  if (!stat.isDirectory()) {
    reject('volume-path', '补充卷位置必须是目录');
  }
  return directory;
}

// 卷目录须为标准构建布局：manifest.json 加 public/，且范围内只有普通文件。
async function assertVolumeShape(directory) {
  let manifestStat;
  let publicStat;
  try {
    manifestStat = await lstat(join(directory, 'manifest.json'));
    publicStat = await lstat(join(directory, 'public'));
  } catch {
    reject('volume-shape', '补充卷缺少 manifest.json 或 public 目录');
  }
  if (!manifestStat.isFile() || !publicStat.isDirectory()) {
    reject('volume-shape', '补充卷布局不符合构建卷格式');
  }
  const pending = ['public'];
  while (pending.length) {
    const prefix = pending.pop();
    let rows;
    try {
      rows = await readdir(join(directory, prefix), { withFileTypes: true });
    } catch {
      reject('volume-shape', '补充卷目录无法读取');
    }
    for (const row of rows) {
      const rel = join(prefix, row.name);
      if (row.isDirectory()) {
        pending.push(rel);
        continue;
      }
      if (!row.isFile()) {
        reject('volume-shape', '补充卷仅接受普通文件', { path: rel });
      }
    }
  }
}

// 补充卷必须与候选构建出自同一次构建：清单逐字段一致（资料集、入口、槽位声明全同）。
function assertSameBuild(candidate, volume) {
  if (candidate.manifest.collection !== volume.manifest.collection) {
    reject('volume-build-mismatch', '补充卷属于另一次构建，资料集不同', {
      expected: candidate.manifest.collection,
      observed: volume.manifest.collection
    });
  }
  const definition = side => ({
    collection: side.manifest.collection,
    entries: ordered(side.manifest.entries.keys()).map(id => side.manifest.entries.get(id)),
    assets: ordered(side.manifest.assets.keys()).map(id => side.manifest.assets.get(id))
  });
  if (canonical(definition(candidate)) !== canonical(definition(volume))) {
    reject('volume-build-mismatch', '补充卷清单与本次候选构建不一致，不能填补本次缺件');
  }
}

// 卷自身必须完好：清单声明的每个文件都在盘，且尺寸与摘要都与实物相符；不接受清单外文件。
function assertVolumeIntact(volume) {
  const faults = [];
  for (const id of ordered(volume.facts.keys())) {
    const fact = volume.facts.get(id);
    if (fact.issues.length) {
      faults.push(volumeFault('volume-intact', { slot: id, path: fact.path, reasons: fact.issues }));
    }
  }
  for (const path of volume.extras) {
    faults.push(volumeFault('volume-loose', { path }));
  }
  if (faults.length) {
    throw new DecisionError('volume-intact', '补充卷自身存在缺口或清单外文件，整批仍按缺证处理', faults);
  }
}

// 同一路径两个卷都带"有效实物"时，字节必须完全一致；尺寸相同而摘要不同也不得任选其一。
// 候选侧盘上字节与清单声明不符（错装/长度不符）属于缺证，按缺件处理，不在此列。
export function assertOverlapAgrees(candidate, volume) {
  const conflicts = [];
  for (const id of ordered(volume.facts.keys())) {
    const volumeFact = volume.facts.get(id);
    const volumeFile = volume.files.get(volumeFact.path);
    const candidateFact = candidate.facts.get(id);
    const candidateFile = candidateFact && candidate.files.get(candidateFact.path);
    if (!candidateFile || !volumeFile) {
      continue;
    }
    const candidateValid = candidateFile.sha256 === candidateFact.declared.sha256 &&
      candidateFile.size === candidateFact.declared.size;
    if (!candidateValid) {
      continue;
    }
    if (candidateFile.sha256 !== volumeFile.sha256 || candidateFile.size !== volumeFile.size) {
      conflicts.push(volumeFault('volume-byte-conflict', {
        slot: id,
        path: volumeFact.path,
        candidate: { size: candidateFile.size, sha256: candidateFile.sha256 },
        supplement: { size: volumeFile.size, sha256: volumeFile.sha256 }
      }));
    }
  }
  if (conflicts.length) {
    throw new DecisionError('volume-byte-conflict', '两个卷对同一路径报告了不同字节，不得任选其一', conflicts);
  }
}

// 只补齐候选侧声明却缺有效实物的槽位；另一轮重建里同名同尺寸的文件因清单校验已被挡在外面。
function planFills(candidate, volume) {
  const fills = [];
  const alreadyComplete = [];
  for (const id of ordered(candidate.facts.keys())) {
    const fact = candidate.facts.get(id);
    const candidateFile = candidate.files.get(fact.path);
    const observed = candidateFile &&
      candidateFile.sha256 === fact.declared.sha256 &&
      candidateFile.size === fact.declared.size;
    if (observed) {
      alreadyComplete.push(id);
      continue;
    }
    const source = volume.files.get(fact.path);
    if (!source) {
      throw new DecisionError('volume-incomplete', '补充卷未覆盖全部缺件，整批仍按缺证处理', [
        volumeFault('volume-incomplete', { slot: id, path: fact.path })
      ]);
    }
    if (source.sha256 !== fact.declared.sha256 || source.size !== fact.declared.size) {
      throw new DecisionError('volume-byte-conflict', '补充卷实物与候选清单声明不符，不能填补', [
        volumeFault('volume-byte-conflict', { slot: id, path: fact.path })
      ]);
    }
    fills.push({
      slot: id,
      path: fact.path,
      size: source.size,
      sha256: source.sha256,
      replace: Boolean(candidateFile)
    });
  }
  return { fills, alreadyComplete };
}

async function applyFills(candidateDirectory, fills, volumeDirectory) {
  const publicRoot = join(candidateDirectory, 'public');
  const staged = [];
  const backups = [];
  try {
    for (const fill of fills) {
      const target = join(publicRoot, fill.path);
      // 目标若已有"有效实物"则绝不覆盖；只允许替换与清单不符的错装实物（缺证）。
      let incumbent = null;
      try {
        incumbent = await lstat(target);
      } catch {
        incumbent = null;
      }
      if (incumbent && !incumbent.isFile()) {
        reject('volume-shape', '候选路径不是普通文件，拒绝写入', [
          volumeFault('volume-shape', { slot: fill.slot, path: fill.path })
        ]);
      }
      const stamp = digest(Buffer.from(fill.path)).slice(0, 12);
      const destination = join(dirname(target), '.' + basename(target) + '.volume-' + stamp);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(destination, await readFile(join(volumeDirectory, 'public', fill.path)));
      staged.push({ destination, target });
      if (incumbent) {
        const backup = join(dirname(target), '.' + basename(target) + '.backup-' + stamp);
        await rename(target, backup);
        backups.push({ backup, target });
      }
    }
    for (const item of staged) {
      await rename(item.destination, item.target);
    }
    // 新实物就位后再清理旧错装字节。
    for (const item of backups) {
      await rm(item.backup, { force: true });
    }
  } catch (error) {
    for (const item of staged) {
      await rm(item.destination, { force: true });
    }
    // 回滚已被替换的旧文件，保证失败时候选目录维持原状。
    for (const item of [...backups].reverse()) {
      try {
        await lstat(item.target);
      } catch {
        await rename(item.backup, item.target);
      }
    }
    throw error;
  }
}

async function readVolume(volumeDirectory) {
  try {
    return await collectBuild(volumeDirectory);
  } catch (error) {
    if (error instanceof DecisionError) {
      throw error;
    }
    reject('volume-shape', '补充卷清单或实物无法读取');
  }
}

export async function planSupplement(candidateDirectory, volumeDirectory) {
  const [candidate, volume] = await Promise.all([
    collectBuild(candidateDirectory),
    readVolume(volumeDirectory)
  ]);
  assertSameBuild(candidate, volume);
  assertVolumeIntact(volume);
  assertOverlapAgrees(candidate, volume);
  const { fills, alreadyComplete } = planFills(candidate, volume);
  return { candidate, volume, fills, alreadyComplete };
}

function volumeIdentity(volume) {
  return digest(Buffer.from(canonical({
    collection: volume.manifest.collection,
    assets: ordered(volume.manifest.assets.keys()).map(id => volume.manifest.assets.get(id)),
    entries: ordered(volume.manifest.entries.keys()).map(id => volume.manifest.entries.get(id))
  })));
}

// 取证员把一份完好的补充卷并入本次候选构建。任何一条校验不过都不写入候选目录。
export async function mergeSupplement(candidateDirectory, input) {
  const volumeDirectory = await resolveVolumeDirectory(input?.volume);
  if (resolve(volumeDirectory) === resolve(candidateDirectory)) {
    reject('volume-path', '补充卷不能是候选构建目录本身');
  }
  await assertVolumeShape(volumeDirectory);
  const plan = await planSupplement(candidateDirectory, volumeDirectory);
  const receipt = {
    directory: volumeDirectory,
    manifest: volumeIdentity(plan.volume),
    files: plan.volume.files.size
  };
  if (!plan.fills.length) {
    return { merged: [], skipped: plan.alreadyComplete, volume: receipt, unchanged: true };
  }
  await applyFills(candidateDirectory, plan.fills, volumeDirectory);
  // 并入后重新采集，确认读者入口取到的就是经核对的实际字节。
  const refreshed = await collectBuild(candidateDirectory);
  const stillMissing = [];
  for (const id of ordered(refreshed.facts.keys())) {
    const fact = refreshed.facts.get(id);
    if (fact.issues.length) {
      stillMissing.push(volumeFault('volume-incomplete', { slot: id, path: fact.path, reasons: fact.issues }));
    }
  }
  if (stillMissing.length) {
    throw new DecisionError('volume-incomplete', '补齐后候选构建仍有缺证', stillMissing);
  }
  return { merged: plan.fills, skipped: plan.alreadyComplete, volume: receipt, unchanged: false };
}
