import { api, badge, bytes, el, empty, field, notice, panel, stamp, table } from './dom.mjs';

function mergedTable(result) {
  const rows = result.merged.map(item => [
    item.slot,
    el('code', {}, item.path),
    bytes(item.size),
    stamp(item.sha256)
  ]);
  return rows.length
    ? table(['补齐槽位', '交付路径', '体积', '核对摘要'], rows)
    : empty('候选构建实物已齐全，本次没有需要写入的文件。');
}

export function volumePanel(context, audit) {
  const output = el('div', { className: 'flow' });
  const picker = el('input', {
    name: 'volume',
    required: true,
    placeholder: '补充卷在本机的目录位置',
    style: 'min-width:24rem'
  });
  const submit = el('button', { className: 'button primary', type: 'submit' }, '并入补充卷');
  const form = el('form', { className: 'toolbar' },
    field('补充卷目录（含 manifest.json 与 public/）', picker),
    submit
  );

  const historyRows = audit.volumes?.length ? table(
    ['次序', '时间', '补齐槽位', '跳过已齐槽位', '卷文件数', '卷清单指纹'],
    audit.volumes.map(row => [
      row.sequence,
      new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(row.recorded)),
      row.merged.map(item => item.slot).join('、') || '—',
      (row.skipped ?? []).length,
      row.volume?.files ?? '—',
      stamp(row.volume?.manifest)
    ])
  ) : empty('尚无补充卷并入记录。');

  form.addEventListener('submit', event => {
    event.preventDefault();
    context.perform(async () => {
      if (!picker.reportValidity()) {
        return;
      }
      submit.disabled = true;
      try {
        const result = await api('cases/' + context.id + '/supplement', { volume: picker.value.trim() });
        output.replaceChildren(
          el('p', {}, result.unchanged ? '补充卷核对通过，候选实物已齐全，未改写文件。' : '补充卷已并入，缺件按经核对的实际字节补齐。'),
          mergedTable(result),
          el('p', { className: 'muted' }, '并入后采集指纹：' + result.pairId.slice(0, 12))
        );
        notice('补充卷核对完成，入口准入已按新证据重算');
        await context.refresh();
      } finally {
        submit.disabled = false;
      }
    });
  });

  return panel('补充卷并入',
    el('p', { className: 'muted' },
      '仅接受与本次候选构建同一次构建、清单逐字段一致且自身完好的补充卷；' +
      '同路径字节冲突或另一轮重建的同名同尺寸文件都会被拒绝，整批继续按缺证处理。'),
    form,
    output,
    el('h3', {}, '并入记录'),
    historyRows
  );
}
