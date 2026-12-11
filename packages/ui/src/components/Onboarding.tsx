import { Fragment, useEffect, useMemo, useState } from 'react';
import appIcon from '../assets/icon/icon-128.png';
import { EnvironmentCheck } from './EnvironmentCheck.js';
import { IconFolder, IconOk, IconSpark } from './Icons.js';
import type { ModelOption } from './ModelPicker.js';
import type { RouterStatus } from './RouterPanel.js';
import {
  endpointHint, providerHint, providerLabel, routerModeLabel, validateApiKey, validateEndpoint,
  ROUTER_DEFAULT_SETTINGS,
  type AppSettings, type ProviderInfo
} from './settingsModel.js';

const STEPS = ['欢迎', '个人与工作区', '环境', '模型授权', '完成'];

export function Onboarding(props: {
  settings: AppSettings;
  providers: ProviderInfo[];
  modelOptions: ModelOption[];
  onSaveKey: (providerId: string, apiKey: string) => Promise<boolean>;
  /** 删掉一个 provider 的 Key(设置页不再罗列凭据,删除入口在这里) */
  onDeleteKey?: (providerId: string) => Promise<boolean> | boolean;
  /**
   * 打开时落在第几步(0 = 欢迎,3 = 模型授权)。
   *
   * 从调度面板重新打开向导时,用户要的就是改 Key / 令牌 ——
   * 让他从「欢迎」一步步点过来是绕路。
   */
  initialStep?: number;
  onSaveEndpoint: (providerId: string, baseUrl: string) => Promise<boolean>;
  /** 存月牙调度令牌(存进本机加密凭据库) */
  onSaveRouterToken: (token: string) => Promise<boolean>;
  /** 读调度服务状态(地址 / 连不连得上) */
  onRouterStatus: () => Promise<RouterStatus | null>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onPickDirectory: () => Promise<string | null>;
  onFinish: () => Promise<void>;
}) {
  const [step, setStep] = useState(props.initialStep ?? 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState(props.settings.userName);
  const [workspace, setWorkspace] = useState(props.settings.workspaceRoot);
  const [safeMode, setSafeMode] = useState(props.settings.safeMode);
  const [providerId, setProviderId] = useState(props.settings.defaultProvider || 'minimax');
  const currentProvider = props.providers.find((p) => p.id === providerId);
  const initialModel = props.settings.defaultModel;
  const [model, setModel] = useState(initialModel);
  const [endpoint, setEndpoint] = useState(currentProvider?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [keySaved, setKeySaved] = useState(false);
  /** 模型来源:自带 API Key / 月牙调度 */
  // 默认走调度:调度服务会按任务难度挑模型(而不是死规则)。
  // 桌面端已经把本机内置的调度服务接好了,这里不需要用户填令牌。
  const [source, setSource] = useState<'ownKey' | 'router'>('router');
  /**
   * 上游厂商(provider + Key)—— 走调度时填的是这个:
   * 调度服务是「路由器」不是「模型厂」,它自己得有一把厂商的 Key 才能调模型。
   *
   * 跟 providerId 分开:providerId 在自带 Key 模式下指的是**默认模型服务**,
   * 两者不能共用一个状态 —— 共用的话,在调度模式下会把 Key 存到 yueya 槽位里
   * (那是调度服务自己的令牌槽位,存厂商 Key 进去等于覆盖掉令牌)。
   */
  const [upstreamProvider, setUpstreamProvider] = useState('minimax');
  const upstreamInfo = props.providers.find((p) => p.id === upstreamProvider);
  const upstreamConfigured = Boolean(upstreamInfo?.configured);
  const [routerToken, setRouterToken] = useState('');
  const [routerError, setRouterError] = useState('');
  /** 调度令牌真的存下去了(跳过配置时不能假装配好了) */
  const [routerSaved, setRouterSaved] = useState(false);
  /** 调度服务当前状态 */
  const [routerStatus, setRouterStatus] = useState<RouterStatus | null>(null);
  /** 读不到调度状态时的原因(不能死在无声里) */
  const [routerStatusError, setRouterStatusError] = useState('');

  const models = useMemo(
    () => props.modelOptions.find((p) => p.id === providerId)?.models ?? [],
    [props.modelOptions, providerId]
  );
  const configured = Boolean(currentProvider?.configured) || keySaved;

  /**
   * 本机内置的调度服务是不是已经接好了。
   *
   * 桌面端启动时会把内嵌调度服务的地址与令牌写进凭据库 —— 所以这里能判断出
   * 「这个调度服务是本机那个,令牌不用用户填」。
   *
   * 只认回环地址:配了远程调度服务(yueya:baseUrl 指向别处)时,
   * 那还是走老路子 —— 用户自己填管理员给的令牌。
   */
  const yueyaProvider = props.providers.find((p) => p.id === 'yueya');
  const localRouterReady = Boolean(yueyaProvider?.configured) &&
    /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(yueyaProvider?.baseUrl ?? '');

  // 选到「月牙调度」就去问一次状态:令牌要发给哪个地址,现在连不连得上。
  // 失败把原因拿出来 —— 不然用户只看见一个空的地址栏,连连不连上都不知道。
  useEffect(() => {
    if (source !== 'router') return;
    let alive = true;
    setRouterStatusError('');
    void props.onRouterStatus()
      .then((st) => { if (alive) setRouterStatus(st); })
      .catch((err) => {
        if (!alive) return;
        setRouterStatus(null);
        setRouterStatusError(err instanceof Error ? err.message : String(err));
      });
    return () => { alive = false; };
  }, [source, props.onRouterStatus]);

  const changeProvider = (id: string): void => {
    setProviderId(id);
    setApiKey('');
    setKeySaved(false);
    setError('');
    const p = props.providers.find((item) => item.id === id);
    setEndpoint(p?.baseUrl ?? '');
    const list = props.modelOptions.find((item) => item.id === id)?.models ?? [];
    setModel(list[0] ?? '');
  };

  const saveProfile = async (): Promise<boolean> => {
    if (name.trim().length > 40) {
      setError('显示名最多 40 个字符');
      return false;
    }
    setBusy(true);
    setError('');
    try {
      await props.onSaveSettings({
        userName: name.trim(), workspaceRoot: workspace.trim(), safeMode
      });
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveModel = async (): Promise<boolean> => {
    const key = apiKey.trim();
    if (!configured && !key) {
      setError('请粘贴 API Key；也可以点“稍后在设置中配置”跳过');
      return false;
    }
    if (key) {
      const invalid = validateApiKey(key);
      if (invalid) { setError(invalid); return false; }
    }
    const endpointError = validateEndpoint(endpoint);
    if (endpointError) { setError(endpointError); return false; }
    if (!model.trim()) { setError('请填写默认模型 ID'); return false; }

    setBusy(true);
    setError('');
    try {
      if (key) {
        const ok = await props.onSaveKey(providerId, key);
        if (!ok) throw new Error('API Key 保存失败，请检查 Core 状态后重试');
        setKeySaved(true);
        setApiKey('');
      }
      if (endpoint.trim() !== (currentProvider?.baseUrl ?? '')) {
        const ok = await props.onSaveEndpoint(providerId, endpoint.trim());
        if (!ok) throw new Error('模型端点保存失败');
      }
      await props.onSaveSettings({ defaultProvider: providerId, defaultModel: model.trim() });
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  /**
   * 月牙调度路径:存令牌 → 把默认模型指到调度服务。
   *
   * 模型 id 必须带前缀(yueya/auto):调度服务只认带前缀的那几个,
   * 裸名(auto)会被 400 拒绝。
   */
  const saveRouter = async (): Promise<boolean> => {
    setBusy(true);
    setRouterError('');
    try {
      if (localRouterReady) {
        // 本机内置的调度服务:令牌桌面端已经接好了,这里只填上游厂商的 Key。
        //
        // 调度服务是「路由器」,不是模型厂 —— 它自己得有一把厂商的 Key 才能调模型。
        // 用户不填也能存(稍后去设置里配),但那之前对话会失败:
        // 调度服务会如实回「没有配置上游密钥」。
        const key = apiKey.trim();
        if (key) {
          const invalid = validateApiKey(key);
          if (invalid) { setRouterError(invalid); return false; }
          const ok = await props.onSaveKey(upstreamProvider, key);
          if (!ok) throw new Error('API Key 保存失败，请检查 Core 状态后重试');
          setApiKey('');
          setKeySaved(true);
        }
      } else {
        // 远程调度服务:令牌由管理员发,用户自己填。
        const token = routerToken.trim();
        if (!token) {
          setRouterError('请填写月牙调度令牌；也可以点“稍后在设置中配置”跳过');
          return false;
        }
        const ok = await props.onSaveRouterToken(token);
        if (!ok) throw new Error('令牌保存失败，请检查 Core 状态后重试');
        setRouterToken('');
      }
      await props.onSaveSettings({ ...ROUTER_DEFAULT_SETTINGS });
      setRouterSaved(true);
      return true;
    } catch (err) {
      setRouterError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const next = async (): Promise<void> => {
    if (step === 1 && !(await saveProfile())) return;
    if (step === 3) {
      const ok = source === 'router' ? await saveRouter() : await saveModel();
      if (!ok) return;
    }
    setError('');
    setStep((s) => Math.min(STEPS.length - 1, s + 1));
  };

  const finish = async (): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await props.onSaveSettings({ onboarded: true });
      await props.onFinish();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className='onboarding' role='dialog' aria-modal='true' aria-label='初始化设置'>
      <div className='ob-shell'>
        <header className='ob-top'>
          <div className='ob-brand'><img src={appIcon} alt='' /><span>月牙桥边 Agent</span></div>
          <button className='ob-skip' disabled={busy} onClick={() => { void finish(); }}>跳过向导</button>
        </header>

        <div className='ob-progress' aria-label={`第 ${step + 1} 步，共 ${STEPS.length} 步`}>
          {STEPS.map((label, i) => (
            <div className={'ob-step' + (i === step ? ' current' : i < step ? ' past' : '')} key={label}>
              <span>{i < step ? <IconOk size={12} /> : i + 1}</span><b>{label}</b>
            </div>
          ))}
        </div>

        <main className='ob-main'>
          {step === 0 ? (
            <section className='ob-welcome'>
              <img className='ob-logo' src={appIcon} alt='月牙桥边 Agent' />
              <div className='ob-eyebrow'>本地优先的个人 AI 工作空间</div>
              <h1>先把工作环境准备好</h1>
              <p>用几分钟完成个人资料、工作目录、运行环境和模型授权。所有数据默认只保存在这台电脑上。</p>
              <div className='ob-features'>
                <div><strong>文件与命令有边界</strong><span>所有操作限制在你选择的工作区内</span></div>
                <div><strong>密钥本机加密</strong><span>Windows 使用 DPAPI，不会显示在设置里</span></div>
                <div><strong>危险操作先确认</strong><span>安全模式下，写文件和执行命令会留痕</span></div>
              </div>
            </section>
          ) : null}

          {step === 1 ? (
            <section>
              <div className='ob-eyebrow'>个人与工作区</div>
              <h1>让 Agent 知道你是谁、在哪里工作</h1>
              <p className='ob-desc'>这些设置以后都能在“设置”里修改。</p>
              <label className='ob-field'>
                <span>怎么称呼你</span>
                <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder='例如：文景' autoFocus />
              </label>
              <label className='ob-field'>
                <span>工作目录</span>
                <div className='ob-pathrow'>
                  <input value={workspace} onChange={(e) => setWorkspace(e.target.value)} placeholder='留空使用用户主目录' spellCheck={false} />
                  <button className='skbtn' onClick={() => {
                    void props.onPickDirectory().then((path) => { if (path) setWorkspace(path); });
                  }}><IconFolder size={14} />选择目录</button>
                </div>
                <small>Agent 只能读写这个目录。留空时使用用户主目录，不会使用应用安装目录。</small>
              </label>
              <label className='ob-check'>
                <input type='checkbox' checked={safeMode} onChange={(e) => setSafeMode(e.target.checked)} />
                <span><strong>开启安全模式（推荐）</strong><small>危险命令和敏感操作必须逐次确认。</small></span>
              </label>
            </section>
          ) : null}

          {step === 2 ? (
            <section>
              <div className='ob-eyebrow'>环境检测</div>
              <h1>确认这台电脑能做什么</h1>
              <p className='ob-desc'>基本对话开箱即用；Node.js、Python、Git 和浏览器内核是可选扩展，不会假装已经安装。</p>
              <EnvironmentCheck compact />
            </section>
          ) : null}

          {step === 3 ? (
            <section>
              <div className='ob-eyebrow'>模型授权</div>
              <h1>连接一个模型服务</h1>
              <p className='ob-desc'>可以自己填 API Key,也可以用月牙调度 —— 由我们按任务难度选模型。</p>
              <div className='ob-twocol'>
                <label className='ob-field'><span>模型来源</span>
                  <select value={source} onChange={(e) => {
                    const v = e.target.value as 'ownKey' | 'router';
                    setSource(v);
                    setRouterError('');
                  }}>
                    <option value='ownKey'>{routerModeLabel('ownKey')}</option>
                    <option value='router'>{routerModeLabel('router')}</option>
                  </select>
                </label>
              </div>
              {source === 'ownKey' ? (
                <Fragment>
                  <div className='ob-twocol'>
                    <label className='ob-field'><span>模型服务</span>
                      <select value={providerId} onChange={(e) => changeProvider(e.target.value)}>
                        {props.providers.map((p) => <option value={p.id} key={p.id}>{providerLabel(p.id)}{p.configured ? '（已配置）' : ''}</option>)}
                      </select>
                    </label>
                    <label className='ob-field'><span>默认模型 ID</span>
                      <input list='ob-models' value={model} onChange={(e) => setModel(e.target.value)} placeholder='例如 MiniMax-M3.1-Flash' spellCheck={false} />
                      <datalist id='ob-models'>{models.map((m) => <option value={m} key={m} />)}</datalist>
                    </label>
                  </div>
                  <label className='ob-field'><span>API Key {configured ? '（已有凭据，可留空）' : ''}</span>
                    <input type='password' value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={configured ? '输入新 Key 可替换现有凭据' : '粘贴 API Key'} autoComplete='off' spellCheck={false} />
                    <small>{providerHint(providerId)}</small>
                  </label>
                  <label className='ob-field'><span>自定义端点（可选）</span>
                    <input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder='留空使用官方端点' spellCheck={false} />
                    <small>{endpointHint(providerId)}</small>
                  </label>
                  {configured && props.onDeleteKey ? (
                    // 设置页不再罗列凭据 —— 删除入口跟着凭据一起搬到这里了。
                    // 没有它,填错一把 Key 就只能覆盖,删不掉。
                    <div className='ob-privacy'>
                      <button
                        className='skbtn danger'
                        onClick={() => { void props.onDeleteKey?.(providerId); }}
                      >
                        删除这个 Key
                      </button>
                      <span>删掉之后这一家就没配了,要用得重新填。</span>
                    </div>
                  ) : null}
                  <div className='ob-privacy'><IconSpark size={15} />Key 只保存到本机加密凭据库，不会写入日志或随数据导出。</div>
                </Fragment>
              ) : (
                <Fragment>
                  {localRouterReady ? (
                    <Fragment>
                      <div className='phint'>
                        已接上本机内置的月牙调度服务
                        {routerStatus?.baseUrl ? '(' + routerStatus.baseUrl + ')' : ''}
                        {routerStatus?.reachable === false ? ' · 当前连不上' : ''} —— 令牌不用你填。
                      </div>
                      <label className='ob-field'><span>模型厂商（调度服务用它去调模型）</span>
                        <select value={upstreamProvider} onChange={(e) => setUpstreamProvider(e.target.value)}>
                          {props.providers.filter((p) => p.id !== 'yueya').map((p) => (
                            <option value={p.id} key={p.id}>{providerLabel(p.id)}{p.configured ? '（已配置）' : ''}</option>
                          ))}
                        </select>
                      </label>
                      <label className='ob-field'><span>API Key {upstreamConfigured ? '（已有凭据，可留空）' : ''}</span>
                        <input type='password' value={apiKey} onChange={(e) => setApiKey(e.target.value)}
                          placeholder={upstreamConfigured ? '输入新 Key 可替换现有凭据' : '粘贴 API Key'}
                          autoComplete='off' spellCheck={false} />
                        <small>{providerHint(upstreamProvider)}</small>
                      </label>
                      {upstreamConfigured && props.onDeleteKey ? (
                        // 删除入口跟着凭据走 —— 厂商 Key 出现在哪个分支,删除入口就在哪个分支。
                        // 没有它,填错一把 Key 就只能覆盖,删不掉。
                        <div className='ob-privacy'>
                          <button
                            className='skbtn danger'
                            onClick={() => { void props.onDeleteKey?.(upstreamProvider); }}
                          >
                            删除这个 Key
                          </button>
                          <span>删掉之后这一家就没配了,要用得重新填。</span>
                        </div>
                      ) : null}
                      <div className='ob-privacy'><IconSpark size={15} />这把 Key 只保存在本机加密凭据库里,由本机的调度服务拿去调模型厂商;对话内容会经过本机调度服务再发给厂商。</div>
                    </Fragment>
                  ) : (
                    <Fragment>
                      <label className='ob-field'><span>月牙调度令牌</span>
                        <input type='password' value={routerToken} onChange={(e) => setRouterToken(e.target.value)} placeholder='向调度服务管理员申请的内测令牌' autoComplete='off' spellCheck={false} />
                        <small>令牌存在本机加密凭据库里,只发给调度服务。</small>
                      </label>
                      {routerStatus ? (
                        <div className='phint'>
                          调度服务地址 {routerStatus.baseUrl}
                          {routerStatus.reachable === false ? ' · 当前连不上' : ''}
                        </div>
                      ) : null}
                      <div className='ob-privacy'><IconSpark size={15} />使用月牙调度时,对话内容会发送到调度服务器,由它转发给模型厂商。调度服务不拿你的对话训练模型。</div>
                    </Fragment>
                  )}
                  {routerStatusError ? <div className='ob-error' role='alert'>{routerStatusError}</div> : null}
                  {routerError ? <div className='ob-error' role='alert'>{routerError}</div> : null}
                </Fragment>
              )}
              <button className='ob-textbtn' disabled={busy} onClick={() => { setError(''); setStep(4); }}>稍后在设置中配置</button>
            </section>
          ) : null}

          {step === 4 ? (
            <section className='ob-done'>
              <div className='ob-doneicon'><IconOk size={30} /></div>
              <div className='ob-eyebrow'>准备完成</div>
              <h1>{name.trim() ? `${name.trim()}，可以开始了` : '可以开始了'}</h1>
              <p>你现在可以创建会话、让 Agent 处理工作区文件，或到设置里继续配置技能、定时任务和网关。</p>
              <div className='ob-summary'>
                <div><span>工作目录</span><b>{workspace.trim() || '用户主目录'}</b></div>
                <div><span>安全模式</span><b>{safeMode ? '已开启' : '已关闭'}</b></div>
                <div><span>模型服务</span><b>{source === 'router'
                  ? (routerSaved
                    ? (localRouterReady ? '月牙调度 · 本机内置' : '月牙调度 · 自动')
                    : '尚未配置，可在设置中完成')
                  : (configured ? providerLabel(providerId) + ' · ' + model : '尚未配置，可在设置中完成')}</b></div>
              </div>
            </section>
          ) : null}

          {error ? <div className='ob-error' role='alert'>{error}</div> : null}
        </main>

        <footer className='ob-footer'>
          <button className='skbtn' disabled={busy || step === 0} onClick={() => { setError(''); setStep((s) => Math.max(0, s - 1)); }}>上一步</button>
          <span>第 {step + 1} / {STEPS.length} 步</span>
          {step < STEPS.length - 1 ? (
            <button className='ob-primary' disabled={busy} onClick={() => { void next(); }}>
              {busy ? '保存中…' : step === 0 ? '开始设置' : step === 3 ? '保存并继续' : '继续'}
            </button>
          ) : (
            <button className='ob-primary' disabled={busy} onClick={() => { void finish(); }}>{busy ? '正在进入…' : '进入月牙桥边'}</button>
          )}
        </footer>
      </div>
    </div>
  );
}
