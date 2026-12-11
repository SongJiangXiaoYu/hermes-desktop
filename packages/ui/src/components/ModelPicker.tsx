import { useEffect, useRef, useState } from 'react';
import { IconChevron, IconOk } from './Icons.js';
import { modelTag, modelHint } from './settingsModel.js';

export interface ModelOption {
  /** provider id */
  id: string;
  /** provider 显示名 */
  label: string;
  /** 该 provider 的模型清单;为空表示让用户自己填 */
  models: string[];
}

/**
 * 模型选择器(放在对话框里,参考 Kimi 的模型选择交互)。
 *
 * 下拉用 fixed 定位锚到按钮,避免在滚动容器里展开时把页面顶得乱跳。
 */
export function ModelPicker(props: {
  options: ModelOption[];
  provider: string;
  model: string;
  /** 当前是否为默认模型(显示「默认」小标) */
  isDefault?: boolean;
  onChange: (provider: string, model: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [customFor, setCustomFor] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState('');
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const toggle = (): void => {
    if (!open) {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    }
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    // 滚动/缩放时直接收起,避免 fixed 定位错位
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

  const currentLabel = props.options.length === 0
    ? '未配置模型'
    : (props.model || '选择模型');

  return (
    <div className='mpick' ref={ref}>
      <button
        ref={btnRef}
        className='tg mpick-btn'
        title={props.options.length === 0 ? '去设置里配置模型' : '切换模型'}
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup='listbox'
      >
        <span className='md' />
        <span className='mpick-name'>{currentLabel}</span>
        {props.isDefault && props.options.length > 0 ? <span className='mpick-default'>默认</span> : null}
        <IconChevron size={11} />
      </button>

      {open && pos ? (
        <div className='mpick-pop' role='listbox' style={{ position: 'fixed', top: pos.top, right: pos.right }}>
          {props.options.length === 0 ? (
            <div className='mpick-empty-block'>
              <div className='mpick-empty-title'>还没有已配置的模型</div>
              <div className='mpick-empty-hint'>先去「设置 → 模型」填一个 API Key，之后就能在这里直接切换。</div>
            </div>
          ) : (
            props.options.map((o) => (
              <div className='mpick-group' key={o.id}>
                <div className='mpick-head'>{o.label}</div>
                {o.models.length ? (
                  o.models.map((m) => {
                    const active = o.id === props.provider && m === props.model;
                    return (
                      <button
                        key={m}
                        className={'mpick-item' + (active ? ' on' : '')}
                        role='option'
                        aria-selected={active}
                        onClick={() => { props.onChange(o.id, m); setOpen(false); }}
                      >
                        <span className='mpick-item-main'>
                          <span className='mpick-item-name'>{m}</span>
                          <span className='mpick-item-hint'>{modelHint(m)}</span>
                        </span>
                        <span className='mpick-item-tag'>{modelTag(m)}</span>
                        {active ? <IconOk size={13} /> : null}
                      </button>
                    );
                  })
                ) : (
                  <div className='mpick-empty'>没有匹配的模型</div>
                )}

                {customFor === o.id ? (
                  <div className='mpick-custom'>
                    <input
                      className='minput'
                      autoFocus
                      value={draftModel}
                      placeholder='输入模型 id'
                      onChange={(e) => setDraftModel(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && draftModel.trim()) {
                          props.onChange(o.id, draftModel.trim());
                          setOpen(false);
                        }
                        if (e.key === 'Escape') setCustomFor(null);
                      }}
                    />
                    <button
                      className='skbtn'
                      disabled={!draftModel.trim()}
                      onClick={() => { props.onChange(o.id, draftModel.trim()); setOpen(false); }}
                    >
                      用它
                    </button>
                  </div>
                ) : (
                  <button className='mpick-custom-link' onClick={() => { setCustomFor(o.id); setDraftModel(''); }}>
                    自定义模型…
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
