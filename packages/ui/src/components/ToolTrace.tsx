export interface ToolTraceProps {
  name: string;
  ok?: boolean;
  output?: string;
}

/** 历史里的工具轨迹:一次调用 + 它的输出 */
export function ToolTrace(props: ToolTraceProps) {
  return (
    <div className='bot'>
      <div className='face'>
        <svg width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor'
          strokeWidth='1.9' strokeLinecap='round' strokeLinejoin='round'>
          <rect x='3' y='4' width='18' height='16' rx='2'/>
          <path d='M7 9l3 3-3 3M13 15h4'/>
        </svg>
      </div>
      <div className='bwrap'>
        <div className='bhead'>
          <span>{props.name}</span>
          {props.ok === undefined ? null : (
            <span className={'tstate ' + (props.ok ? 'ok' : 'bad')}>
              {props.ok ? '已完成' : '失败'}
            </span>
          )}
        </div>
        {props.output ? <pre className='toolout'>{props.output}</pre> : null}
      </div>
    </div>
  );
}
