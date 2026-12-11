import type { ProviderAdapter } from './types.js';

export interface ProviderConfig {
  id: string;
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

/**
 * Provider 注册表。按 id 取适配器实例,带实例缓存。
 * 熔断与主备切换由 agent 层负责,这里只负责拿到适配器。
 */
export class ProviderRegistry {
  private readonly factories = new Map<string, (cfg: ProviderConfig) => ProviderAdapter>();
  private readonly instances = new Map<string, ProviderAdapter>();

  register(id: string, factory: (cfg: ProviderConfig) => ProviderAdapter): void {
    this.factories.set(id, factory);
    this.instances.clear();
  }

  has(id: string): boolean {
    return this.factories.has(id);
  }

  get(id: string, cfg: ProviderConfig): ProviderAdapter {
    const factory = this.factories.get(id);
    if (!factory) throw new Error('未注册的 provider: ' + id);
    const key = id + '|' + cfg.apiKey + '|' + (cfg.baseUrl ?? '') + '|' + (cfg.model ?? '');
    const cached = this.instances.get(key);
    if (cached) return cached;
    const inst = factory(cfg);
    this.instances.set(key, inst);
    return inst;
  }

  list(): string[] {
    return [...this.factories.keys()];
  }
}
