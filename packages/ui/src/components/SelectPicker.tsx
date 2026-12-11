import { useEffect, useRef, useState } from 'react';
import { IconChevron, IconOk } from './Icons.js';

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

/**
 * 自定义下拉选择器 —— 替代原生 <select> 的丑陋系统弹窗。
 * 下拉用 fixed 定位锚到按钮,不撑开布局、不引起父容器滚动。
 */
export function SelectPicker(props: {
  options: SelectOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  full?: boolean;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const current = props.options.find((o) => o.value === props.value);

  const toggle = (): void => {
    if (props.disabled) return;
    if (!open) {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) {
        setPos({ top: r.bottom + 6, left: r.left, width: r.width });
      }
    }
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className={'selpick' + (props.full ? ' full' : '')} ref={ref}>
      <button
        ref={btnRef}
        type='button'
        className='selpick-btn'
        disabled={props.disabled}
        onClick={toggle}
        aria-haspopup='listbox'
        aria-expanded={open}
      >
        <span className='selpick-value'>{current?.label ?? props.placeholder ?? '请选择'}</span>
        <IconChevron size={12} />
      </button>
      {open && pos ? (
        <div
          className='selpick-pop'
          role='listbox'
          style={{ position: 'fixed', top: pos.top, left: pos.left, minWidth: pos.width }}
        >
          <div className='selpick-list'>
            {props.options.map((o) => {
              const active = o.value === props.value;
              return (
                <button
                  type='button'
                  key={o.value}
                  className={'selpick-item' + (active ? ' on' : '')}
                  role='option'
                  aria-selected={active}
                  onClick={() => { props.onChange(o.value); setOpen(false); }}
                >
                  <span className='selpick-item-main'>
                    <span className='selpick-item-label'>{o.label}</span>
                    {o.hint ? <span className='selpick-item-hint'>{o.hint}</span> : null}
                  </span>
                  {active ? <IconOk size={13} /> : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
