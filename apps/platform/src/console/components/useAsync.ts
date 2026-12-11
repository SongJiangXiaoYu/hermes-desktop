import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * 一个会自己区分「加载中 / 读失败」的数据钩子。
 *
 * 规矩:**读失败要说清原因并给重试**,不能停在「正在读取…」装成还在加载。
 * 所以失败时 error 有值、loading 是 false,界面据此显示原因 + 重试按钮。
 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const value = await fnRef.current();
      if (!alive.current) return;
      setData(value);
    } catch (err) {
      if (!alive.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { data, error, loading, reload, setData };
}
