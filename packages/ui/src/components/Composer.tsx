import { useEffect, useRef, useState } from 'react';
import {
  IconArrowUp, IconChevron, IconFolder, IconMic, IconPlus
} from './Icons.js';
import { MentionPicker, type MentionFile, type MentionSkill } from './MentionPicker.js';
import { applyMention, detectMention } from './mention.js';
import { PermissionPicker, type PermissionLevel } from './PermissionPicker.js';

export interface ComposerProps {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  /** 会话级权限级别 */
  permission: PermissionLevel;
  onChangePermission: (level: PermissionLevel) => void;
  /** 模型选择器插槽(放在输入框内,只列已配置的模型) */
  modelSlot?: React.ReactNode;
  /** 启动页:输入框居中显示在问候语下方 */
  centered?: boolean;
  workDir?: string;
  /** 点击工作目录选择项目文件夹(返回新路径;取消返回 null) */
  onPickWorkDir?: () => Promise<string | null>;
  /** 列工作区目录(相对工作区);空串 = 根 */
  onListFiles?: (dir: string) => Promise<MentionFile[]>;
  /** 可被 @ 引用的技能 */
  skills?: MentionSkill[];
  /** 是否正在生成(显示"停止"按钮) */
  running?: boolean;
  /** 点击停止 */
  onAbort?: () => void;
}

export function Composer(props: ComposerProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const [dir, setDir] = useState('');
  const [files, setFiles] = useState<MentionFile[]>([]);
  const [loading, setLoading] = useState(false);

  /** 列目录(工作区浏览) */
  const browse = async (target: string) => {
    setDir(target);
    setLoading(true);
    try {
      setFiles((await props.onListFiles?.(target)) ?? []);
    } catch {
      setFiles([]);
    } finally {
      setLoading(false);
    }
  };

  // 打开选择器时才去列目录 —— 平时不打扰 Core
  useEffect(() => {
    if (!mention && !attachOpen) return;
    void browse(dir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mention !== null, attachOpen]);

  /** 输入里有 @ 就打开选择器 */
  const onInputChange = (el: HTMLTextAreaElement, value: string) => {
    const caret = el.selectionStart ?? value.length;
    const hit = detectMention(value, caret);
    setMention(hit ? { query: hit.query, start: hit.start } : null);
  };

  /** 选中一个引用:把 @query 换成引用文本 */
  const insertMention = (text: string) => {
    const el = ref.current;
    const caret = el?.selectionStart ?? props.value.length;
    const start = mention?.start ?? caret;
    const r = applyMention(props.value, start, caret, text);
    props.onChange(r.next);
    setMention(null);
    setAttachOpen(false);
    requestAnimationFrame(() => {
      const e2 = ref.current;
      if (!e2) return;
      e2.focus();
      e2.setSelectionRange(r.caret, r.caret);
    });
  };

  const pickerOpen = mention !== null || attachOpen;

  const autoGrow = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 180) + 'px';
  };

  // 程序化清空输入(发送后)不会触发 onChange,高度会停在旧值 —— 这里补一次
  useEffect(() => {
    autoGrow();
  }, [props.value]);

  return (
    <div className={'composer' + (props.centered ? ' centered' : '')}>
      <div className='cwrap'>
        {pickerOpen ? (
          <MentionPicker
            query={mention?.query ?? ''}
            dir={dir}
            files={files}
            skills={props.skills ?? []}
            loading={loading}
            filesOnly={attachOpen && mention === null}
            onBrowse={(d) => { void browse(d); }}
            onPick={(pick) => { insertMention(pick.text); }}
            onClose={() => { setMention(null); setAttachOpen(false); }}
          />
        ) : null}
        <div className='cbox'>
          <textarea
            ref={ref}
            className='ctext'
            value={props.value}
            rows={1}
            onChange={(e) => { props.onChange(e.target.value); autoGrow(); onInputChange(e.target, e.target.value); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); props.onSend(); }
            }}
            placeholder='输入 @ 引用插件、子 Agent、文件和文件夹'
          />
          <div className='crow'>
            <button
              className='cattach'
              title='引用工作区里的文件或文件夹'
              onClick={() => { setAttachOpen((v) => !v); }}
            >
              <IconPlus size={16} />
            </button>
            <PermissionPicker value={props.permission} onChange={props.onChangePermission} />
            <div className='sp' />
            {props.modelSlot}
            <button className='cattach' title='语音输入（即将支持）' disabled aria-label='语音输入'>
              <IconMic size={16} />
            </button>
            {props.running ? (
              <button className='send stop' onClick={props.onAbort} title='停止生成'>
                <span className='stop-icon' />
              </button>
            ) : (
              <button className='send' onClick={props.onSend} disabled={!props.value.trim()} title='发送'>
                <IconArrowUp size={16} />
              </button>
            )}
          </div>
        </div>

        <div className='cfoot'>
          <button
            className='cf-item cf-pick'
            title='更改项目文件夹'
            onClick={() => { void props.onPickWorkDir?.(); }}
          >
            <IconFolder size={12} />
            <span>{props.workDir ?? '选择项目文件夹'}</span>
            <IconChevron size={11} />
          </button>
        </div>
      </div>
    </div>
  );
}
