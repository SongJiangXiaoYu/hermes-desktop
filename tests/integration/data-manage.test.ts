import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, writeZip } from '@hermes/core/data/zip';
import { cleanData, exportData } from '@hermes/core/data/manage';
import { openDatabase } from '@hermes/core/db/database';

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('zip 写入器', () => {
  it('CRC32 与标准向量一致', () => {
    // 公认测试向量:CRC32('123456789') = 0xCBF43926
    expect(crc32(Buffer.from('123456789', 'utf8'))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });

  it('写出来的 zip 能被独立实现解开(Windows 自带 Expand-Archive)', () => {
    const dir = tmp('hermes-zip-');
    const zipPath = join(dir, 'out.zip');
    const payload = '月牙桥边 Agent —— 中文内容也要能对上\n'.repeat(50);
    writeZip([
      { name: 'a.txt', data: Buffer.from(payload, 'utf8') },
      { name: 'sub/b.bin', data: Buffer.from([0, 1, 2, 3, 255, 254]) },
    ], zipPath);
    expect(existsSync(zipPath)).toBe(true);

    const out = join(dir, 'unzipped');
    execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      "Expand-Archive -LiteralPath '" + zipPath + "' -DestinationPath '" + out + "' -Force"
    ], {
      timeout: 60000,
      // cwd 指到临时目录:PowerShell 的模块分析缓存是相对路径落地的,
      // 不指的话会掉在当前工作目录里(跑测试时就是仓库根)。
      cwd: dir
    });
    expect(readFileSync(join(out, 'a.txt'), 'utf8')).toBe(payload);
    expect([...readFileSync(join(out, 'sub', 'b.bin'))]).toEqual([0, 1, 2, 3, 255, 254]);
    // 这条要起一个 PowerShell 进程(Expand-Archive):整套测试并行跑时机器很忙,
    // 冷启动 PowerShell 可能超过 30 秒 —— 那不是 zip 写错了。
    // 超时跟子进程自己的 60 秒对齐,别让「机器忙」变成「用例红」。
  }, 90_000);
});

describe('数据导出', () => {
  it('导出的包里有库/技能/记忆/设置,默认**不含凭据**', () => {
    const dir = tmp('hermes-exp-');
    const db = openDatabase(join(dir, 'test.db'));
    db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
      .run('s1', '测试会话', Date.now(), Date.now());
    mkdirSync(join(dir, 'skills', '读配置'), { recursive: true });
    writeFileSync(join(dir, 'skills', '读配置', 'SKILL.md'), '---\nname: 读配置\n---\n\n正文', 'utf8');
    mkdirSync(join(dir, 'memory'), { recursive: true });
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), '长期笔记', 'utf8');
    writeFileSync(join(dir, 'settings.json'), '{"theme":"dark"}', 'utf8');
    writeFileSync(join(dir, 'credentials.enc'), '假装是密文', 'utf8');

    const out = join(dir, 'export.zip');
    const r = exportData({ dataDir: dir, db, targetPath: out });
    expect(r.ok).toBe(true);
    expect(r.included).toContain('hermes.db');
    expect(r.included).toContain('skills/读配置/SKILL.md');
    expect(r.included).toContain('memory/MEMORY.md');
    expect(r.included).toContain('settings.json');
    expect(r.included?.some((x) => x.includes('credentials'))).toBe(false);

    // 独立实现解开看一眼
    const un = join(dir, 'un');
    execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      "Expand-Archive -LiteralPath '" + out + "' -DestinationPath '" + un + "' -Force"
    ], { timeout: 60000, cwd: dir });
    expect(readFileSync(join(un, 'hermes-export', 'memory', 'MEMORY.md'), 'utf8')).toBe('长期笔记');
    expect(existsSync(join(un, 'hermes-export', 'credentials.enc'))).toBe(false);
    db.close();
  });

  it('显式要才带凭据', () => {
    const dir = tmp('hermes-exp2-');
    const db = openDatabase(join(dir, 'test.db'));
    writeFileSync(join(dir, 'credentials.enc'), '密文', 'utf8');
    const out = join(dir, 'export.zip');
    const r = exportData({ dataDir: dir, db, targetPath: out, includeCredentials: true });
    expect(r.included).toContain('credentials.enc');
    db.close();
  });
});

describe('数据清理', () => {
  it('清垃圾:日志与旧备份清掉,最新备份留着,会话不动', () => {
    const dir = tmp('hermes-cln-');
    const db = openDatabase(join(dir, 'test.db'));
    db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
      .run('s1', '会话', Date.now(), Date.now());
    mkdirSync(join(dir, 'logs'), { recursive: true });
    writeFileSync(join(dir, 'logs', 'core.log'), 'x', 'utf8');
    mkdirSync(join(dir, 'backups'), { recursive: true });
    writeFileSync(join(dir, 'backups', 'hermes.db.2026-01-01.bak'), 'a', 'utf8');
    writeFileSync(join(dir, 'backups', 'hermes.db.2026-01-02.bak'), 'b', 'utf8');
    writeFileSync(join(dir, 'credentials.enc'), '密文', 'utf8');
    // openDatabase 自己会备一份今天的,所以「最新一份」不一定是上面这两个之一
    const before = readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('.bak')).sort();
    expect(before.length).toBeGreaterThanOrEqual(3);

    const r = cleanData({ dataDir: dir, db, level: 'junk' });
    expect(r.ok).toBe(true);
    expect(existsSync(join(dir, 'logs'))).toBe(false);
    const left = readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('.bak'));
    expect(left).toHaveLength(1);
    expect(left[0]).toBe(before[before.length - 1]);
    // 凭据与会话不受影响
    expect(existsSync(join(dir, 'credentials.enc'))).toBe(true);
    const n = db.prepare('SELECT count(*) AS c FROM sessions').get() as { c: number };
    expect(n.c).toBe(1);
    db.close();
  });

  it('清会话历史:会话没了,记忆/技能/凭据还在', () => {
    const dir = tmp('hermes-cln2-');
    const db = openDatabase(join(dir, 'test.db'));
    db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
      .run('s1', '会话', Date.now(), Date.now());
    mkdirSync(join(dir, 'skills', '读配置'), { recursive: true });
    writeFileSync(join(dir, 'skills', '读配置', 'SKILL.md'), 'x', 'utf8');
    writeFileSync(join(dir, 'credentials.enc'), '密文', 'utf8');

    const r = cleanData({ dataDir: dir, db, level: 'sessions' });
    expect(r.ok).toBe(true);
    const n = db.prepare('SELECT count(*) AS c FROM sessions').get() as { c: number };
    expect(n.c).toBe(0);
    expect(existsSync(join(dir, 'skills', '读配置', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(dir, 'credentials.enc'))).toBe(true);
    db.close();
  });
});