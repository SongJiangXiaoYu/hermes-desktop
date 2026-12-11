export interface PlaceholderViewProps {
  title: string;
  milestone: string;
  desc: string;
}

/** 尚未交付的模块占位页:明确说明归属里程碑,不做空白页 */
export function PlaceholderView(props: PlaceholderViewProps) {
  return (
    <div className='view placeholder'>
      <div className='ph'>
        <div className='ph-title'>{props.title}</div>
        <div className='ph-tag'>{props.milestone}</div>
        <div className='ph-desc'>{props.desc}</div>
      </div>
    </div>
  );
}
