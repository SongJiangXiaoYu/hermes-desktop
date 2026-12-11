import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { IconChevron, IconHand, IconShield, IconBang, IconOk } from './Icons.js';

export type PermissionLevel = 'ask' | 'smart' | 'allow';

const OPTIONS: Array<{
  id: PermissionLevel;
  label: string;
  summary: string;
  Icon: (p: { size?: number }) => JSX.Element;
}> = [
  {
    id: 'ask',
    label: '主动询问',
    summary: '每一步都先问你，包括只读操作。最谨慎。',
    Icon: IconHand
  },
  {
    id: 'smart',
    label: '智能授权',
    summary: '只读自动放行，写文件、执行命令前问一句。推荐。',
    Icon: IconShield
  },
  {
    id: 'allow',
    label: '始终授权',
    summary: '需要确认的操作也自动放行，危险命令仍会强制确认。',
    Icon: IconBang
  }
];

const DISCLAIMER = `选择「始终授权」后，Agent 在需要确认的操作上会自动放行，不再逐次询问。这包括读写工作区文件、执行普通命令、访问网络等。危险命令（删除、系统级写入）仍会强制确认。

请确认你信任当前的工作目录与 Agent 的行为，并对它可能产生的后果负责。`;

/** 对话框里的权限选择:胶囊按钮 + 三档下拉,切「始终授权」弹免责声明。 */
export function PermissionPicker(props: {
  value: PermissionLevel;
  onChange: (level: PermissionLevel) => void;
}) {
  const [open, setOpen] = useState(false);
  const [disclaimer, setDisclaimer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const current = OPTIONS.find((o) => o.id === props.value) ?? OPTIONS[1]!;
  const CurrentIcon = current.Icon;

  const toggle = (): void => {
    if (!open) {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 6, left: Math.min(r.left, window.innerWidth - 300) });
    }
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onScroll = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [open]);

  const pick = (id: PermissionLevel): void => {
    setOpen(false);
    if (id === props.value) return;
    if (id === 'allow') {
      setDisclaimer(true);
      return;
    }
    props.onChange(id);
  };

  const confirmAllow = (): void => {
    setDisclaimer(false);
    props.onChange('allow');
  };

  return (
    <div className='ppick' ref={ref}>
      <button ref={btnRef} className='ppick-btn' onClick={toggle} aria-haspopup='listbox' aria-expanded={open} title='权限级别'>
        <CurrentIcon size={14} />
        <span>{current.label}</span>
        <IconChevron size={11} />
      </button>

      {open && pos ? (
        <div className='ppick-pop' role='listbox' style={{ position: 'fixed', top: pos.top, left: pos.left }}>
          {OPTIONS.map((o) => {
            const active = o.id === props.value;
            const OIcon = o.Icon;
            return (
              <button
                key={o.id}
                className={'ppick-item' + (active ? ' on' : '')}
                role='option'
                aria-selected={active}
                onClick={() => pick(o.id)}
              >
                <OIcon size={15} />
                <span className='ppick-main'>
                  <span className='ppick-label'>{o.label}</span>
                  <span className='ppick-summary'>{o.summary}</span>
                </span>
                {active ? <IconOk size={13} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {disclaimer ? (
        <div className='modal-overlay' role='dialog' aria-modal='true'>
          <div className='modal'>
            <div className='modal-title'>开启「始终授权」</div>
            <div className='modal-body'>{DISCLAIMER}</div>
            <div className='modal-actions'>
              <button className='skbtn' disabled={busy} onClick={() => setDisclaimer(false)}>取消</button>
              <button className='mbtn danger' disabled={busy} onClick={() => { setBusy(true); confirmAllow(); }}>
                我已知晓，确认开启
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
