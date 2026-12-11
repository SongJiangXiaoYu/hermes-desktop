import { IconChevron } from './Icons.js';

export interface MentionFile {
  name: string;
  type: 'file' | 'dir';
  path: string;
}

export interface MentionPick {
  /** 插进输入框的文本 */
  text: string;
  /** 面板上显示的名字 */
  label: string;
}

export interface MentionSkill {
  name: string;
  description: string;
}

/**
 * @ 引用选择器。
 *
 * 插进输入框的文本有两种:
 *  - 文件/文件夹:`@相对路径`
 *  - 技能:`@技能:名字`
 * 系统提示词里写明了这两类引用分别意味着什么(见 runner.ts 的 MENTION_HINT)。
 */
export function MentionPicker(props: {
  /** 用户在 @ 后面已经打的字(用来过滤) */
  query: string;
  /** 当前浏览的目录(相对工作区);空串 = 根 */
  dir: string;
  files: MentionFile[];
  skills: MentionSkill[];
  loading: boolean;
  /** 只显示文件(附件按钮用) */
  filesOnly?: boolean;
  onBrowse: (dir: string) => void;
  onPick: (pick: MentionPick) => void;
  onClose: () => void;
}) {
  const q = props.query.trim().toLowerCase();
  const hit = (name: string) => !q || name.toLowerCase().includes(q);
  const files = props.files.filter((f) => hit(f.name));
  const skills = props.filesOnly ? [] : props.skills.filter((s) => hit(s.name));
  const parent = props.dir ? props.dir.split('/').slice(0, -1).join('/') : null;

  return (
    <div
      className='mention'
      // 面板上的点击不该把输入框的焦点抢走(焦点一走,光标位置就丢了)
      onMouseDown={(e) => { e.preventDefault(); }}
    >
      <div className='mention-head'>
        <span className='mention-title'>引用</span>
        <span className='mention-dir'>{props.dir || '工作区根目录'}</span>
        <div className='sp' />
        {parent !== null ? (
          <button className='skbtn' onClick={() => props.onBrowse(parent)}>上一级</button>
        ) : null}
        <button className='skbtn' onClick={props.onClose}>关闭</button>
      </div>

      {props.loading ? <div className='mention-empty'>读取中…</div> : null}

      {!props.loading && !files.length && !skills.length ? (
        <div className='mention-empty'>没有匹配的东西</div>
      ) : null}

      {files.length ? (
        <div className='mention-sec'>工作区</div>
      ) : null}
      {files.map((f) => (
        <button
          className='mention-item'
          key={f.path}
          onClick={() => props.onPick({
            text: '@' + f.path,
            label: f.type === 'dir' ? f.path + '/' : f.path
          })}
        >
          <span className={'mention-kind ' + f.type}>{f.type === 'dir' ? '夹' : '文'}</span>
          <span className='mention-name'>{f.name}</span>
          <span className='mention-path'>{f.path}</span>
        </button>
      ))}

      {skills.length ? (
        <div className='mention-sec'>技能</div>
      ) : null}
      {skills.map((s) => (
        <button
          className='mention-item'
          key={'skill:' + s.name}
          onClick={() => props.onPick({ text: '@技能:' + s.name, label: s.name })}
        >
          <span className='mention-kind skill'>技</span>
          <span className='mention-name'>{s.name}</span>
          <span className='mention-path'>{s.description}</span>
        </button>
      ))}
    </div>
  );
}