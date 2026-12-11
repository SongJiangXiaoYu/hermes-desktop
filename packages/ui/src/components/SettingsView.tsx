import { useEffect, useRef, useState } from 'react';
import { IconOk, IconSpark, IconWarn } from './Icons.js';
import { EnvironmentCheck } from './EnvironmentCheck.js';
import {
  providerLabel,
  TIER_LABELS,
  type AppPaths,
  type AppSettings,
  type ProviderInfo,
  type ToolRow,
  type UpdateResult,
  type DataExportResult,
  type DataCleanResult,
  parseTrustedKeys
} from './settingsModel.js';
import type { ModelOption } from './ModelPicker.js';
import { BLUR_MAX, BLUR_MIN, clampBlur, clampScrim, scrimPercent } from './background.js';
import { McpServers, type McpServerRow, type McpStatusRow } from './McpServers.js';
import { RouterPanel, type RouterStatus } from './RouterPanel.js';
import { SelectPicker } from './SelectPicker.js';

export interface SettingsViewProps {
  providers: ProviderInfo[];
  modelOptions: ModelOption[];
  tools: ToolRow[];
  settings: AppSettings | null;
  paths: AppPaths | null;
  onSave: (providerId: string, apiKey: string) => Promise<boolean> | boolean;
  onDelete: (providerId: string) => Promise<boolean> | boolean;
  /** 保存自定义上游端点;传空串表示回到官方端点 */
  onSaveEndpoint?: (providerId: string, baseUrl: string) => Promise<boolean> | boolean;
  onSaveSettings?: (patch: Partial<AppSettings>) => Promise<void> | void;
  onToggleTool?: (name: string, enabled: boolean) => Promise<void> | void;
  onOpenDataDir?: () => void;
  /** 关闭窗口时最小化到托盘 */
  closeToTray?: boolean;
  onCloseToTray?: (enabled: boolean) => void;
  /** 开机自动启动 */
  autoStart?: boolean;
  onAutoStart?: (enabled: boolean) => void;
  /** 桌面端应用版本 */
  appVersion?: string;
  /** 更新源(留空 = 不检查更新) */
  updateManifestUrl?: string;
  onCheckUpdate?: (manifestUrl: string) => Promise<UpdateResult> | UpdateResult;
  /** 下载新版本并校验 sha256 */
  onDownloadUpdate?: (manifestUrl: string) => Promise<UpdateResult['download']> | UpdateResult['download'];
  /** 显式保存更新源(P0 修复后改源必须走独立接口) */
  onSaveUpdateSource?: (manifestUrl: string) => Promise<boolean> | boolean;
  /** 重新打开首启向导(可返回一个 promise,让调度面板能报出失败原因) */
  onRerunOnboarding?: () => void | Promise<void>;
  /** 校验并启动安装器(装完应用会退出) */
  onInstallUpdate?: () => Promise<boolean>;
  /** 导出数据(规格 §4.6 数据组) */
  onExportData?: (opts: { targetPath?: string; includeCredentials?: boolean }) => Promise<DataExportResult | null>;
  /** 清理数据 */
  onCleanData?: (level: 'junk' | 'sessions') => Promise<DataCleanResult | null>;
  /** MCP server 列表与状态 */
  mcpServers?: McpServerRow[];
  mcpStatus?: McpStatusRow[];
  onSaveMcp?: (servers: McpServerRow[]) => void;
  onDeleteMcp?: (id: string) => void;
  mcpBusy?: boolean;
  /** 对话背景图:文件名(空串 = 未设置) */
  backgroundImage?: string;
  /** 背景图预览(blob URL) */
  backgroundPreviewUrl?: string | null;
  /** 调整方式:自动 / 手动 */
  backgroundAdjust?: 'auto' | 'manual';
  /** 手动模糊度(px) */
  backgroundBlur?: number;
  /** 手动遮罩浓度(0~1) */
  backgroundScrim?: number;
  /** 自动模式会取到的值(界面如实显示,别让人猜) */
  backgroundAuto?: { blur: number; scrim: number };
  /** 选一张图当背景 */
  onUploadBackground?: (file: File) => Promise<{ ok: boolean; error?: string }>;
  /** 恢复默认背景 */
  onClearBackground?: () => Promise<void> | void;
  /** 调度服务状态(缓存):先把它绘出去,再刷新 */
  routerStatus?: RouterStatus | null;
  /** 读调度服务状态(余额 / 流水) */
  onRouterStatus?: () => Promise<RouterStatus | null>;
}

/**
 * 辅助模型的一行(provider + 模型 id)。
 *
 * 模型 id 用可输入的下拉:已知 provider 给候选,自建端点让用户手填。
 */
