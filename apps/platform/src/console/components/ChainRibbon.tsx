/**
 * 调度链路带。
 *
 * 这个平台的主题是「多模型、多厂商、跨账户的钱与策略」——
 * 所以主轴不是「侧栏 + 表格」,而是**钱的流向**:
 *   上游厂商 → 模型池 → 账户 → 金额
 * 装饰不许压住字:连线走背景,数字用等宽字体对齐,便于核对。
 */

export interface ChainNode {
  label: string;
  value: string;
  sub: string;
  accent?: boolean;
}

export function ChainRibbon(props: { nodes: ChainNode[] }) {
  return (
    <div className="chain">
      {props.nodes.map((node, i) => (
        <div className="chain-cell" key={node.label}>
          <div className={'chain-node' + (node.accent ? ' accent' : '')}>
            <span className="chain-label">{node.label}</span>
            <span className="chain-value mono">{node.value}</span>
            <span className="chain-sub">{node.sub}</span>
          </div>
          {i < props.nodes.length - 1 ? (
            <svg className="chain-arrow" viewBox="0 0 40 12" preserveAspectRatio="none" aria-hidden="true">
              <path d="M0 6 H33" stroke="var(--accent)" strokeWidth="1.2" opacity=".5" strokeDasharray="3 3" />
              <path d="M32 2.5 L38 6 L32 9.5 Z" fill="var(--accent)" opacity=".75" />
            </svg>
          ) : null}
        </div>
      ))}
    </div>
  );
}
