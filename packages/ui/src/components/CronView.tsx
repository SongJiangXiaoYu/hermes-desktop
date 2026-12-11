import { useState } from 'react';
import { IconClock, IconOk, IconWarn } from './Icons.js';

export interface CronTaskRow {
  id: string;
  name: string;
  expression: string;
  /** Core 解析出来的人类可读描述 */
  description?: string;
  prompt: string;
  provider: string;
  model: string;
  channel: string;
  enabled: boolean;
  lastRunAt?: number;
  lastStatus: string;
  lastSummary: string;
  runCount: number;
}

export interface PushChannelRow {
  id: string;
  label: string;
  available: boolean;
}

const timeText = (ts?: number): string => {
  if (!ts) return '未运行过';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
};

export function CronView(props: {
  tasks: CronTaskRow[];
  channels: PushChannelRow[];
  onCreate: (input: { name: string; expression: string; prompt: string; channel: string }) => void;
  onToggle: (id: string, enabled: boolean) => void;
  onRun: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState({ name: '', expression: '0 9 * * *', prompt: '', channel: 'tray' });

  const create = () => {
    if (!draft.name.trim() || !draft.prompt.trim()) return;
    props.onCreate({
      name: draft.name.trim(),
      expression: draft.expression.trim(),
      prompt: draft.prompt.trim(),
      channel: draft.channel
    });
    setDraft({ name: '', expression: '0 9 * * *', prompt: '', channel: 'tray' });
    setCreating(false);
  };

  return (
    <div className='view memory'>
      <div className='vhead'>
        <div className='vtitle'>定时</div>
        <div className='vsub'>
          到点自动执行,完成后按所选通道推送给你。Core 常驻后台,不用开着窗口。
        </div>
      </div>

      <div className='mrow'>
        <button className='mbtn' onClick={() => setCreating((v) => !v)}>新建定时任务</button>
      </div>

      {creating ? (
        <section className='mcard'>
          <h4><IconClock size={13} />新建定时任务</h4>
          <div className='crow2'>
            <input
              className='minput'
              value={draft.name}
              placeholder='任务名称'
              onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
            />
            <input
              className='minput mono'
              value={draft.expression}
              placeholder='cron 表达式:分 时 日 月 周'
              onChange={(e) => setDraft((d) => ({ ...d, expression: e.target.value }))}
            />
            <select
              className='msel'
              value={draft.channel}
              onChange={(e) => setDraft((d) => ({ ...d, channel: e.target.value }))}
            >
              {props.channels.map((c) => (
                <option key={c.id} value={c.id} disabled={!c.available}>{c.label}</option>
              ))}
            </select>
          </div>
          <textarea
            className='mtextarea mt'
            value={draft.prompt}
            placeholder='触发后交给模型的提示词,例如:巡检一下项目状态并汇报'
            onChange={(e) => setDraft((d) => ({ ...d, prompt: e.target.value }))}
          />
          <div className='mfoot'>
            <span className='mwarn-hint'>表达式 5 段:分钟 小时 日 月 星期。例:0 9 * * 1-5 = 工作日 9 点</span>
            <div className='sp' />
            <button className='mbtn ghost' onClick={() => setCreating(false)}>取消</button>
            <button className='mbtn' onClick={create}>创建</button>
          </div>
        </section>
      ) : null}

      {props.tasks.length === 0 ? (
        <div className='vempty'>还没有定时任务。新建一个,到点它会自己跑。</div>
      ) : (
        <div className='mlist'>
          {props.tasks.map((t) => (
            <section className={'mcard skill' + (t.enabled ? '' : ' off')} key={t.id}>
              <div className='skhead'>
                <div className='skname'>{t.name}</div>
                <span className='skbadge'>{t.channel === 'desktop' ? '桌面通知' : t.channel === 'gateway' ? '网关通道' : '托盘角标'}</span>
                {t.enabled ? null : <span className='skbadge off'>已停用</span>}
                <span className='skhit'>已执行 {t.runCount} 次</span>
              </div>

              <div className='skdesc'>
                <span className='crmono'>{t.expression}</span>
                {t.description ? <span className='crdim'> · {t.description}</span> : null}
              </div>

              <div className='skdesc mt'>
                上次:{timeText(t.lastRunAt)}
                {t.lastStatus ? (
                  <span className={'crstate ' + t.lastStatus}>
                    {t.lastStatus === 'ok' ? '成功' : '失败'}
                  </span>
                ) : null}
              </div>

              {t.lastSummary ? <pre className='skbody'>{t.lastSummary}</pre> : null}

              <div className='skfoot'>
                <button className='skbtn' onClick={() => props.onRun(t.id)}>立即执行</button>
                <button className='skbtn' onClick={() => props.onToggle(t.id, !t.enabled)}>
                  {t.enabled ? '停用' : '启用'}
                </button>
                <button className='skbtn danger' onClick={() => props.onDelete(t.id)}>删除</button>
                <div className='sp' />
                <span className='skpath'>{t.provider}</span>
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