function AuxModelRow(props: {
  label: string;
  hint: string;
  provider: string;
  model: string;
  providers: ProviderInfo[];
  models: string[];
  listId: string;
  onChange: (v: { provider: string; model: string }) => void;
}) {
  return (
    <div className='mt8'>
      <div className='flabel upd-label'>{props.label}</div>
      <div className='phint'>{props.hint}</div>
      <div className='auxrow'>
        <SelectPicker
          value={props.provider}
          onChange={(v) => props.onChange({ provider: v, model: props.model })}
          options={[
            { value: '', label: '不用(退回默认行为)' },
            ...props.providers.map((p) => ({ value: p.id, label: providerLabel(p.id) }))
          ]}
        />
        <input
          className='minput'
          list={props.listId}
          spellCheck={false}
          placeholder='模型 id'
          value={props.model}
          onChange={(e) => props.onChange({ provider: props.provider, model: e.target.value })}
        />
        <datalist id={props.listId}>
          {props.models.map((m) => <option key={m} value={m} />)}
        </datalist>
      </div>
    </div>
  );
}

/** 设置页:凭据、模型与路由、权限、工具、数据、外观、应用行为 */
/** 取某个 provider 的模型清单(没有清单就让用户手填) */
function modelListOf(options: ModelOption[], providerId: string): string[] {
  if (!providerId) return [];
  return options.find((o) => o.id === providerId)?.models ?? [];
}

export function SettingsView(props: SettingsViewProps) {
  const [busy, setBusy] = useState<string | null>(null);

  // 更新检查
  const [manifest, setManifest] = useState(props.updateManifestUrl ?? '');
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<UpdateResult | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [installing, setInstalling] = useState(false);

  // 对话背景图
  const bgFileRef = useRef<HTMLInputElement | null>(null);
  const [bgBusy, setBgBusy] = useState(false);
  const [bgMsg, setBgMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // 数据导出 / 清理
  const [exportPath, setExportPath] = useState('');
  const [exportWithCreds, setExportWithCreds] = useState(false);
  const [exportMsg, setExportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [cleanLevel, setCleanLevel] = useState<'junk' | 'sessions'>('junk');
  const [confirmClean, setConfirmClean] = useState(false);
  const [cleanMsg, setCleanMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const s = props.settings;
  // 新分组的数据没传时也要能渲染,别让整页白屏
  const tools = props.tools ?? [];
  const modelOptions = props.modelOptions ?? [];

  // 乐观更新:开关点下去立刻变,等 Core 回话再对齐。
  // 不这么做的话,受控 checkbox 会先弹回原值,看着像没点上。
  const [toolPending, setToolPending] = useState<Record<string, boolean>>({});
  const [safePending, setSafePending] = useState<boolean | null>(null);
  const [verifyPending, setVerifyPending] = useState<boolean | null>(null);
  const [safetyPending, setSafetyPending] = useState<boolean | null>(null);

  // 服务端数据回来了就清掉乐观值,回到以服务端为准
  useEffect(() => { setToolPending({}); }, [tools]);
  useEffect(() => { setSafePending(null); }, [s?.safeMode]);
  useEffect(() => { setVerifyPending(null); }, [s?.verificationEnabled]);
  useEffect(() => { setSafetyPending(null); }, [s?.outputSafetyEnabled]);

  const doDownload = async () => {
    if (!props.onDownloadUpdate) return;
    setDownloading(true);
    try {
      const verdict = await props.onDownloadUpdate(manifest.trim());
      setUpdate((u) => (u ? { ...u, download: verdict } : u));
    } catch (err) {
      setUpdate((u) => (u ? {
        ...u,
        download: {
          ok: false,
          reason: err instanceof Error ? err.message : String(err)
        }
      } : u));
    } finally {
      setDownloading(false);
    }
  };

  const doCheck = async () => {
    if (!props.onCheckUpdate) return;
    setChecking(true);
    try {
      const r = await props.onCheckUpdate(manifest.trim());
      setUpdate(r);
    } catch (err) {
      setUpdate({
        ok: false,
        current: props.appVersion ?? '',
        hasUpdate: false,
        checkedAt: Date.now(),
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setChecking(false);
    }
  };

  const doSaveSource = async () => {
    if (!props.onSaveUpdateSource) return;
    const url = manifest.trim();
    if (url && !/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(url)) {
      setUpdate((u) => u ?? {
        ok: false, current: props.appVersion ?? '', hasUpdate: false, checkedAt: 0,
        error: '更新源必须是 https（本地回环可用 http）'
      });
      return;
    }
    setBusy('source');
    try {
      const ok = await props.onSaveUpdateSource(url);
      if (!ok) setUpdate((u) => u ?? {
        ok: false, current: props.appVersion ?? '', hasUpdate: false, checkedAt: 0, error: '更新源保存失败'
      });
    } finally {
      setBusy(null);
    }
  };

  const patch = (p: Partial<AppSettings>) => { void props.onSaveSettings?.(p); };

  /** 选一张图当对话背景 */
  const pickBackground = async (file: File | undefined) => {
    if (!file) return;
    setBgBusy(true);
    setBgMsg(null);
    try {
      const res = await props.onUploadBackground?.(file);
      if (!res) setBgMsg({ ok: false, text: '换背景失败' });
      else if (res.ok) setBgMsg({ ok: true, text: '背景图已换上' });
      else setBgMsg({ ok: false, text: res.error ?? '换背景失败' });
    } finally {
      setBgBusy(false);
    }
  };

  /** 恢复默认背景 */
  const resetBackground = async () => {
    setBgBusy(true);
    setBgMsg(null);
    try {
      await props.onClearBackground?.();
      setBgMsg({ ok: true, text: '已恢复默认背景' });
    } finally {
      setBgBusy(false);
    }
  };

  /** 启动安装器:Core 校验完就静默装,应用随后退出 */
  const doInstall = async () => {
    setInstalling(true);
    try {
      await props.onInstallUpdate?.();
    } finally {
      setInstalling(false);
    }
  };

  /** 导出数据 */
  const doExport = async () => {
    setBusy('export');
    setExportMsg(null);
    const r = await props.onExportData?.({
      targetPath: exportPath.trim() || undefined,
      includeCredentials: exportWithCreds
    });
    setBusy(null);
    if (!r) { setExportMsg({ ok: false, text: '导出失败' }); return; }
    setExportMsg(r.ok
      ? { ok: true, text: '已导出:' + (r.path ?? '') + '(' + (r.entries ?? 0) + ' 个文件)' }
      : { ok: false, text: r.reason ?? '导出失败' });
  };

  /** 清理数据(破坏性操作,界面上先确认一次) */
  const doClean = async () => {
    setBusy('clean');
    setCleanMsg(null);
    const r = await props.onCleanData?.(cleanLevel);
    setBusy(null);
    setConfirmClean(false);
    if (!r) { setCleanMsg({ ok: false, text: '清理失败' }); return; }
    setCleanMsg(r.ok
      ? { ok: true, text: '已清理:' + (r.removed?.join('、') || '没有可清理的') }
      : { ok: false, text: r.reason ?? '清理失败' });
  };

  /**
   * 文本输入改成"本地草稿 + 失焦/回车才提交"。
   *
   * 之前直接绑服务端值,每敲一个键就 PUT 一次,往返慢的时候
   * 旧响应会把新输入弹回去 —— 实测输入 abc,界面全程显示空,
   * 最后只保存下最后一个字符。
   */
  const [textDrafts, setTextDrafts] = useState<Record<string, string>>({});
  const draftOf = (key: string, server: string): string => textDrafts[key] ?? server;
  const commitDraft = (key: string, value: string, apply: (v: string) => void): void => {
    setTextDrafts((d) => { const n = { ...d }; delete n[key]; return n; });
    apply(value);
  };

  const modelList = modelOptions.find((o) => o.id === s?.defaultProvider)?.models ?? [];

  return (
    <div className='view settings'>
      <div className='vhead'>
        <div className='vtitle'>设置</div>
        <div className='vsub'>
          API Key 只保存在本机。Windows 下用 DPAPI(CurrentUser)加密后落盘,不上传、不进日志。
        </div>
      </div>

      {/* ── 模型:选型 ──
          凭据(API Key)配置已统一收拢到首次启动向导,设置页不再罗列。 */}

      <section className='mcard mt'>
        <h4>模型</h4>
        <div className='flabel'>默认模型服务</div>
        {props.providers.length === 0 ? (
          // 一个服务都没有时,别只给一个空下拉框 —— 用户看不出是「没配」还是「坏了」。
          <div className='empty'>没有可用的模型服务 —— 先在首启向导里配一个。</div>
        ) : (
          <SelectPicker
            full
            value={s?.defaultProvider ?? ''}
            disabled={!s}
            onChange={(v) => patch({ defaultProvider: v })}
            options={props.providers.map((p) => ({ value: p.id, label: providerLabel(p.id) }))}
          />
        )}
        <div className='flabel mt8'>默认模型</div>
        <input
          className='minput full mt'
          list='hermes-model-list'
          value={draftOf('model', s?.defaultModel ?? '')}
          disabled={!s}
          placeholder='模型 id,例如 MiniMax-M3.1-Flash'
          onChange={(e) => setTextDrafts((d) => ({ ...d, model: e.target.value }))}
          onBlur={(e) => commitDraft('model', e.target.value, (v) => patch({ defaultModel: v }))}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
        <datalist id='hermes-model-list'>
          {modelList.map((m) => <option key={m} value={m} />)}
        </datalist>
        <div className='phint'>
          没有清单的服务可以自己填模型 id。换默认模型只影响之后新建的对话。
        </div>
        <div className='phint mt8'>
          API Key 在首启向导的「模型授权」那一步配置或删除 —— 设置页不再罗列凭据。
        </div>
        {props.onRerunOnboarding ? (
          <div className='mfoot'>
            <span className='mwarn-hint'>要换 Key 或删掉一个,打开首启向导</span>
            <div className='sp' />
            <button
              className='skbtn'
              onClick={() => { void props.onRerunOnboarding?.(); }}
            >
              打开首启向导
            </button>
          </div>
        ) : null}

        <AuxModelRow
          label='辅助模型 · 上下文摘要'
          hint='上下文压缩时用它写摘要。留空就不走辅助模型,压缩退回字符串拼接。'
          provider={s?.auxSummaryProvider ?? ''}
          model={s?.auxSummaryModel ?? ''}
          providers={props.providers}
          models={modelListOf(props.modelOptions, s?.auxSummaryProvider ?? '')}
          listId='aux-summary-models'
          onChange={(v) => patch({ auxSummaryProvider: v.provider, auxSummaryModel: v.model })}
        />
        <AuxModelRow
          label='辅助模型 · 会话标题'
          hint='第一轮结束后用它给会话起个标题。留空就保留默认标题。'
          provider={s?.auxTitleProvider ?? ''}
          model={s?.auxTitleModel ?? ''}
          providers={props.providers}
          models={modelListOf(props.modelOptions, s?.auxTitleProvider ?? '')}
          listId='aux-title-models'
          onChange={(v) => patch({ auxTitleProvider: v.provider, auxTitleModel: v.model })}
        />
        <AuxModelRow
          label='辅助模型 · 技能自生成'
          hint='后台把这一轮的做法固化成技能时用它。留空就用这一轮真正用的那个模型(正常不会多发一次决策调用,钉住失败退回自动选型那种失败路径除外)。'
          provider={s?.auxSkillProvider ?? ''}
          model={s?.auxSkillModel ?? ''}
          providers={props.providers}
          models={modelListOf(props.modelOptions, s?.auxSkillProvider ?? '')}
          listId='aux-skill-models'
          onChange={(v) => patch({ auxSkillProvider: v.provider, auxSkillModel: v.model })}
        />
        <div className='phint mt8'>
          视觉辅助模型暂未开放 —— Agent 现在还不发送图片,配了也没有使用点。
        </div>

        <div className='devnote'>
          <span className='devtag'>正在开发中~</span>
          <span>
            Nous Portal 的 OAuth 取 token 流程没做 —— 要你在 Nous Portal 注册应用拿
            client id/secret。现阶段可以用「OpenAI 兼容」那栏手动填端点与 Key。
          </span>
        </div>
      </section>

      {/* ── 路由 ── */}
      <section className='mcard'>
        <h4>路由</h4>
        <div className='flabel'>备用模型服务</div>
        <SelectPicker
          full
          value={s?.fallbackProvider ?? ''}
          disabled={!s}
          onChange={(v) => patch({ fallbackProvider: v })}
          options={[
            { value: '', label: '不设备用' },
            ...props.providers.map((p) => ({ value: p.id, label: providerLabel(p.id) }))
          ]}
        />
        <div className='phint'>
          主服务连续失败触发熔断后,自动切到备用服务继续这次对话。
        </div>

        <div className='flabel upd-label'>超时与重试</div>
        <div className='phint'>
          留 0 = 用默认值(超时 120 秒、重试 3 次、熔断 5 次)。超时按每次尝试算,
          不是整轮。
        </div>
        <div className='auxrow'>
          <label className='auxcell'>
            <span>请求超时(秒)</span>
            <input
              className='minput'
              type='number'
              min={0}
              value={draftOf('timeoutSec', String(Math.round((s?.requestTimeoutMs ?? 0) / 1000)))}
              onChange={(e) => setTextDrafts((d) => ({ ...d, timeoutSec: e.target.value }))}
              onBlur={(e) => commitDraft('timeoutSec', e.target.value, (v) => patch({ requestTimeoutMs: Math.max(0, Number(v) || 0) * 1000 }))}
            />
          </label>
          <label className='auxcell'>
            <span>重试次数</span>
            <input
              className='minput'
              type='number'
              min={0}
              value={draftOf('retryCount', String(s?.modelRetryCount ?? 0))}
              onChange={(e) => setTextDrafts((d) => ({ ...d, retryCount: e.target.value }))}
              onBlur={(e) => commitDraft('retryCount', e.target.value, (v) => patch({ modelRetryCount: Math.max(0, Number(v) || 0) }))}
            />
          </label>
          <label className='auxcell'>
            <span>熔断阈值</span>
            <input
              className='minput'
              type='number'
              min={0}
              value={draftOf('breaker', String(s?.circuitBreakerThreshold ?? 0))}
              onChange={(e) => setTextDrafts((d) => ({ ...d, breaker: e.target.value }))}
              onBlur={(e) => commitDraft('breaker', e.target.value, (v) => patch({ circuitBreakerThreshold: Math.max(0, Number(v) || 0) }))}
            />
          </label>
        </div>

        <label className='gwcheck mt8'>
          <input
            type='checkbox'
            checked={verifyPending ?? s?.verificationEnabled ?? true}
            disabled={!s}
            onChange={(e) => {
              setVerifyPending(e.target.checked);
              patch({ verificationEnabled: e.target.checked });
            }}
          />
          <span>自动验收答案(只对复杂/长任务做;不通过时自动重做一次)</span>
        </label>
        <div className='phint'>
          验收要走调度服务,是一次真实的上游调用;简单的短问答不验。
        </div>

        <label className='gwcheck mt8'>
          <input
            type='checkbox'
            checked={safetyPending ?? s?.outputSafetyEnabled ?? true}
            disabled={!s}
            onChange={(e) => {
              setSafetyPending(e.target.checked);
              patch({ outputSafetyEnabled: e.target.checked });
            }}
          />
          <span>输出安全检查(本地规则:空回答 / 超长 / 疑似凭据)</span>
        </label>
        <div className='phint'>
          这是本地规则检查,不是内容合规判定 —— 有害、违规一概没查。
          关掉就完全不检查、不发事件,状态栏那一行也会消失(没检查过就别显示「通过」)。
        </div>

        <div className='flabel mt8'>用户 UID</div>
        <input
          className='minput full mt'
          value={draftOf('uid', s?.uid ?? '')}
          disabled={!s}
          placeholder='留空则用本机自动生成的'
          onChange={(e) => setTextDrafts((d) => ({ ...d, uid: e.target.value }))}
          onBlur={(e) => commitDraft('uid', e.target.value, (v) => patch({ uid: v }))}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
        <div className='phint'>
          平台侧按这个 UID 对账。留空就用本机自动生成的那一个(每个安装一份)。
          最多 64 个字符、不能带控制字符 —— 填了不合法会被替换成本机自动生成的那个,你填的内容不会保留。
        </div>

        <div className='flabel mt8'>充值入口</div>
        <input
          className='minput full mt'
          value={draftOf('recharge', s?.rechargeUrl ?? '')}
          disabled={!s}
          placeholder='额度用完时给用户点的充值页链接(留空则提示回客户端充值)'
          onChange={(e) => setTextDrafts((d) => ({ ...d, recharge: e.target.value }))}
          onBlur={(e) => commitDraft('recharge', e.target.value, (v) => patch({ rechargeUrl: v.trim() }))}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
        <div className='phint'>
          额度用完时,错误提示里会把这个链接做成**可点的**,用户点开就能去充值。
          留空的话提示改成「请在客户端充值后重试」。
        </div>
      </section>

      {/* ── 调度 ── */}
      {props.onRouterStatus ? (
        <RouterPanel
          initial={props.routerStatus}
          onStatus={props.onRouterStatus}
          onOpenWizard={() => props.onRerunOnboarding?.()}
        />
      ) : null}

      {/* ── 权限 ── */}
      <section className='mcard'>
        <h4>权限</h4>
        <label className='gwcheck'>
          <input
            type='checkbox'
            checked={safePending ?? s?.safeMode ?? true}
            disabled={!s}
            onChange={(e) => {
              setSafePending(e.target.checked);
              patch({ safeMode: e.target.checked });
            }}
          />
          <span>新对话默认走安全模式(危险操作逐次确认)</span>
        </label>
        <div className='phint mt8'>
          三档权限:安全档直接执行;需确认档弹窗等你点头;危险档永远逐次确认,
          批量放行(YOLO)也只放行到需确认档为止。
        </div>
        <div className='flabel mt8'>危险命令预授权</div>
        <input
          className='minput full mt'
          value={draftOf('allow', (s?.dangerousAllowlist ?? []).join(', '))}
          disabled={!s}
          placeholder='例如 npm install,git status(逗号分隔)'
          onChange={(e) => setTextDrafts((d) => ({ ...d, allow: e.target.value }))}
          onBlur={(e) => commitDraft('allow', e.target.value, (v) => patch({
            dangerousAllowlist: v.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
          }))}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
        <div className='phint'>预授权只是少问一次,写操作仍然会留痕。</div>

        <div className='flabel mt8'>工作目录</div>
        <input
          className='minput full mt'
          value={draftOf('ws', s?.workspaceRoot ?? '')}
          disabled={!s}
          placeholder='留空则用用户主目录'
          onChange={(e) => setTextDrafts((d) => ({ ...d, ws: e.target.value }))}
          onBlur={(e) => commitDraft('ws', e.target.value, (v) => patch({ workspaceRoot: v }))}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
        <div className='phint'>所有文件与命令工具都被限制在这个目录里,越界直接拒绝。</div>
      </section>

      {/* ── 工具 ── */}
      <section className='mcard'>
        <h4>工具<span className='n'>{tools.length}</span></h4>
        {tools.length === 0 ? (
          <div className='empty'>工具清单还没拿到,确认 Core 已启动。</div>
        ) : (
          <div className='mlist'>
            {tools.map((t) => (
              <label className='gwcheck toolrow' key={t.name}>
                <input
                  type='checkbox'
                  checked={toolPending[t.name] ?? t.enabled}
                  onChange={(e) => {
                    setToolPending((p) => ({ ...p, [t.name]: e.target.checked }));
                    void props.onToggleTool?.(t.name, e.target.checked);
                  }}
                />
                <span className='toolname'>{t.name}</span>
                <span className='tooltier'>
                  {TIER_LABELS[t.tier] ?? t.tier}
                </span>
                <span className='tooldesc'>{t.description}</span>
              </label>
            ))}
          </div>
        )}
        <div className='phint mt8'>关掉的工具不会出现在给模型的工具清单里,模型也就无从调用它。</div>

        <McpServers
          servers={props.mcpServers ?? []}
          status={props.mcpStatus ?? []}
          busy={props.mcpBusy}
          onSave={(list) => props.onSaveMcp?.(list)}
          onDelete={(id) => props.onDeleteMcp?.(id)}
        />
      </section>

      {/* ── 数据 ── */}
      <section className='mcard'>
        <h4>数据</h4>
        <div className='kv'>
          <span>数据目录</span>
          <b className='mono-path'>{props.paths?.dataDir ?? '—'}</b>
        </div>
        <div className='kv'>
          <span>技能目录</span>
          <b className='mono-path'>{props.paths?.skillsDir ?? '—'}</b>
        </div>
        <div className='flabel mt8'>卸载时保留什么</div>
        <div className='mt'><SelectPicker
          full
          value={s?.uninstallMode ?? 'keep'}
          disabled={!s}
          onChange={(v) => patch({ uninstallMode: v as AppSettings['uninstallMode'] })}
          options={[
            { value: 'keep', label: '保留全部(会话 / 记忆 / 技能 / 凭据)' },
            { value: 'keep-credentials', label: '只保留凭据,其余清掉' },
            { value: 'clean', label: '完全清除(含凭据)' }
          ]}
        /></div>
        <div className='mfoot'>
          <span className='mwarn-hint'>卸载按这个策略执行;默认保留全部,重装即恢复</span>
          <div className='sp' />
          <button className='skbtn' onClick={props.onOpenDataDir}>打开数据目录</button>
        </div>
        {/* 导出(规格 §4.6 数据组) */}
        <div className='flabel mt8'>导出数据</div>
        <div className='phint'>
          导出一个 zip:会话、记忆、技能、设置。凭据默认不含 —— 它是加密的,
          换机器解不开,默认带上等于把 API Key 放上别人的网盘。
        </div>
        <input
          className='minput full mt'
          type='text'
          autoComplete='off'
          spellCheck={false}
          placeholder='导出到(留空则放到桌面)'
          value={exportPath}
          onChange={(e) => setExportPath(e.target.value)}
        />
        <label className='gwcheck mt8'>
          <input
            type='checkbox'
            checked={exportWithCreds}
            onChange={(e) => setExportWithCreds(e.target.checked)}
          />
          <span>把凭据(API Key)一起带上 —— 同机重装恢复时用得上</span>
        </label>
        <div className='mfoot'>
          <div className='sp' />
          <button className='skbtn' disabled={busy === 'export'} onClick={() => { void doExport(); }}>
            {busy === 'export' ? '导出中…' : '导出数据'}
          </button>
        </div>
        {exportMsg ? (
          <div className={'sigline ' + (exportMsg.ok ? 'ok' : 'bad')}>{exportMsg.text}</div>
        ) : null}

        {/* 清理 */}
        <div className='flabel mt8'>清理数据</div>
        <div className='phint'>
          两档都是不可撤销的操作。凭据、设置、技能、记忆任何情况下都不动。
        </div>
        <div className='mt'><SelectPicker
          full
          value={cleanLevel}
          onChange={(v) => setCleanLevel(v as 'junk' | 'sessions')}
          options={[
            { value: 'junk', label: '清理垃圾(日志 / 旧备份 / 下载包)' },
            { value: 'sessions', label: '清空会话历史(保留记忆 / 技能 / 凭据)' }
          ]}
        /></div>
        <div className='mfoot'>
          <div className='sp' />
          {confirmClean ? (
            <>
              <span className='mwarn-hint'>这一步不可撤销,确定吗?</span>
              <button className='skbtn' onClick={() => setConfirmClean(false)}>取消</button>
              <button className='skbtn danger' disabled={busy === 'clean'} onClick={() => { void doClean(); }}>
                确认清理
              </button>
            </>
          ) : (
            <button className='skbtn danger' onClick={() => setConfirmClean(true)}>清理数据</button>
          )}
        </div>
        {cleanMsg ? (
          <div className={'sigline ' + (cleanMsg.ok ? 'ok' : 'bad')}>{cleanMsg.text}</div>
        ) : null}
      </section>

      {/* ── 环境 ── */}
      <section className='mcard'>
        <h4>运行环境</h4>
        <div className='phint'>
          基本对话不需要任何外部依赖。下面的工具只影响对应的扩展能力，缺失不会阻止应用运行。
        </div>
        <EnvironmentCheck compact />
      </section>

      {/* ── 外观 ── */}
      <section className='mcard'>
        <h4>外观</h4>
        <div className='flabel'>主题</div>
        <div className='mt'><SelectPicker
          full
          value={s?.theme ?? 'dark'}
          disabled={!s}
          onChange={(v) => patch({ theme: v as AppSettings['theme'] })}
          options={[
            { value: 'system', label: '跟随系统' },
            { value: 'dark', label: '深色' },
            { value: 'light', label: '浅色' }
          ]}
        /></div>
        <div className='flabel mt8'>界面缩放</div>
        <input
          className='range mt'
          type='range'
          min={0.85}
          max={1.3}
          step={0.05}
          value={s?.fontScale ?? 1}
          disabled={!s}
          onChange={(e) => patch({ fontScale: Number(e.target.value) })}
        />
        <div className='phint'>当前 {Math.round((s?.fontScale ?? 1) * 100)}%</div>

        <div className='flabel mt8'>对话背景图</div>
        <div className='phint'>
          在对话区铺一张自己的图。模糊度和遮罩会按这张图自己算:亮图压得更狠、花图糊得更狠,文字始终看得清;也可以切成手动自己调。
        </div>
        <div className='bgrow'>
          {props.backgroundPreviewUrl ? (
            <div className='bgthumb'>
              <img src={props.backgroundPreviewUrl} alt='背景预览' />
            </div>
          ) : (
            <div className='bgthumb none'>未设置</div>
          )}
          <div className='bgacts'>
            <input
              ref={bgFileRef}
              type='file'
              accept='image/png,image/jpeg,image/webp'
              className='bgfile'
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                void pickBackground(f);
              }}
            />
            <button
              className='skbtn'
              disabled={bgBusy}
              onClick={() => bgFileRef.current?.click()}
            >
              {bgBusy ? '处理中…' : props.backgroundImage ? '换一张' : '选择图片'}
            </button>
            {props.backgroundImage ? (
              <button className='skbtn' disabled={bgBusy} onClick={() => { void resetBackground(); }}>
                恢复默认
              </button>
            ) : null}
          </div>
        </div>
        {bgMsg ? <div className={'sigline ' + (bgMsg.ok ? 'ok' : 'bad')}>{bgMsg.text}</div> : null}

        <div className='flabel mt8'>调整方式</div>
        <div className='bgsegs'>
          <button
            className={'bgseg' + ((props.backgroundAdjust ?? 'auto') === 'auto' ? ' on' : '')}
            disabled={!props.backgroundImage}
            onClick={() => patch({ backgroundAdjust: 'auto' })}
          >
            自动
          </button>
          <button
            className={'bgseg' + ((props.backgroundAdjust ?? 'auto') === 'manual' ? ' on' : '')}
            disabled={!props.backgroundImage}
            onClick={() => patch({ backgroundAdjust: 'manual' })}
          >
            手动
          </button>
        </div>
        {(props.backgroundAdjust ?? 'auto') === 'auto' ? (
          <div className='phint'>
            自动算出来的值:模糊 <b>{props.backgroundAuto?.blur ?? '—'}px</b> · 遮罩{' '}
            <b>{scrimPercent(props.backgroundAuto?.scrim ?? 0)}</b>
            {props.backgroundImage ? '' : '(先选一张图)'}
          </div>
        ) : (
          <>
            <div className='flabel mt8'>模糊度</div>
            <input
              className='range mt'
              type='range'
              min={BLUR_MIN}
              max={BLUR_MAX}
              step={1}
              value={clampBlur(props.backgroundBlur ?? 3)}
              disabled={!props.backgroundImage}
              onChange={(e) => patch({ backgroundBlur: Number(e.target.value) })}
            />
            <div className='phint'>当前 {clampBlur(props.backgroundBlur ?? 3)}px</div>
            <div className='flabel mt8'>遮罩浓度</div>
            <input
              className='range mt'
              type='range'
              min={0}
              max={100}
              step={1}
              value={Math.round(clampScrim(props.backgroundScrim ?? 0.28) * 100)}
              disabled={!props.backgroundImage}
              onChange={(e) => patch({ backgroundScrim: Number(e.target.value) / 100 })}
            />
            <div className='phint'>
              当前 {scrimPercent(props.backgroundScrim ?? 0.28)}
            </div>
          </>
        )}
      </section>

      {/* ── 应用 ── */}
      <section className='mcard'>
        <h4>应用</h4>
        <div className='kv'>
          <span>当前版本</span>
          <b>{props.appVersion ?? '未知'}</b>
        </div>
        <label className='gwcheck mt8'>
          <input
            type='checkbox'
            checked={props.closeToTray ?? true}
            onChange={(e) => props.onCloseToTray?.(e.target.checked)}
          />
          <span>关闭窗口时最小化到托盘(后台继续跑定时任务与网关)</span>
        </label>
        <label className='gwcheck mt8'>
          <input
            type='checkbox'
            checked={props.autoStart ?? false}
            onChange={(e) => props.onAutoStart?.(e.target.checked)}
          />
          <span>开机自动启动(登录后静默驻留托盘)</span>
        </label>

        <div className='flabel upd-label'>更新源</div>
        <input
          className='minput full mt'
          type='text'
          autoComplete='off'
          spellCheck={false}
          placeholder='https://你的域名/latest.json'
          value={manifest}
          onChange={(e) => setManifest(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { (e.target as HTMLInputElement).blur(); void doSaveSource(); }
          }}
          onBlur={() => { void doSaveSource(); }}
        />
        <div className='mfoot'>
          <span className='mwarn-hint'>留空则不检查更新；改源会立即保存，必须 https（本地回环可用 http）</span>
          <div className='sp' />
          {props.onSaveUpdateSource ? (
            <button className='skbtn' disabled={busy === 'source'} onClick={() => { void doSaveSource(); }}>
              {busy === 'source' ? '保存中…' : '保存更新源'}
            </button>
          ) : null}
          {update?.hasUpdate && props.onDownloadUpdate ? (
            <button
              className='skbtn'
              disabled={downloading}
              onClick={() => { void doDownload(); }}
            >
              {downloading ? '下载中…' : '下载并校验'}
            </button>
          ) : null}
          <button className='mbtn' disabled={checking} onClick={() => { void doCheck(); }}>
            {checking ? '检查中…' : '检查更新'}
          </button>
        </div>

        {update?.download ? (
          <div className={'sigline ' + (update.download.ok ? 'ok' : 'bad')}>
            {update.download.ok
              ? '下载完成并通过 sha256 校验:' + (update.download.path ?? '')
              : ('下载校验失败:' + (update.download.reason ?? '未知问题'))}
          </div>
        ) : null}

        {update?.download?.ok ? (
          <div className='mfoot'>
            <span className='mwarn-hint'>安装器会静默替换当前版本,应用随后退出</span>
            <div className='sp' />
            <button className='skbtn' disabled={installing} onClick={() => { void doInstall(); }}>
              {installing ? '正在启动安装器…' : '安装并重启'}
            </button>
          </div>
        ) : null}

        <div className='flabel upd-label'>发布公钥</div>
        <textarea
          className='mtextarea mt'
          rows={3}
          spellCheck={false}
          placeholder={'-----BEGIN PUBLIC KEY-----\n(不填则不校验清单签名)'}
          value={draftOf('pubkey', s?.updatePublicKey ?? '')}
          disabled={!s}
          onChange={(e) => setTextDrafts((d) => ({ ...d, pubkey: e.target.value }))}
          onBlur={(e) => commitDraft('pubkey', e.target.value, (v) => patch({ updatePublicKey: v }))}
        />
        <div className='phint'>
          清单由发布私钥签名,应用用公钥验证 —— 安装包不签名也能防篡改。
        </div>

        <div className='devnote'>
          <span className='devtag'>正在开发中~</span>
          <span>
            代码签名没做 —— 需要买一张 OV/EV 证书。买了把证书配进 build.win.sign
            重新打包,SmartScreen 的蓝窗就没有了。
          </span>
        </div>

        <div className='devnote'>
          <span className='devtag'>正在开发中~</span>
          <span>
            移动端 PWA 没做 —— 手机要连上电脑上的 Core,得先重设计鉴权与端口绑定
            (现在 Core 只绑 127.0.0.1,外部根本连不上)。
          </span>
        </div>

        {update?.signature ? (
          <div className={'sigline ' + (update.signature.verified ? 'ok' : 'bad')}>
            清单签名:{update.signature.verified ? '有效' : update.signature.reason}
          </div>
        ) : null}

        {update?.sha256 ? (
          <div className='sigline mono'>sha256:{update.sha256}</div>
        ) : null}

        {update ? (
          <div className={'upd' + (!update.ok ? ' err' : update.hasUpdate ? ' new' : '')}>
            {!update.ok ? (
              <>
                <IconWarn size={13} />
                <span>{update.error ?? '检查失败'}</span>
              </>
            ) : update.hasUpdate ? (
              <>
                <IconSpark size={13} />
                <span>
                  有新版本 {update.latest}(当前 {update.current})
                  {update.notes ? ' · ' + update.notes : ''}
                  {update.url ? ' · ' + update.url : ''}
                </span>
              </>
            ) : (
              <>
                <IconOk size={13} />
                <span>已是最新版本 {update.current}</span>
              </>
            )}
          </div>
        ) : null}
      </section>


      {/* ── 技能市场(M9.1) ── */}
      <section className='mcard'>
        <h4>技能市场</h4>
        <div className='flabel upd-label'>市场索引地址</div>
        <input
          className='minput full mt'
          type='text'
          autoComplete='off'
          spellCheck={false}
          placeholder='https://你的域名/skills-index.json'
          value={draftOf('marketUrl', s?.skillMarketUrl ?? '')}
          disabled={!s}
          onChange={(e) => setTextDrafts((d) => ({ ...d, marketUrl: e.target.value }))}
          onBlur={(e) => commitDraft('marketUrl', e.target.value, (v) => patch({ skillMarketUrl: v.trim() }))}
        />

        <div className='flabel upd-label'>受信公钥</div>
        <textarea
          className='mtextarea mt'
          rows={4}
          spellCheck={false}
          placeholder={'-----BEGIN PUBLIC KEY-----\n(可贴多把,按 PEM 边界自动切分)'}
          value={draftOf('marketKeys', (s?.skillTrustedKeys ?? []).join('\n\n'))}
          disabled={!s}
          onChange={(e) => setTextDrafts((d) => ({ ...d, marketKeys: e.target.value }))}
          onBlur={(e) => commitDraft('marketKeys', e.target.value, (v) => patch({ skillTrustedKeys: parseTrustedKeys(v) }))}
        />
        <div className='phint'>
          市场里的技能正文会直接进模型上下文,只从你信任的来源导入。
          不填公钥就等于不做签名校验 —— 面板会如实标「未验证」。
        </div>
      </section>

      <div className='vfoot'>
        <IconOk size={13} />
        <span>Key 保存在 %LOCALAPPDATA%\HermesCore\credentials.enc,更换模型不需要重新配置其它项。</span>
      </div>
    </div>
  );
}
